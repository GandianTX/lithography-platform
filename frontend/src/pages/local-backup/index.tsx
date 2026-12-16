import { useEffect, useState } from 'react';
import { Alert, Card, Select } from 'antd';
import { useSearchParams } from 'react-router';

import { fetchAdminCompanies } from '@/features/admin-company-management';
import { useAuthSession } from '@/features/auth-session';
import { LocalBackupPanel } from '@/features/local-backup';

import { useI18n } from '@/shared/i18n';
import { SecondaryButton } from '@/shared/ui/buttons';
import { PageHeader } from '@/shared/ui/page-header';

type CompanyOption = { value: number; label: string };
type CompanyState =
  | { status: 'loading' | 'failed' }
  | { status: 'ready'; options: CompanyOption[] };

function GlobalAdminBackup() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const [state, setState] = useState<CompanyState>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const options = new Map<number, string>();
      const pageSize = 50;
      for (let page = 1; active; page += 1) {
        const response = await fetchAdminCompanies({
          page,
          pageSize,
          keyword: null,
          status: null,
          isServiceProvider: null,
        });
        if (response.kind !== 'full') throw new Error('Unexpected company directory result');
        for (const company of response.items) options.set(company.organizationId, company.name);
        if (response.items.length < pageSize || page * pageSize >= response.total) {
          if (active)
            setState({
              status: 'ready',
              options: Array.from(options, ([value, label]) => ({ value, label })),
            });
          break;
        }
      }
    };
    void load().catch(() => {
      if (active) setState({ status: 'failed' });
    });
    return () => {
      active = false;
    };
  }, [retry]);
  const options = state.status === 'ready' ? state.options : [];
  const organizationId = options.find(
    ({ value }) => String(value) === params.get('company'),
  )?.value;

  return (
    <>
      <Card size="small">
        {state.status === 'failed' ? (
          <Alert
            type="error"
            title={t('workspace.company.loadFailed')}
            action={
              <SecondaryButton
                onClick={() => {
                  setState({ status: 'loading' });
                  setRetry((n) => n + 1);
                }}
              >
                {t('common.retry')}
              </SecondaryButton>
            }
          />
        ) : (
          <Select<number>
            allowClear
            showSearch
            optionFilterProp="label"
            aria-label={t('workspace.company.select')}
            placeholder={t('workspace.company.select')}
            loading={state.status === 'loading'}
            disabled={busy || state.status !== 'ready'}
            options={options}
            value={organizationId}
            onChange={(value) => {
              const next = new URLSearchParams(params);
              if (value === undefined) next.delete('company');
              else next.set('company', String(value));
              setParams(next);
            }}
          />
        )}
      </Card>
      {organizationId === undefined ? (
        <Alert type="info" showIcon title={t('local-backup.company.required')} />
      ) : (
        <LocalBackupPanel
          key={organizationId}
          canPrecheck
          organizationId={organizationId}
          onRestoreBusy={setBusy}
        />
      )}
    </>
  );
}

export function LocalBackupPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useI18n();
  const { session, status } = useAuthSession();
  const authenticated = status === 'authenticated' && session !== null;
  const canPrecheck = authenticated && session.role === 'SUPER_ADMIN';
  const key = String(session?.accountId ?? '');
  return (
    <div className="page-stack v44-panel-page">
      {!embedded && (
        <PageHeader
          description={t('local-backup.description')}
          eyebrow="Local Backup"
          title={t('local-backup.title')}
        />
      )}
      {canPrecheck && session.adminLevel === 1 ? (
        <GlobalAdminBackup key={key} />
      ) : authenticated ? (
        <LocalBackupPanel key={key} canPrecheck={canPrecheck} />
      ) : null}
    </div>
  );
}
