// src/pages/admin-engineer-approvals/index.tsx

import { AdminEngineerApprovalPanel } from '@/features/admin-engineer-approval';
import { useAuthSession } from '@/features/auth-session';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * 工程师注册审批页：只负责标题、布局与组合 feature 公开 UI。
 *
 * 会话等级只用于呈现可见范围提示；授权真源在服务端，
 * 一级全范围、二级仅本公司均由服务端按请求期查库结果独立裁决。
 */
export function AdminEngineerApprovalsPage() {
  const { t } = useI18n();
  const sessionState = useAuthSession();
  const adminLevel = sessionState.session?.adminLevel ?? null;

  return (
    <div className="page-stack">
      <PageHeader
        description={t('adminPage.approvals.description')}
        eyebrow="Engineer Approval"
        title={t('adminPage.approvals.title')}
      />

      <AdminEngineerApprovalPanel adminLevel={adminLevel} />
    </div>
  );
}
