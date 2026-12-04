// src/features/admin-company-management/ui/admin-company-admin-account-modal.tsx

/**
 * 二级管理员账号弹窗（一级管理员按需窄查询）。
 *
 * 列表读面只保留状态与脱敏登录名；本弹窗展示完整登录名与开通状态，
 * 并且是**唯一**的补发入口：只有唯一合法绑定、公司启用、账号未停用且
 * 服务端明确返回 `mustChangePassword=true` 时才出现写操作。
 *
 * 弹窗不接收、不保存任何口令；口令只由成功后的凭据弹窗持有。
 */

import { Alert, Button, Descriptions, Modal, Tag } from 'antd';

import { type Translate, useI18n } from '@/shared/i18n';
import { ErrorState } from '@/shared/ui/error-state';
import { LoadingState } from '@/shared/ui/loading-state';

import {
  ADMIN_COMPANY_BINDING_STATUS_COLORS,
  adminCompanyBindingStatusLabel,
  adminCompanyStatusLabel,
  canReissueCompanyAdminCredentialFromDetail,
} from '../application/admin-company-management.policy';
import type { AdminCompanyAdminAccountDetail } from '../application/admin-company-management.types';
import type { AdminCompanyAdminAccountDetailState } from '../application/use-admin-company-admin-account-detail';

type AdminCompanyAdminAccountModalProps = {
  onClose: () => void;
  /** 仅在可补发时提供；宿主负责确认弹窗、代次与身份快照 */
  onReissue?: (detail: AdminCompanyAdminAccountDetail) => void;
  onRetry: () => void;
  state: AdminCompanyAdminAccountDetailState;
};

function renderText(value: string | null): string {
  return value ?? '—';
}

/** 按绑定状态给出可执行的归属说明：不猜账号名，也不提供代建入口 */
function renderStatusHint(detail: AdminCompanyAdminAccountDetail, t: Translate) {
  if (!detail.isManagedCompany) {
    return (
      <Alert
        showIcon
        type="info"
        title={t('adminCompanies.account.unmanagedTitle')}
        description={t('adminCompanies.account.unmanagedDesc')}
      />
    );
  }

  switch (detail.status) {
    case 'UNCONFIGURED':
      return (
        <Alert
          showIcon
          type="warning"
          title={t('adminCompanies.account.notConfiguredTitle')}
          description={t('adminCompanies.account.notConfiguredDesc')}
        />
      );
    case 'CONFLICT':
      return (
        <Alert
          showIcon
          type="error"
          title={t('adminCompanies.account.conflictTitle', { count: detail.candidateCount })}
          description={t('adminCompanies.account.conflictDesc')}
        />
      );
    case 'COMPANY_DISABLED':
      return (
        <Alert
          showIcon
          type="warning"
          title={t('adminCompanies.account.companyDisabledTitle')}
          description={t('adminCompanies.account.companyDisabledDesc')}
        />
      );
    case 'BOUND':
      if (detail.accountDisabled) {
        return (
          <Alert
            showIcon
            type="warning"
            title={t('adminCompanies.account.accountDisabledTitle')}
            description={t('adminCompanies.account.accountDisabledDesc')}
          />
        );
      }
      if (detail.mustChangePassword === false) {
        return (
          <Alert
            showIcon
            type="info"
            title={t('adminCompanies.account.changedTitle')}
            description={t('adminCompanies.account.changedDesc')}
          />
        );
      }
      if (detail.mustChangePassword === null) {
        return (
          <Alert
            showIcon
            type="info"
            title={t('adminCompanies.account.unknownTitle')}
            description={t('adminCompanies.account.unknownDesc')}
          />
        );
      }
      return null;
    default:
      return null;
  }
}

export function AdminCompanyAdminAccountModal({
  onClose,
  onReissue,
  onRetry,
  state,
}: AdminCompanyAdminAccountModalProps) {
  const { t } = useI18n();
  const detail = state.status === 'ready' ? state.detail : null;
  const showReissue =
    detail !== null &&
    onReissue !== undefined &&
    canReissueCompanyAdminCredentialFromDetail(detail);

  return (
    <Modal
      cancelButtonProps={{ style: { display: 'none' } }}
      destroyOnHidden
      okText={t('adminCompanies.account.close')}
      open={state.status !== 'idle'}
      title={
        detail
          ? t('adminCompanies.account.titleWithName', { name: detail.companyName })
          : t('adminCompanies.account.title')
      }
      onCancel={onClose}
      onOk={onClose}
    >
      {state.status === 'loading' ? (
        <LoadingState label={t('adminCompanies.account.loading')} />
      ) : null}

      {state.status === 'failed' ? (
        <ErrorState
          action={
            <Button size="small" onClick={onRetry}>
              {t('adminCompanies.account.retry')}
            </Button>
          }
          title={state.message}
        />
      ) : null}

      {detail ? (
        <div className="flex flex-col gap-3">
          <Descriptions bordered column={1} size="small">
            <Descriptions.Item label={t('adminCompanies.account.companyCode')}>
              {detail.organizationCode}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminCompanies.account.fullName')}>
              {detail.companyName}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminCompanies.account.companyStatus')}>
              <Tag color={detail.companyStatus === 'ACTIVE' ? 'success' : 'default'}>
                {adminCompanyStatusLabel(detail.companyStatus, t)}
              </Tag>
            </Descriptions.Item>
            <Descriptions.Item label={t('adminCompanies.account.bindingStatus')}>
              <Tag color={ADMIN_COMPANY_BINDING_STATUS_COLORS[detail.status]}>
                {adminCompanyBindingStatusLabel(detail.status, t)}
              </Tag>
            </Descriptions.Item>
            <Descriptions.Item label={t('adminCompanies.account.loginName')}>
              {renderText(detail.loginName)}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminCompanies.account.nickname')}>
              {renderText(detail.nickname)}
            </Descriptions.Item>
            <Descriptions.Item label={t('adminCompanies.account.reissueStatus')}>
              {detail.mustChangePassword === null
                ? '—'
                : detail.mustChangePassword
                  ? t('adminCompanies.binding.pending')
                  : t('adminCompanies.binding.changed')}
            </Descriptions.Item>
          </Descriptions>

          {renderStatusHint(detail, t)}

          {showReissue ? (
            <div className="flex justify-end">
              <Button onClick={() => onReissue(detail)}>
                {t('adminCompanies.account.reissue')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
