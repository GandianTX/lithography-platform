// src/features/admin-user-management/ui/admin-user-row-command-modals.tsx

/**
 * 行级写命令弹窗：启停、重置为默认密码。
 * 两个弹窗共用同一提交契约：onSubmit 返回显式业务结果，ok 时由父组件关闭弹窗并刷新列表；
 * 业务失败展示在弹窗内（不关闭、不清空已选状态）。重置弹窗不收集任何密码字段：
 * 默认密码只来自服务端运行期配置，回包也只展示固定安全提示。
 *
 * 两个弹窗都恒定挂载在 panel 中、只切换 `row`，因此每一个都接入 `useStaleSubmitGuard`：
 * 会话在提交续体回来之前被推进过（切换目标行、关闭后重新打开，含同一个 accountId），
 * 在途提交的续体就属于上一代会话，不得写进当前弹窗的错误区。
 * 注：antd 6.4.3 的 `Modal.handleCancel` 在 `confirmLoading` 为真时会直接 `return`，
 * 而 `submitting` 由宿主传入；守卫不依赖宿主的 loading 接线，详见
 * `shared/ui/dialog-session/use-stale-submit-guard.ts`。
 */

import { Alert, Button, Form, Modal, Radio, Space } from 'antd';

import { useI18n } from '@/shared/i18n';
import { useStaleSubmitGuard } from '@/shared/ui/dialog-session';

import type {
  AdminUserCommandResult,
  AdminUserRow,
  AdminUserStatusFilter,
} from '../application/admin-user-management.types';
import {
  ADMIN_USER_STATUS_FILTER_OPTIONS,
  adminUserDisplayStatus,
  adminUserStatusLabel,
  isAdminUserStatusWritable,
} from '../application/admin-user-management-policy';

// 弹窗内表单以行 accountId 为 key：快速切换行时强制重挂载，
// 避免 initialValues 在 Form 未卸载时不生效导致字段残留上一行草稿
function toRowFormKey(row: AdminUserRow | null): string {
  return row === null ? 'none' : `row-${row.accountId}`;
}

type SubmittingModalProps = {
  submitting: boolean;
};

// ---- 启停 ----

type AdminUserStatusModalProps = SubmittingModalProps & {
  onCancel: () => void;
  onSubmit: (input: {
    accountId: number;
    status: AdminUserStatusFilter;
  }) => Promise<AdminUserCommandResult>;
  row: AdminUserRow | null;
};

type StatusFormValues = {
  status: AdminUserStatusFilter;
};

