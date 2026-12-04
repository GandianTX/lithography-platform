// src/features/admin-company-management/ui/admin-company-detail-modal.tsx

/**
 * 公司档案详情弹窗（一级管理员只读视图）。
 *
 * 详情按主键单独读取，加载中 / 失败（含重试）/ 就绪三态齐全；
 * 数据由 `useAdminCompanyDetail` 持有，本组件只负责渲染，不自行发起请求。
 *
 * 本弹窗不含任何写入口：补发统一由「二级管理员账号」弹窗发起，
 * 避免在只读绑定摘要上按快照露出已失效的写操作。
 */

import { Button, Descriptions, Modal, Tag } from 'antd';

import { type Translate, useI18n } from '@/shared/i18n';
import { ErrorState } from '@/shared/ui/error-state';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { LoadingState } from '@/shared/ui/loading-state';

import {
  ADMIN_COMPANY_BINDING_STATUS_COLORS,
  adminCompanyBindingStatusLabel,
  adminCompanyKindLabel,
  adminCompanyStatusLabel,
} from '../application/admin-company-management.policy';
import type { AdminCompanyBindingEntry } from '../application/use-admin-company-admin-bindings';
import type { AdminCompanyDetailState } from '../application/use-admin-company-detail';

type AdminCompanyDetailModalProps = {
  binding?: AdminCompanyBindingEntry | null;
  onClose: () => void;
  onRetry: () => void;
  state: AdminCompanyDetailState;
};

function renderText(value: string | null): string {
  return value ?? '—';
}

/**
 * 绑定状态展示：未受管公司不进入绑定判定，直接说明「不适用」；
 * 受管但仍在读取时显示加载中，避免把「尚未返回」误读成「未配置」。
 */
function renderBinding(
  isManagedCompany: boolean,
  binding: AdminCompanyBindingEntry | null | undefined,
  t: Translate,
) {
  if (!isManagedCompany) {
    return <span className="text-text-tertiary">{t('adminCompanies.unmanaged')}</span>;
  }

  if (!binding || binding.status === 'loading') {
    return <span className="text-text-tertiary">{t('adminCompanies.reading')}</span>;
  }

  if (binding.status === 'failed') {
    return <span className="text-text-tertiary">{binding.message}</span>;
  }

  const { binding: fact } = binding;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Tag color={ADMIN_COMPANY_BINDING_STATUS_COLORS[fact.status]}>
        {adminCompanyBindingStatusLabel(fact.status, t)}
      </Tag>
      <span>{renderText(fact.boundLoginNameMasked)}</span>
      {fact.accountDisabled ? (
        <Tag color="default">{t('adminCompanies.accountDisabled')}</Tag>
      ) : null}
    </div>
  );
}

export function AdminCompanyDetailModal({
  binding,
  onClose,
  onRetry,
  state,
}: AdminCompanyDetailModalProps) {
  const { t } = useI18n();
  const company = state.status === 'ready' ? state.organization : null;

  return (
    <Modal
      cancelButtonProps={{ style: { display: 'none' } }}
      okText={t('adminCompanies.detail.close')}
      open={state.status !== 'idle'}
      title={
        company
          ? t('adminCompanies.detail.titleWithName', { name: company.name })
          : t('adminCompanies.detail.title')
      }
      onCancel={onClose}
      onOk={onClose}
    >
      {state.status === 'loading' ? (
        <LoadingState label={t('adminCompanies.detail.loading')} />
      ) : null}

      {state.status === 'failed' ? (
        <ErrorState
          action={
            <Button size="small" onClick={onRetry}>
              {t('adminCompanies.retry')}
            </Button>
          }
          title={state.message}
        />
      ) : null}

      {company ? (
        <Descriptions bordered column={1} size="small">
          <Descriptions.Item label={t('adminCompanies.detail.companyCode')}>
            {company.organizationCode}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.fullName')}>
            {company.name}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.shortName')}>
            {renderText(company.shortName)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.contactName')}>
            {renderText(company.contactName)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.contactPhone')}>
            {renderText(company.contactPhone)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.email')}>
            {renderText(company.contactEmail)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.address')}>
            {renderText(company.address)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.remark')}>
            {renderText(company.remark)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.enabled')}>
            <Tag color={company.status === 'ACTIVE' ? 'success' : 'default'}>
              {adminCompanyStatusLabel(company.status, t)}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.repairService')}>
            <Tag color={company.isServiceProvider ? 'blue' : 'default'}>
              {company.isServiceProvider ? t('adminCompanies.yes') : t('adminCompanies.no')}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.kind')}>
            {adminCompanyKindLabel(company.kind, t)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.managedList')}>
            {company.isManagedCompany
              ? t('adminCompanies.detail.managed')
              : t('adminCompanies.detail.unmanaged')}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.levelTwo')}>
            {renderBinding(company.isManagedCompany, binding, t)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.createdAt')}>
            {formatDateTimeText(company.createdAt)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminCompanies.detail.updatedAt')}>
            {formatDateTimeText(company.updatedAt)}
          </Descriptions.Item>
        </Descriptions>
      ) : null}
    </Modal>
  );
}
