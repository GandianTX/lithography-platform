// src/pages/engineer-repair-requests/index.tsx

import { useEffect } from 'react';
import { Button, Collapse } from 'antd';
import { useLocation, useNavigate, useSearchParams } from 'react-router';

import { useAuthSession } from '@/features/auth-session';
import { MaintenanceReportList } from '@/features/maintenance-report';
import { ReferenceDocumentList } from '@/features/reference-document';
import type { EngineerRepairListScope } from '@/features/repair-request';
import { EngineerRepairRequestList } from '@/features/repair-request';

import { useI18n } from '@/shared/i18n';
import { usePageEntryState } from '@/shared/navigation';
import { DataCard } from '@/shared/ui/data-card';
import { PageHeader } from '@/shared/ui/page-header';

const SUPPLEMENTS_ID = 'historical-supplements';
const LIBRARY_ID = 'history-library';
const SCOPE_PARAM_VALUES: readonly EngineerRepairListScope[] = [
  'ALL',
  'AVAILABLE',
  'MINE',
  'TAKEN_BY_OTHER',
];

/**
 * 维护需求复用三条独立读链：客户工单、本人历史补档、已入库资料。
 * 列表权限和分页继续由各自的既有业务查询负责。
 */
export function EngineerRepairRequestsPage() {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const engineer = session?.role === 'ENGINEER' ? session : undefined;
  const navigate = useNavigate();
  const entryState = usePageEntryState('#historical-supplements');
  const { hash } = useLocation();
  const [searchParams] = useSearchParams();
  const initialScope = SCOPE_PARAM_VALUES.find((value) => value === searchParams.get('scope'));
  const canUseHistory = engineer !== undefined;
  const openLibrary = hash === `#${LIBRARY_ID}`;

  useEffect(() => {
    if (!canUseHistory || (hash !== `#${SUPPLEMENTS_ID}` && hash !== `#${LIBRARY_ID}`)) return;
    // From a detail page, land at the originating section instead of the order table.
    document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: 'start' });
  }, [canUseHistory, hash]);

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Maintenance Workspace" title={t('workspace.engineer.requests')} />
      <section aria-label={t('workspace.engineer.orderSection')} className="page-stack">
        <div>
          <h2 className="font-semibold text-text">{t('workspace.engineer.orderSection')}</h2>
          <p className="text-sm text-text-secondary">{t('workspace.engineer.orderHelp')}</p>
        </div>
        <EngineerRepairRequestList
          initialScope={initialScope}
          key={session?.accountId ?? 'anonymous'}
        />
      </section>
      {engineer && (
        <>
          <section aria-label={t('workspace.engineer.supplementSection')} id={SUPPLEMENTS_ID}>
            <DataCard
              extra={
                <Button
                  type="primary"
                  onClick={() =>
                    void navigate('/engineer/maintenance-records/new', { state: entryState })
                  }
                >
                  {t('workspace.engineer.newSupplement')}
                </Button>
              }
              title={t('workspace.engineer.supplementSection')}
            >
              <p className="mb-4 text-sm text-text-secondary">
                {t('workspace.engineer.supplementHelp')}
              </p>
              <MaintenanceReportList
                embedded
                key={`${engineer.accountId}:${engineer.engineerOrganizationId ?? 'no-org'}`}
              />
            </DataCard>
          </section>
          <section aria-label={t('nav.reference-documents.label')} id={LIBRARY_ID}>
            <Collapse
              defaultActiveKey={openLibrary ? ['reference'] : []}
              key={openLibrary ? 'open-library' : 'ordinary-library'}
              items={[
                {
                  key: 'reference',
                  label: t('nav.reference-documents.label'),
                  children: (
                    <>
                      <p className="mb-4 text-sm text-text-secondary">
                        {t('workspace.engineer.libraryHelp')}
                      </p>
                      <ReferenceDocumentList />
                    </>
                  ),
                },
              ]}
            />
          </section>
        </>
      )}
    </div>
  );
}
