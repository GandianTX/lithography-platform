// src/pages/admin-company-workspace/index.tsx

import { useEffect, useState } from 'react';
import { Alert, Button, Card, Select } from 'antd';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';

import { MyRecordsWorkspace } from '@/widgets/my-records-workspace';
import {
  AdminCompanyManagementPanel,
  fetchAdminCompanies,
} from '@/features/admin-company-management';
import { AdminRepairRequestsTab } from '@/features/admin-document-database';
import { AdminEngineerApprovalPanel } from '@/features/admin-engineer-approval';
import { AdminUserManagementPanel } from '@/features/admin-user-management';
import {
  resolveAuthSessionAdminScope,
  sampleCurrentAuthSessionIdentity,
  useAuthSession,
} from '@/features/auth-session';
import {
  PendingOwnershipReferenceDocumentList,
  ReferenceDocumentList,
} from '@/features/reference-document';

import { useI18n } from '@/shared/i18n';
import { usePageEntryState } from '@/shared/navigation';
import { WorkspaceSectionNav } from '@/shared/ui/workspace-section-nav';

type Workspace = 'people' | 'data';
type CompanyOption = { value: number; label: string };
type Companies = { status: 'loading' | 'failed' } | { status: 'ready'; options: CompanyOption[] };

async function readCompanyOptions(isCurrent: () => boolean): Promise<CompanyOption[]> {
  const pageSize = 50;
  const options: CompanyOption[] = [];
  let page = 1;
  while (isCurrent()) {
    const result = await fetchAdminCompanies({
      page,
      pageSize,
      keyword: null,
      status: null,
      isServiceProvider: null,
    });
    if (result.kind !== 'full') throw new Error('Unexpected company directory result');
    for (const company of result.items) {
      options.push({ value: company.organizationId, label: company.name });
    }
    if (options.length >= result.total || result.items.length < pageSize) return options;
    page++;
  }
  return [];
}

export function AdminCompanyWorkspacePage({
  workspace,
  renderAudit,
}: {
  workspace: Workspace;
  renderAudit?: (organizationId?: number) => ReactNode;
}) {
  const { session } = useAuthSession();
  const identity = sampleCurrentAuthSessionIdentity();
  const scope = session ? resolveAuthSessionAdminScope(session) : 'NONE';
  if (scope === 'NONE') return null;
  return (
    <CompanyWorkspace
      adminLevel={session?.adminLevel ?? null}
      canReviewUnassigned={scope === 'GLOBAL'}
      ownCompanyId={session?.adminOrganizationId ?? undefined}
      key={`${identity?.accountId ?? session?.accountId}:${identity?.epoch}:${scope}:${session?.adminOrganizationId}`}
      renderAudit={renderAudit}
      workspace={workspace}
    />
  );
}

