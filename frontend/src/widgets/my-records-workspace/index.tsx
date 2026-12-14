// src/widgets/my-records-workspace/index.tsx

import { useState } from 'react';
import { Button } from 'antd';

import { useAuthSession } from '@/features/auth-session';
import { MyRecordsList } from '@/features/my-records';
import { RecordPackageExportDialog } from '@/features/record-package';
import { SourceSyncConflictAction } from '@/features/sync-conflict';

import { useI18n } from '@/shared/i18n';

export function MyRecordsWorkspace({ organizationId }: { organizationId?: number }) {
  const { t } = useI18n();
  const { session } = useAuthSession();
  // 来源页导出入口（任务 09 S3 补丁 P1）：记录标识随行携带，用户不手抄记录 ID；
  // 管理工作台传所选公司；独立入口省略时由服务端取可信本公司，记录授权仍逐条复核。
  const [exportRecordId, setExportRecordId] = useState<number | null>(null);

  return (
    <div className="page-stack">
      <MyRecordsList
        onOpenConflict={(id, reload) => (
          <SourceSyncConflictAction conflictId={id} onConfirmed={reload} />
        )}
        activeRole={session?.role}
        organizationId={organizationId}
        renderExportAction={(record) => (
          <Button onClick={() => setExportRecordId(record.id)} size="small" type="link">
            {t('myRecords.action.exportPackage')}
          </Button>
        )}
      />
      <RecordPackageExportDialog
        onClose={() => setExportRecordId(null)}
        open={exportRecordId !== null}
        organizationId={organizationId}
        recordIds={exportRecordId === null ? [] : [exportRecordId]}
        resourceType="MAINTENANCE_REPORT"
        sessionKey={session?.accountId ?? null}
      />
    </div>
  );
}
