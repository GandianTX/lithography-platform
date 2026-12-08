// src/features/admin-user-management/ui/admin-level-two-credential-modal.tsx

/**
 * 一级专用「二级管理员凭据」弹窗（三步：选择目标 → 核对并填写原因 → 展示本次口令）。
 *
 * - 候选只来自一级专用窄查询（已绑定二级管理员），不影响普通用户列表的过滤规则；
 * - 核对区展示公司名称/编号、完整登录名、昵称与账号 ID，原因是必填项（≤200）；
 * - 成功口令只来自本次成功响应，关闭、切换目标、面板卸载即销毁；
 * - 弹窗侧提交代次守卫保证迟到回包不会写进已切换或已关闭的会话。
 */

import { useCallback, useState } from 'react';
import { Alert, Button, Descriptions, Input, message, Modal, Space, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';

import { type Translate, useI18n } from '@/shared/i18n';
import { useStaleSubmitGuard } from '@/shared/ui/dialog-session';
import { EmptyState } from '@/shared/ui/empty-state';
import { ErrorState } from '@/shared/ui/error-state';
import { LoadingState } from '@/shared/ui/loading-state';

import type {
  AdminBoundLevelTwoAdmin,
  AdminLevelTwoCredentialView,
} from '../application/admin-user-management.types';
import { useAdminBoundLevelTwoAdmins } from '../application/use-admin-bound-level-two-admins';

export const ADMIN_LEVEL_TWO_REASON_MAX_LENGTH = 200;

export type AdminLevelTwoResetInput = {
  adminAccountId: number;
  companyName: string;
  organizationId: number;
  reason: string;
};

export type AdminLevelTwoResetOutcome = { ok: true } | { ok: false; message: string };

type AdminLevelTwoCredentialModalProps = {
  credential: AdminLevelTwoCredentialView | null;
  open: boolean;
  submitting: boolean;
  /** 关闭整个入口：宿主负责同时清空口令 state */
  onClose: () => void;
  onSubmit: (input: AdminLevelTwoResetInput) => Promise<AdminLevelTwoResetOutcome>;
};

async function copyCredentialText(text: string, t: Translate): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    message.success(t('adminUsers.levelTwo.copySuccess'));
  } catch {
    message.error(t('adminUsers.levelTwo.copyFailure'));
  }
}

function renderOptionalText(value: string | null): string {
  return value ?? '—';
}