export function AdminUserStatusModal({
  onCancel,
  onSubmit,
  row,
  submitting,
}: AdminUserStatusModalProps) {
  const { t } = useI18n();
  const [form] = Form.useForm<StatusFormValues>();
  const {
    captureSubmitSeq,
    invalidateInFlightSubmit,
    isCurrentSubmitSeq,
    setSubmitError,
    submitError,
  } = useStaleSubmitGuard(row === null ? null : row.accountId);

  const handleFinish = async (values: StatusFormValues) => {
    if (!row) {
      return;
    }

    const submitSeq = captureSubmitSeq();

    setSubmitError(null);

    const result = await onSubmit({ accountId: row.accountId, status: values.status });

    if (!isCurrentSubmitSeq(submitSeq)) {
      return;
    }

    if (!result.ok && result.message) {
      setSubmitError(result.message);
    }
  };

  // U02/C03：启停弹窗的视觉与 DOM 顺序改为「确认、取消」。
  // 保留原语义：确认仍走 form.submit（校验 + handleFinish），提交中 loading，
  // 取消/右上角关闭都同步推进代次并调用 onCancel；重置密码弹窗不受影响。
  function handleCancel() {
    // 同步推进代次：关闭与「立刻重开同一个 accountId」可能落在同一个事件循环窗口内
    invalidateInFlightSubmit();
    onCancel();
  }

  return (
    <Modal
      destroyOnHidden
      footer={
        row === null ? null : (
          <Space>
            <Button loading={submitting} type="primary" onClick={() => void form.submit()}>
              {t('adminUsers.statusModal.confirm')}
            </Button>
            <Button onClick={handleCancel}>{t('common.cancel')}</Button>
          </Space>
        )
      }
      open={row !== null}
      title={t('adminUsers.statusModal.titleWithName', { name: row?.nickname ?? '' })}
      onCancel={handleCancel}
    >
      {row ? (
        <div className="flex flex-col gap-1">
          <p>
            {t('adminUsers.statusModal.currentLine', {
              status: adminUserDisplayStatus(row.status, t),
            })}
          </p>
          <p>{t('adminUsers.statusModal.noticeFull')}</p>
        </div>
      ) : null}

      <Form
        form={form}
        initialValues={{
          status: row && isAdminUserStatusWritable(row.status) ? row.status : undefined,
        }}
        key={toRowFormKey(row)}
        layout="vertical"
        preserve={false}
        onFinish={(values) => void handleFinish(values)}
      >
        <Form.Item<StatusFormValues>
          label={t('adminUsers.statusModal.target')}
          name="status"
          rules={[{ required: true, message: t('adminUsers.statusModal.targetRequired') }]}
        >
          <Radio.Group
            options={ADMIN_USER_STATUS_FILTER_OPTIONS.map((status) => ({
              value: status,
              label: adminUserStatusLabel(status, t),
            }))}
          />
        </Form.Item>

        {submitError ? <Alert message={submitError} showIcon type="error" /> : null}
      </Form>
    </Modal>
  );
}

// ---- 重置为默认密码 ----

type AdminUserResetPasswordModalProps = SubmittingModalProps & {
  onCancel: () => void;
  onSubmit: (input: { accountId: number }) => Promise<AdminUserCommandResult>;
  row: AdminUserRow | null;
};

/**
 * 重置确认弹窗：不渲染任何密码输入，也不能在客户端指定新密码。
 * 提交只发送目标 `accountId`，服务端读取配置的默认密码并在同一事务里置强制改密。
 */
export function AdminUserResetPasswordModal({
  onCancel,
  onSubmit,
  row,
  submitting,
}: AdminUserResetPasswordModalProps) {
  const { t } = useI18n();
  const {
    captureSubmitSeq,
    invalidateInFlightSubmit,
    isCurrentSubmitSeq,
    setSubmitError,
    submitError,
  } = useStaleSubmitGuard(row === null ? null : row.accountId);

  const handleConfirm = async () => {
    if (!row) {
      return;
    }

    const submitSeq = captureSubmitSeq();

    setSubmitError(null);

    const result = await onSubmit({ accountId: row.accountId });

    if (!isCurrentSubmitSeq(submitSeq)) {
      return;
    }

    if (!result.ok && result.message) {
      setSubmitError(result.message);
    }
  };

  return (
    <Modal
      cancelText={t('common.cancel')}
      confirmLoading={submitting}
      destroyOnHidden
      okText={t('adminUsers.resetModal.confirm')}
      open={row !== null}
      title={t('adminUsers.resetModal.titleWithName', { name: row?.nickname ?? '' })}
      onCancel={() => {
        // 同步推进代次：关闭与「立刻重开同一个 accountId」可能落在同一个事件循环窗口内
        invalidateInFlightSubmit();
        onCancel();
      }}
      onOk={() => void handleConfirm()}
    >
      {row ? (
        <div className="flex flex-col gap-3">
          <p>{t('adminUsers.resetModal.accountLine', { name: row.nickname, id: row.accountId })}</p>
          <p>{t('adminUsers.resetModal.body')}</p>
        </div>
      ) : null}

      {submitError ? <Alert message={submitError} showIcon type="error" /> : null}
    </Modal>
  );
}
