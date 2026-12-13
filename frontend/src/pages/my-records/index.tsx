// src/pages/my-records/index.tsx

import { useState } from 'react';
import { Button } from 'antd';

import { useAuthSession } from '@/features/auth-session';
import { MyRecordsList } from '@/features/my-records';
import { RecordPackageExportDialog } from '@/features/record-package';
import { SourceSyncConflictAction } from '@/features/sync-conflict';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * 我的资料记录页（任务 07，布局参考 Demo V44 的 V24MyRecords）。
 *
 * 路由 /engineer/records 复用 protectedRouteLoader；ENGINEER 与 SUPER_ADMIN 均放行
 * （导航目录对管理员隐藏入口，他人草稿不可见由后端归属谓词保证）。
 * 历史补档入口由维护需求页承接，资料记录只承担资料管理。
 * 草稿续填入口以会话角色快照作为第一道展示条件（管理员不可续填）。
 */
export function MyRecordsPage() {
  const { t } = useI18n();
  const { session } = useAuthSession();
  // 来源页导出入口（任务 09 S3 补丁 P1）：记录标识随行携带，用户不手抄记录 ID；
  // 公司由服务端按可信 session 范围取，授权由后端逐条复核。
  const [exportRecordId, setExportRecordId] = useState<number | null>(null);

  return (
    <div className="page-stack">
      <PageHeader
        description={t('myRecords.description')}
        eyebrow={t('myRecords.eyebrow')}
        title={t('myRecords.title')}
      />
      <MyRecordsList
        onOpenConflict={(id, reload) => (
          <SourceSyncConflictAction conflictId={id} onConfirmed={reload} />
        )}
        activeRole={session?.role}
        renderExportAction={(record) => (
          <Button onClick={() => setExportRecordId(record.id)} size="small" type="link">
            {t('myRecords.action.exportPackage')}
          </Button>
        )}
      />
      <RecordPackageExportDialog
        onClose={() => setExportRecordId(null)}
        open={exportRecordId !== null}
        recordIds={exportRecordId === null ? [] : [exportRecordId]}
        resourceType="MAINTENANCE_REPORT"
        sessionKey={session?.accountId ?? null}
      />
    </div>
  );
}
