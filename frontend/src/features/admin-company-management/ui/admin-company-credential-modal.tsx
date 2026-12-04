// src/features/admin-company-management/ui/admin-company-credential-modal.tsx

/**
 * 二级管理员凭据弹窗（两个独立导出，避免一个组件承担两种会话语义）。
 *
 * - 确认弹窗：补发前的二次确认，只展示公司名与脱敏登录名，提交由宿主命令 hook 执行；
 * - 展示弹窗：只展示**本次**成功响应里的临时密码，允许受控复制；
 *   回放或口令缺失时只给安全信息与「仍待首次改密可补发」提示。
 *
 * 口令不写入 DOM 之外的任何持久化位置；`destroyOnHidden` 保证关闭后节点与文本一并移除。
 */

import { Alert, Button, Descriptions, Input, message, Modal, Space, Tag } from 'antd';

import { type Translate, useI18n } from '@/shared/i18n';

import type { AdminCompanyCredentialView } from '../application/admin-company-management.types';

export type AdminCompanyReissueTarget = {
  organizationId: number;
  /** 确认弹窗按账号主键回校响应归属 */
  accountId: number;
  companyName: string;
  /** 完整登录名来自账号详情窄查询；不是凭据，不写入任何存储 */
  loginName: string | null;
};

type AdminCompanyCredentialConfirmModalProps = {
  errorMessage: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  submitting: boolean;
  target: AdminCompanyReissueTarget | null;
};

export function AdminCompanyCredentialConfirmModal({
  errorMessage,
  onCancel,
  onConfirm,
  submitting,
  target,
}: AdminCompanyCredentialConfirmModalProps) {
  const { t } = useI18n();

  return (
    <Modal
      cancelText={t('adminCompanies.credential.cancel')}
      confirmLoading={submitting}
      destroyOnHidden
      okText={t('adminCompanies.credential.confirm')}
      open={target !== null}
      title={t('adminCompanies.credential.title')}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <div className="flex flex-col gap-3">
        <Descriptions bordered column={1} size="small">
          <Descriptions.Item label={t('adminCompanies.credential.targetCompany')}>
            {target?.companyName ?? '—'}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.credential.adminAccount')}>
            {target?.loginName ?? '—'}
          </Descriptions.Item>
        </Descriptions>

        <Alert
          showIcon
          type="warning"
          message={t('adminCompanies.credential.warningMessage')}
          description={t('adminCompanies.credential.warningDescription')}
        />

        {errorMessage ? <Alert message={errorMessage} showIcon type="error" /> : null}
      </div>
    </Modal>
  );
}

async function copyCredentialText(text: string, t: Translate): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    message.success(t('adminCompanies.success.copy'));
  } catch {
    message.error(t('adminCompanies.success.copyFailure'));
  }
}

type AdminCompanyCredentialModalProps = {
  credential: AdminCompanyCredentialView | null;
  onClose: () => void;
};

export function AdminCompanyCredentialModal({
  credential,
  onClose,
}: AdminCompanyCredentialModalProps) {
  const { t } = useI18n();
  const temporaryPassword = credential?.temporaryPassword ?? null;

  return (
    <Modal
      cancelButtonProps={{ style: { display: 'none' } }}
      destroyOnHidden
      okText={t('adminCompanies.credential.close')}
      open={credential !== null}
      title={t('adminCompanies.credential.titleCredential')}
      onCancel={onClose}
      onOk={onClose}
    >
      <div className="flex flex-col gap-3">
        <Descriptions bordered column={1} size="small">
          <Descriptions.Item label={t('adminCompanies.credential.targetCompany')}>
            {credential?.organizationName ?? '—'}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.credential.adminAccount')}>
            {credential?.loginName ?? '—'}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.credential.nickname')}>
            {credential?.nickname ?? '—'}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.credential.accountStatus')}>
            {credential?.mustChangePassword ? (
              <Tag color="warning">{t('adminCompanies.binding.pending')}</Tag>
            ) : (
              <Tag color="success">{t('adminCompanies.binding.changed')}</Tag>
            )}
          </Descriptions.Item>
        </Descriptions>

        {temporaryPassword !== null ? (
          <>
            <Alert
              showIcon
              type="warning"
              message={t('adminCompanies.credential.onceMessage')}
              description={t('adminCompanies.credential.onceDescription')}
            />

            <div className="flex flex-col gap-2">
              <span className="text-text-secondary text-sm">
                {t('adminCompanies.credential.tempPassword')}
              </span>
              <Space.Compact style={{ width: '100%' }}>
                <Input readOnly value={temporaryPassword} />
                <Button onClick={() => void copyCredentialText(temporaryPassword, t)}>
                  {t('adminCompanies.credential.copy')}
                </Button>
              </Space.Compact>
            </div>
          </>
        ) : (
          <Alert
            showIcon
            type="info"
            message={t('adminCompanies.credential.noNewMessage')}
            description={
              credential?.replayed
                ? t('adminCompanies.credential.noNewReplayedDesc')
                : t('adminCompanies.credential.noNewMissingDesc')
            }
          />
        )}
      </div>
    </Modal>
  );
}
