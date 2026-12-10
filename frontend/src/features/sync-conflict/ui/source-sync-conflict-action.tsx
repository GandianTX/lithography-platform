// src/features/sync-conflict/ui/source-sync-conflict-action.tsx

import { useEffect, useState } from 'react';
import { Button, Drawer } from 'antd';

import { useI18n } from '@/shared/i18n';

import { fetchSyncConflicts } from '../infrastructure/sync-conflict-adapter';

import { SyncConflictDetailPanel } from './sync-conflict-detail-panel';

export function SourceSyncConflictAction({
  conflictId,
  repairRequestId,
}: {
  conflictId?: string;
  repairRequestId?: number;
}) {
  const { t } = useI18n();
  const [detected, setDetected] = useState<{ requestId: number; conflictId: string } | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    if (conflictId || repairRequestId === undefined) return;
    let current = true;
    void fetchSyncConflicts({
      statusOnlyPending: true,
      page: 1,
      pageSize: 2,
      sourceRepairRequestId: repairRequestId,
    })
      .then(({ items, total }) => {
        if (current && total === 1 && items.length === 1 && items[0]?.status === 'PENDING') {
          setDetected({ requestId: repairRequestId, conflictId: items[0].conflictId });
        }
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [conflictId, repairRequestId]);
  const available =
    conflictId ?? (detected?.requestId === repairRequestId ? detected?.conflictId : undefined);
  if (!available) return null;
  return (
    <>
      <Button size="small" onClick={() => setOpened(available)}>
        {t('myRecords.sync.conflictAction')}
      </Button>
      <Drawer
        open={opened !== null}
        onClose={() => setOpened(null)}
        title={t('syncConflict.detail.title')}
        size={720}
      >
        {opened === null ? null : <SyncConflictDetailPanel conflictId={opened} key={opened} />}
      </Drawer>
    </>
  );
}
