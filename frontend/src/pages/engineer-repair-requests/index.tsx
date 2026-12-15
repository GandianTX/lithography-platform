// src/pages/engineer-repair-requests/index.tsx

import { Navigate, useLocation, useSearchParams } from 'react-router';

import { EngineerMaintenanceList } from '@/widgets/engineer-maintenance-list';
import { useAuthSession } from '@/features/auth-session';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

export function EngineerRepairRequestsPage() {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const { hash, key } = useLocation();
  const [params] = useSearchParams();
  const scope = params.get('scope');
  const orderScope =
    scope === 'ALL' || scope === 'AVAILABLE' || scope === 'MINE' || scope === 'TAKEN_BY_OTHER'
      ? scope
      : null;
  if (session?.role === 'ENGINEER' && hash === '#history-library') {
    return <Navigate replace to="/reference-documents" />;
  }

  const relatedHistory = hash === '#historical-supplements';

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Maintenance Workspace" title={t('workspace.engineer.requests')} />
      {session?.role === 'ENGINEER' ? (
        <EngineerMaintenanceList
          key={`${session.accountId}:${session.engineerOrganizationId ?? ''}:${key}`}
          engineerName={session.userInfo?.nickname?.trim() || String(session.accountId)}
          initialSource={relatedHistory ? 'SUPPLEMENT' : orderScope ? 'REQUEST' : 'ALL'}
          initialStatus={relatedHistory ? 'ALL' : (orderScope ?? 'ALL')}
        />
      ) : null}
    </div>
  );
}
