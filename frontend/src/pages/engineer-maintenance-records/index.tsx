// src/pages/engineer-maintenance-records/index.tsx
//
// 工程师「资料 → 记录历史故障经验」独立入口（任务 06）：
// 列表、新建空白分步表单、既有草稿续填共用同一套报告编辑界面。

import { Alert } from 'antd';
import { useParams } from 'react-router';

import { useAuthSession } from '@/features/auth-session';
import { MaintenanceReportEditorPage, MaintenanceReportList } from '@/features/maintenance-report';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { PageHeader } from '@/shared/ui/page-header';

export function EngineerMaintenanceRecordsPage() {
  return <MaintenanceReportList />;
}

export function EngineerMaintenanceRecordNewPage() {
  const { session } = useAuthSession();

  return (
    <MaintenanceReportEditorPage
      engineerName={session?.userInfo?.nickname ?? ''}
      submissionScope={
        session?.role === 'ENGINEER' && session.engineerOrganizationId != null
          ? { accountId: session.accountId, organizationId: session.engineerOrganizationId }
          : null
      }
      mode="HISTORICAL_CASE"
    />
  );
}

export function EngineerMaintenanceRecordEditorPage() {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const { reportId } = useParams<{ reportId: string }>();
  const parsed = reportId === undefined ? Number.NaN : Number(reportId);

  const back = usePageReturn(
    '/engineer/repair-requests#historical-supplements',
    t('maintenanceReport.backToList'),
  );

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return (
      <div className="page-stack">
        <PageHeader back={back} title={t('maintenanceReport.historical.title')} />
        <Alert showIcon title={t('maintenanceReport.invalidReportId')} type="error" />
      </div>
    );
  }

  return (
    <MaintenanceReportEditorPage
      engineerName={session?.userInfo?.nickname ?? ''}
      submissionScope={
        session?.role === 'ENGINEER' && session.engineerOrganizationId != null
          ? { accountId: session.accountId, organizationId: session.engineerOrganizationId }
          : null
      }
      mode="HISTORICAL_CASE"
      reportId={parsed}
    />
  );
}
