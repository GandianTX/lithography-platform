import type { EntityManager } from 'typeorm';
import { BackupRestoreRunEntity } from './entities/backup-restore-run.entity';
import type { LocalBackupRunEntity } from './entities/local-backup-run.entity';
import { LocalWriteHoldEntity } from './entities/local-write-hold.entity';

/** Paired statuses distinguish newly generated restore-only backup runs without changing the trigger enum. */
export function isProtectionRun(
  run: Pick<LocalBackupRunEntity, 'triggerType' | 'manualUploadStatus' | 'manualCleanupStatus'>,
): boolean {
  return (
    run.triggerType === 'MANUAL' &&
    run.manualUploadStatus === 'NOT_REQUIRED' &&
    run.manualCleanupStatus === 'NOT_REQUIRED'
  );
}

export async function readRestoreBackupDependencies(
  manager: EntityManager | undefined,
  organizationId: number,
): Promise<{ active: Set<string>; protection: Set<string> }> {
  const active = new Set<string>();
  const protection = new Set<string>();
  // Unit seams can use repository doubles without a manager. Real repositories always have one.
  if (!manager) return { active, protection };
  const rows = await manager.getRepository(BackupRestoreRunEntity).find({
    where: { organizationId },
    select: {
      restoreId: true,
      status: true,
      checkStatus: true,
      backupId: true,
      protectionBackupId: true,
      checkSnapshot: true,
    },
  });
  if (rows.length === 0) return { active, protection };
  const holds = await manager.getRepository(LocalWriteHoldEntity).find({
    where: { organizationId, status: 'ACTIVE' },
    select: { restoreId: true },
  });
  const ongoing = new Set(holds.map((hold) => hold.restoreId));
  for (const row of rows) {
    const snapshot = JSON.parse(row.checkSnapshot) as { protection?: { backupId?: unknown } };
    const backup = snapshot.protection?.backupId;
    const protectionIds = [row.protectionBackupId, backup].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    for (const id of protectionIds) protection.add(id);
    if (
      ongoing.has(row.restoreId) ||
      row.status === 'RUNNING' ||
      (row.status === 'PENDING' && row.checkStatus === 'PASSED')
    ) {
      active.add(row.backupId);
      for (const id of protectionIds) active.add(id);
    }
  }
  return { active, protection };
}
