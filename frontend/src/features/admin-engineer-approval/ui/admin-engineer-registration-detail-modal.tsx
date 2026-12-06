// src/features/admin-engineer-approval/ui/admin-engineer-registration-detail-modal.tsx

/**
 * 工程师注册申请详情弹窗。
 *
 * 详情按主键单独读取，加载中 / 失败（含重试）/ 就绪三态齐全；
 * 只展示审批决策所需的公开资料与申请事实，不出现凭据或不相关账号字段。
 *
 * 批准 / 拒绝动作放在本弹窗内，依据**刚读取的同一申请详情**与待审状态展示；
 * 真实姓名与昵称分开展示，真实姓名为空时按空显示，绝不用昵称冒充。
 */

import { Button, Descriptions, Modal, Space, Tag } from 'antd';

import { useI18n } from '@/shared/i18n';
import { ErrorState } from '@/shared/ui/error-state';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { LoadingState } from '@/shared/ui/loading-state';

import {
  ADMIN_ENGINEER_STATUS_COLORS,
  adminEngineerStatusLabel,
  canDecide,
} from '../application/admin-engineer-approval.policy';
import type { AdminEngineerRegistrationDetail } from '../application/admin-engineer-approval.types';
import type { AdminEngineerRegistrationDetailState } from '../application/use-admin-engineer-registration-detail';

type AdminEngineerRegistrationDetailModalProps = {
  approving: boolean;
  onApprove: (registration: AdminEngineerRegistrationDetail) => void;
  onClose: () => void;
  onReject: (registration: AdminEngineerRegistrationDetail) => void;
  onRetry: () => void;
  state: AdminEngineerRegistrationDetailState;
};

function renderText(value: string | null): string {
  return value ?? '—';
}

export function AdminEngineerRegistrationDetailModal({
  approving,
  onApprove,
  onClose,
  onReject,
  onRetry,
  state,
}: AdminEngineerRegistrationDetailModalProps) {
  const { t } = useI18n();
  const registration = state.status === 'ready' ? state.registration : null;

  return (
    <Modal
      footer={
        <Space>
          <Button onClick={onClose}>{t('adminEngineerApproval.detail.close')}</Button>
          {registration !== null && canDecide(registration.status) ? (
            <>
              <Button danger onClick={() => onReject(registration)}>
                {t('adminEngineerApproval.detail.reject')}
              </Button>
              <Button loading={approving} type="primary" onClick={() => onApprove(registration)}>
                {t('adminEngineerApproval.detail.approve')}
              </Button>
            </>
          ) : null}
        </Space>
      }
      open={state.status !== 'idle'}
      title={
        registration
          ? t('adminEngineerApproval.detail.titleWithName', {
              name: registration.applicant.nickname,
            })
          : t('adminEngineerApproval.detail.title')
      }
      onCancel={onClose}
    >
      {state.status === 'loading' ? (
        <LoadingState label={t('adminEngineerApproval.detail.loading')} />
      ) : null}

      {state.status === 'failed' ? (
        <ErrorState
          action={
            <Button size="small" onClick={onRetry}>
              {t('adminEngineerApproval.retry')}
            </Button>
          }
          title={state.message}
        />
      ) : null}

      {registration ? (
        <Descriptions bordered column={1} size="small">
          <Descriptions.Item label={t('adminEngineerApproval.detail.realName')}>
            {renderText(registration.applicant.realName)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.nickname')}>
            {registration.applicant.nickname}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.loginName')}>
            {renderText(registration.applicant.loginName)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.phone')}>
            {renderText(registration.applicant.phone)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.email')}>
            {renderText(registration.applicant.contactEmail)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.organization')}>
            {renderText(registration.organizationName)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.applicationNote')}>
            {renderText(registration.applicationNote)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.status')}>
            <Tag color={ADMIN_ENGINEER_STATUS_COLORS[registration.status]}>
              {adminEngineerStatusLabel(registration.status)}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.submittedAt')}>
            {formatDateTimeText(registration.submittedAt)}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.reviewedAt')}>
            {renderText(
              registration.reviewedAt ? formatDateTimeText(registration.reviewedAt) : null,
            )}
          </Descriptions.Item>
          <Descriptions.Item label={t('adminEngineerApproval.detail.reviewComment')}>
            {renderText(registration.reviewComment)}
          </Descriptions.Item>
        </Descriptions>
      ) : null}
    </Modal>
  );
}
