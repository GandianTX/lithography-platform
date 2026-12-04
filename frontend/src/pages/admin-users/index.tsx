// src/pages/admin-users/index.tsx

import { AdminUserManagementPanel } from '@/features/admin-user-management';
import { sampleCurrentAuthSessionIdentity, useAuthSession } from '@/features/auth-session';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * 用户管理页：只负责标题、布局与组合 feature 公开 UI，
 * 业务状态、GraphQL 调用与权限展示策略全部收束在 features/admin-user-management。
 *
 * 会话等级只用于呈现可见范围提示；授权真源在服务端，
 * 一级全范围、二级仅本公司均由服务端按请求期查库结果独立裁决。
 */
export function AdminUsersPage() {
  const { t } = useI18n();
  const sessionState = useAuthSession();
  const adminLevel = sessionState.session?.adminLevel ?? null;
  const identity = sampleCurrentAuthSessionIdentity();
  // 同级换号或重新登录必须重挂载：否则旧面板的在途回包与短生命周期凭据 state 会被新会话复用
  const panelKey = `${identity?.accountId ?? 'none'}:${identity?.epoch ?? 'none'}:${adminLevel ?? 'none'}`;

  return (
    <div className="page-stack">
      <PageHeader
        description={t('adminPage.users.description')}
        eyebrow="User Management"
        title={t('adminPage.users.title')}
      />

      {/* 身份/等级变化即重挂载：在途请求与短生命周期凭据 state 一并丢弃 */}
      <AdminUserManagementPanel
        key={panelKey}
        adminLevel={adminLevel}
        sampleSessionIdentity={sampleCurrentAuthSessionIdentity}
      />
    </div>
  );
}
