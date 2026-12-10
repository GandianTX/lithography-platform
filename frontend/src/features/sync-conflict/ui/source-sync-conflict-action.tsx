// src/features/sync-conflict/ui/source-sync-conflict-action.tsx

import { useEffect, useState } from 'react';
import { Button, Drawer } from 'antd';

import { useI18n } from '@/shared/i18n';

import { fetchSyncConflicts } from '../infrastructure/sync-conflict-adapter';

import { SyncConflictDetailPanel } from './sync-conflict-detail-panel';

export function SourceSyncConflictAction({
  conflictId,
  repairRequestId,
  onConfirmed,
}: {
  conflictId?: string;
  repairRequestId?: number;
  onConfirmed?: () => void;
}) {
  const { t } = useI18n();
  const [detected, setDetected] = useState<{
    requestId: number;
    generation: number;
    conflictId: string | null;
  } | null>(null);
  const [generation, setGeneration] = useState(0);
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
      .then(({ items, total, truncated }) => {
        if (!current) return;
        const only = items[0];
        setDetected({
          requestId: repairRequestId,
          generation,
          conflictId:
            truncated === false && total === 1 && items.length === 1 && only?.status === 'PENDING'
              ? only.conflictId
              : null,
        });
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [conflictId, repairRequestId, generation]);
  const available =
    conflictId ??
    (detected?.requestId === repairRequestId && detected?.generation === generation
      ? detected.conflictId
      : null);

  const handleConfirmed = () => {
    setOpened(null);
    setGeneration((previous) => previous + 1);
    onConfirmed?.();
  };
  if (!available && opened === null) return null;
  return (
    <>
      {available ? (
        <Button size="small" onClick={() => setOpened(available)}>
          {t('myRecords.sync.conflictAction')}
        </Button>
      ) : null}
      <Drawer
        open={opened !== null}
        onClose={() => setOpened(null)}
        title={t('syncConflict.detail.title')}
        size={720}
      >
        {opened === null ? null : (
          <SyncConflictDetailPanel conflictId={opened} key={opened} onConfirmed={handleConfirmed} />
        )}
      </Drawer>
    </>
  );
}
