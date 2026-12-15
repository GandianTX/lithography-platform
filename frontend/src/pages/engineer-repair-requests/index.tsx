// src/pages/engineer-repair-requests/index.tsx

import { useLocation, useSearchParams } from 'react-router';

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
  const relatedHistory = hash === '#historical-supplements' || hash === '#history-library';

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Maintenance Workspace" title={t('workspace.engineer.requests')} />
      {session?.role === 'ENGINEER' ? (
        <EngineerMaintenanceList
          key={`${session.accountId}:${session.engineerOrganizationId ?? ''}:${key}`}
          engineerName={session.userInfo?.nickname?.trim() || String(session.accountId)}
          initialSource={orderScope ? 'REQUEST' : relatedHistory ? 'SUPPLEMENT' : 'ALL'}
          initialStatus={orderScope ?? (hash === '#history-library' ? 'FORMAL' : 'ALL')}
        />
      ) : null}
    </div>
  );
}
