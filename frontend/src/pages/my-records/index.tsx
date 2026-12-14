// src/pages/my-records/index.tsx

import { MyRecordsWorkspace } from '@/widgets/my-records-workspace';

import { useI18n } from '@/shared/i18n';
import { PageHeader } from '@/shared/ui/page-header';

export function MyRecordsPage() {
  const { t } = useI18n();
  return (
    <div className="page-stack">
      <PageHeader
        description={t('myRecords.description')}
        eyebrow={t('myRecords.eyebrow')}
        title={t('myRecords.title')}
      />
      <MyRecordsWorkspace />
    </div>
  );
}
