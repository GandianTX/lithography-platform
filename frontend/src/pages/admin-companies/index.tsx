// src/pages/admin-companies/index.tsx

import { AdminCompanyManagementPanel } from '@/features/admin-company-management';
import { sampleCurrentAuthSessionIdentity, useAuthSession } from '@/features/auth-session';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * 公司档案页：只负责标题、布局与组合 feature 公开 UI。
 *
 * 会话等级只用于选择读入口与是否呈现写入口；授权真源在服务端，
 * 等级缺失时按只读名称名单降级，服务端仍会独立拒绝越权调用。
 */
export function AdminCompaniesPage() {
  const { t } = useI18n();
  const sessionState = useAuthSession();
  const adminLevel = sessionState.session?.adminLevel ?? null;
  const identity = sampleCurrentAuthSessionIdentity();
  // 同级换号或重新登录必须重挂载：否则旧面板的在途回包与短生命周期凭据 state 会被新会话复用
  const panelKey = `${identity?.accountId ?? 'none'}:${identity?.epoch ?? 'none'}:${adminLevel ?? 'none'}`;

  return (
    <div className="page-stack">
      <PageHeader
        description={t('adminPage.companies.description')}
        eyebrow="Company Management"
        title={t('adminPage.companies.title')}
      />

      {/* 身份/等级变化即重挂载：在途请求与短生命周期凭据 state 一并丢弃 */}
      <AdminCompanyManagementPanel
        key={panelKey}
        adminLevel={adminLevel}
        sampleSessionIdentity={sampleCurrentAuthSessionIdentity}
      />
    </div>
  );
}