export function AdminLevelTwoCredentialModal({
  credential,
  open,
  submitting,
  onClose,
  onSubmit,
}: AdminLevelTwoCredentialModalProps) {
  const { t } = useI18n();
  const [target, setTarget] = useState<AdminBoundLevelTwoAdmin | null>(null);
  const [reason, setReason] = useState('');
  const showingCredential = credential !== null;
  const confirming = !showingCredential && target !== null;
  const guard = useStaleSubmitGuard(open ? (target?.accountId ?? 'select') : null);
  const candidates = useAdminBoundLevelTwoAdmins({ enabled: open && !showingCredential });

  const handleClose = useCallback(() => {
    setTarget(null);
    setReason('');
    guard.invalidateInFlightSubmit();
    candidates.reset();
    onClose();
  }, [candidates, guard, onClose]);

  const selectTarget = (row: AdminBoundLevelTwoAdmin) => {
    setReason('');
    guard.invalidateInFlightSubmit();
    setTarget(row);
  };

  const backToSelect = () => {
    setReason('');
    guard.invalidateInFlightSubmit();
    setTarget(null);
  };

  const submitReset = async () => {
    if (target === null) {
      return;
    }

    const trimmedReason = reason.trim();

    if (trimmedReason === '') {
      guard.setSubmitError(t('adminUsers.levelTwo.reasonRequired'));
      return;
    }

    const submitSeq = guard.captureSubmitSeq();
    const outcome = await onSubmit({
      adminAccountId: target.accountId,
      companyName: target.companyName,
      organizationId: target.organizationId,
      reason: trimmedReason,
    });

    if (!guard.isCurrentSubmitSeq(submitSeq)) {
      return;
    }

    if (!outcome.ok) {
      // 空消息表示宿主判定本次结果已不属于当前会话（如 in-flight），不覆盖错误区
      if (outcome.message) {
        guard.setSubmitError(outcome.message);
      }

      return;
    }

    // 成功：宿主已把本次口令挂到展示态；清掉本地选择，避免下次打开残留上一个目标与原因
    guard.setSubmitError(null);
    setReason('');
    setTarget(null);
  };

  const columns: ColumnsType<AdminBoundLevelTwoAdmin> = [
    {
      dataIndex: 'companyName',
      ellipsis: true,
      render: (_, row) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-bold text-text">{row.companyName}</span>
          <span className="truncate text-text-tertiary text-xs">{row.organizationCode}</span>
        </div>
      ),
      title: t('adminUsers.levelTwo.column.company'),
    },
    {
      dataIndex: 'loginName',
      ellipsis: true,
      render: (_, row) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-text">{row.loginName}</span>
          <span className="truncate text-text-tertiary text-xs">
            {renderOptionalText(row.nickname)}
          </span>
        </div>
      ),
      title: t('adminUsers.levelTwo.column.admin'),
    },
    {
      dataIndex: 'accountDisabled',
      render: (accountDisabled: boolean) =>
        accountDisabled ? (
          <Tag color="default">{t('adminUsers.levelTwo.status.disabled')}</Tag>
        ) : (
          <Tag color="success">{t('adminUsers.levelTwo.status.normal')}</Tag>
        ),
      title: t('adminUsers.levelTwo.column.status'),
      width: 100,
    },
    {
      fixed: 'right',
      render: (_, row) => (
        <Button
          disabled={row.accountDisabled}
          size="small"
          type="link"
          onClick={() => selectTarget(row)}
        >
          {t('adminUsers.levelTwo.action.select')}
        </Button>
      ),
      title: t('adminUsers.levelTwo.column.actions'),
      width: 80,
    },
  ];

  const listState = candidates.state;

  return (
    <Modal
      cancelButtonProps={{ style: { display: 'none' } }}
      destroyOnHidden
      footer={
        showingCredential ? (
          <Button type="primary" onClick={handleClose}>
            {t('adminUsers.levelTwo.footer.recorded')}
          </Button>
        ) : confirming ? (
          <Space>
            <Button disabled={submitting} onClick={backToSelect}>
              {t('adminUsers.levelTwo.footer.previous')}
            </Button>
            <Button loading={submitting} type="primary" onClick={() => void submitReset()}>
              {t('adminUsers.levelTwo.footer.confirmReset')}
            </Button>
          </Space>
        ) : (
          <Button onClick={handleClose}>{t('adminUsers.levelTwo.footer.close')}</Button>
        )
      }
      open={open || showingCredential}
      title={
        showingCredential
          ? t('adminUsers.levelTwo.modal.titleCredential')
          : confirming
            ? t('adminUsers.levelTwo.modal.titleConfirm')
            : t('adminUsers.levelTwo.modal.titleSelect')
      }
      onCancel={handleClose}
    >
      {showingCredential ? (
        <div className="flex flex-col gap-3">
          <Descriptions bordered column={1} size="small">
            <Descriptions.Item label={t('adminUsers.levelTwo.credential.targetCompany')}>
              {credential.companyName}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.credential.adminAccount')}>
              {credential.loginName}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.credential.nickname')}>
              {renderOptionalText(credential.nickname)}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.credential.accountId')}>
              {credential.adminAccountId}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.credential.resetReason')}>
              {credential.reason}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.column.status')}>
              <Tag color="warning">{t('adminUsers.levelTwo.credential.statusPending')}</Tag>
            </Descriptions.Item>
          </Descriptions>

          <Alert
            showIcon
            type="warning"
            message={t('adminUsers.levelTwo.credential.warningMessage')}
            description={t('adminUsers.levelTwo.credential.warningDescription')}
          />

          <div className="flex flex-col gap-2">
            <span className="text-text-secondary text-sm">
              {t('adminUsers.levelTwo.credential.tempPassword')}
            </span>
            <Space.Compact style={{ width: '100%' }}>
              <Input readOnly value={credential.temporaryPassword} />
              <Button onClick={() => void copyCredentialText(credential.temporaryPassword, t)}>
                {t('adminUsers.levelTwo.credential.copy')}
              </Button>
            </Space.Compact>
          </div>
        </div>
      ) : confirming ? (
        <div className="flex flex-col gap-3">
          <Descriptions bordered column={1} size="small">
            <Descriptions.Item label={t('adminUsers.levelTwo.confirm.companyName')}>
              {target.companyName}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.confirm.companyCode')}>
              {target.organizationCode}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.confirm.loginName')}>
              {target.loginName}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.confirm.nickname')}>
              {renderOptionalText(target.nickname)}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminUsers.levelTwo.confirm.accountId')}>
              {target.accountId}
            </Descriptions.Item>
          </Descriptions>

          <Alert
            showIcon
            type="warning"
            message={t('adminUsers.levelTwo.confirm.warningMessage')}
            description={t('adminUsers.levelTwo.confirm.warningDescription')}
          />

          <div className="flex flex-col gap-2">
            <span className="text-text-secondary text-sm">
              {t('adminUsers.levelTwo.confirm.reasonLabel', {
                limit: ADMIN_LEVEL_TWO_REASON_MAX_LENGTH,
              })}
            </span>
            {/* U01/C01：antd v6 的 showCount 计数元素绝对定位悬挂在输入框下方，
                需要真实布局空间，否则会与 Modal footer 的「确认重置」按钮重叠。
                预留空间由 .admin-level-two-reason-field 的 scoped CSS 承担。 */}
            <div className="admin-level-two-reason-field">
              <Input.TextArea
                maxLength={ADMIN_LEVEL_TWO_REASON_MAX_LENGTH}
                placeholder={t('adminUsers.levelTwo.confirm.reasonPlaceholder')}
                rows={3}
                showCount
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
          </div>

          {guard.submitError ? <Alert message={guard.submitError} showIcon type="error" /> : null}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <Input
            allowClear
            placeholder={t('adminUsers.levelTwo.select.searchPlaceholder')}
            value={candidates.keywordDraft}
            onChange={(event) => candidates.setKeywordDraft(event.target.value)}
          />

          {listState.status === 'failed' ? (
            <ErrorState
              action={
                <Button size="small" onClick={candidates.retry}>
                  {t('common.retry')}
                </Button>
              }
              title={listState.message}
            />
          ) : null}

          {listState.status === 'loading' || listState.status === 'idle' ? (
            <LoadingState label={t('adminUsers.levelTwo.select.loading')} />
          ) : null}

          {listState.status === 'ready' && listState.page.items.length > 0 ? (
            <Table<AdminBoundLevelTwoAdmin>
              columns={columns}
              dataSource={listState.page.items}
              pagination={{
                current: listState.page.page,
                onChange: candidates.goToPage,
                pageSize: listState.page.pageSize,
                showSizeChanger: false,
                showTotal: (total) => t('adminUsers.levelTwo.select.total', { count: total }),
                total: listState.page.total,
              }}
              rowKey="accountId"
              scroll={{ x: 640 }}
              size="small"
            />
          ) : null}

          {listState.status === 'ready' && listState.page.items.length === 0 ? (
            <EmptyState title={t('adminUsers.levelTwo.select.empty')} />
          ) : null}
        </div>
      )}
    </Modal>
  );
}