function CompanyWorkspace({
  adminLevel,
  canReviewUnassigned,
  ownCompanyId,
  renderAudit,
  workspace,
}: {
  adminLevel: number | null;
  canReviewUnassigned: boolean;
  ownCompanyId?: number;
  renderAudit?: (organizationId?: number) => ReactNode;
  workspace: Workspace;
}) {
  const { t } = useI18n();
  const entryState = usePageEntryState();
  const [params, setParams] = useSearchParams();
  const [companies, setCompanies] = useState<Companies>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const isLevelOne = adminLevel === 1;
  useEffect(() => {
    if (!isLevelOne) return;
    let current = true;
    void readCompanyOptions(() => current)
      .then((options) => {
        if (current) setCompanies({ status: 'ready', options });
      })
      .catch(() => {
        if (current) setCompanies({ status: 'failed' });
      });
    return () => {
      current = false;
    };
  }, [attempt, isLevelOne]);
  const options = companies.status === 'ready' ? companies.options : [];
  const selectedId = options.find(
    (option) => String(option.value) === params.get('company'),
  )?.value;
  const organizationId = isLevelOne ? selectedId : ownCompanyId;
  const requestedSection = params.get('section');
  const sections =
    workspace === 'people'
      ? [
          { id: 'users', label: t('nav.admin-users.label') },
          { id: 'archive', label: t('nav.admin-companies.label') },
          { id: 'approvals', label: t('nav.admin-engineer-registrations.label') },
        ]
      : [
          { id: 'documents', label: t('adminDocDb.tabs.referenceDocuments') },
          { id: 'my-records', label: t('myRecords.title') },
          { id: 'orders', label: t('nav.admin-orders.label') },
          { id: 'audit', label: t('nav.admin-operation-records.label') },
        ];
  const current = sections.find((item) => item.id === requestedSection) ?? sections[0];

  const companyPath = (section: string) => {
    const next = new URLSearchParams({ section });
    if (selectedId !== undefined) next.set('company', String(selectedId));
    return `/admin/company-workspace/${workspace}?${next.toString()}`;
  };

  return (
    <div className="page-stack">
      <WorkspaceSectionNav
        title={t(workspace === 'people' ? 'workspace.company.people' : 'workspace.company.data')}
        sections={sections.map((item) => ({
          current: current.id === item.id,
          label: item.label,
          to: companyPath(item.id),
        }))}
      />
      {isLevelOne ? (
        <Card size="small">
          {companies.status === 'failed' ? (
            <Alert
              action={
                <Button
                  onClick={() => {
                    setCompanies({ status: 'loading' });
                    setAttempt((n) => n + 1);
                  }}
                >
                  {t('common.retry')}
                </Button>
              }
              type="error"
              title={t('workspace.company.loadFailed')}
            />
          ) : (
            <Select
              allowClear
              aria-label={t('workspace.company.select')}
              loading={companies.status === 'loading'}
              onChange={(value: number | undefined) => {
                const next = new URLSearchParams(params);
                if (value === undefined) next.delete('company');
                else next.set('company', String(value));
                setParams(next);
              }}
              optionFilterProp="label"
              options={options}
              placeholder={t('workspace.company.select')}
              showSearch
              style={{ width: '100%', maxWidth: 440 }}
              value={selectedId}
            />
          )}
        </Card>
      ) : null}
      {isLevelOne && current.id === 'audit' ? (
        <Card size="small">
          <Link state={entryState} to="/admin/operation-records">
            {t('workspace.company.allAuditRecords')}
          </Link>
        </Card>
      ) : null}
      {organizationId === undefined ? (
        <Alert
          showIcon
          title={t(isLevelOne ? 'workspace.company.select' : 'workspace.company.missing')}
          type="info"
        />
      ) : (
        <div className="page-stack" key={`${organizationId}:${current.id}`}>
          {current.id === 'users' ? (
            <AdminUserManagementPanel
              adminLevel={adminLevel}
              organizationId={organizationId}
              sampleSessionIdentity={sampleCurrentAuthSessionIdentity}
            />
          ) : current.id === 'archive' ? (
            <>
              <AdminCompanyManagementPanel
                adminLevel={adminLevel}
                organizationId={organizationId}
                sampleSessionIdentity={sampleCurrentAuthSessionIdentity}
              />
              {canReviewUnassigned && (
                <Card title={t('nav.admin-reference-ownership.label')}>
                  <Alert title={t('workspace.company.unassigned')} showIcon type="info" />
                  <PendingOwnershipReferenceDocumentList />
                </Card>
              )}
            </>
          ) : current.id === 'approvals' ? (
            <AdminEngineerApprovalPanel adminLevel={adminLevel} organizationId={organizationId} />
          ) : current.id === 'documents' ? (
            <ReferenceDocumentList organizationId={organizationId} variant="knowledge-base" />
          ) : current.id === 'my-records' ? (
            <MyRecordsWorkspace organizationId={organizationId} />
          ) : current.id === 'orders' ? (
            <AdminRepairRequestsTab organizationId={organizationId} />
          ) : (
            renderAudit?.(organizationId)
          )}
        </div>
      )}
    </div>
  );
}
