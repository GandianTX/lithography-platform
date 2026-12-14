// src/pages/my-record-detail/index.tsx

import { useParams } from 'react-router';

import { useAuthSession } from '@/features/auth-session';
import { MyRecordDetailPanel, parseMyRecordIdParam } from '@/features/my-records';
import { SourceSyncConflictAction } from '@/features/sync-conflict';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { PageHeader } from '@/shared/ui/page-header';

/** 本人记录只读详情页：非法路由参数不发请求，直接呈现 not-found */
export function MyRecordDetailPage() {
  const { t } = useI18n();
  const back = usePageReturn('/engineer/records', t('myRecords.action.back'));
  const { session } = useAuthSession();
  const { recordId } = useParams();

  return (
    <div className="page-stack">
      <PageHeader
        back={back}
        description={t('myRecords.detail.description')}
        eyebrow={t('myRecords.detail.eyebrow')}
        title={t('myRecords.detail.title')}
      />
      <MyRecordDetailPanel
        renderConflictAction={(id, reload) => (
          <SourceSyncConflictAction conflictId={id} onConfirmed={reload} />
        )}
        activeRole={session?.role}
        recordId={parseMyRecordIdParam(recordId)}
      />
    </div>
  );
}
