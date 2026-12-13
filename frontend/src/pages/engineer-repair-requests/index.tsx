// src/pages/engineer-repair-requests/index.tsx

import { Button, Collapse } from 'antd';
import { useNavigate, useSearchParams } from 'react-router';

import { useAuthSession } from '@/features/auth-session';
import { fetchMyMaintenanceReports } from '@/features/maintenance-report';
import { ReferenceDocumentList } from '@/features/reference-document';
import type { EngineerRepairListScope } from '@/features/repair-request';
import { EngineerRepairRequestList } from '@/features/repair-request';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * 工程师维修申请列表页。
 *
 * 路由 /engineer/repair-requests 在 app/router 注册并复用
 * protectedRouteLoader；页面只装配 feature 公开组件，不持有 Session、
 * Token、角色映射或另一份列表真源。
 *
 * 支持以查询参数恢复范围状态（如 /engineer/repair-requests?scope=MINE
 * 供首页「我的接单」快捷入口进入）：仅接受后端四态合法值，非法值回落默认 ALL。
 */
async function loadHistoricalSupplements(page: number, pageSize: number) {
  const result = await fetchMyMaintenanceReports({ page, pageSize, sourceType: 'HISTORICAL_CASE' });
  if (result.total == null) throw new Error('Missing historical supplement count');
  return { items: result.items, total: result.total };
}

const SCOPE_PARAM_KEY = 'scope';

const SCOPE_PARAM_VALUES: readonly EngineerRepairListScope[] = [
  'ALL',
  'AVAILABLE',
  'MINE',
  'TAKEN_BY_OTHER',
];

function parseScopeParam(raw: string | null): EngineerRepairListScope | undefined {
  return SCOPE_PARAM_VALUES.find((value) => value === raw);
}

export function EngineerRepairRequestsPage() {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const engineer = session?.role === 'ENGINEER' ? session : undefined;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialScope = parseScopeParam(searchParams.get(SCOPE_PARAM_KEY));

  return (
    <div className="page-stack">
      <PageHeader
        description={t('engineer.listDescription')}
        eyebrow="Repair Requests"
        title={t('workspace.engineer.requests')}
        extra={
          engineer ? (
            <Button
              type="primary"
              onClick={() => void navigate('/engineer/maintenance-records/new')}
            >
              {t('workspace.engineer.newSupplement')}
            </Button>
          ) : null
        }
      />
      <EngineerRepairRequestList
        engineerId={engineer?.accountId}
        initialScope={initialScope}
        key={session?.accountId ?? 'no-session'}
        loadSupplements={engineer ? loadHistoricalSupplements : undefined}
      />
      {engineer && (
        <Collapse
          items={[
            {
              key: 'reference',
              label: t('nav.reference-documents.label'),
              children: <ReferenceDocumentList />,
            },
          ]}
        />
      )}
    </div>
  );
}
