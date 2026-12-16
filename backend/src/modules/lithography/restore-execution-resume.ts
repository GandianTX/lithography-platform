import type { BackupAssetEntity } from './entities/backup-asset.entity';
import type { BackupRestoreRunEntity } from './entities/backup-restore-run.entity';
import { readRestorePackage } from './restore-package-reader';

// Keep the same lock namespace across releases: existing executions must still be visible.
export const RESTORE_EXECUTION_LOCK_PREFIX = 'task09:exec:';

export function verifyRestoreResumePoint(
  run: Pick<
    BackupRestoreRunEntity,
    'confirmation' | 'protectionBackupId' | 'backupId' | 'organizationId'
  >,
  asset: BackupAssetEntity | null,
  installationId: string,
  key: Buffer | null,
): asserts asset is BackupAssetEntity {
  const marker = run.confirmation as { executionProtectionBackupId?: unknown } | null;
  if (
    !asset ||
    asset.localStatus === 'CLEANED' ||
    asset.backupId === run.backupId ||
    asset.backupId !== run.protectionBackupId ||
    marker?.executionProtectionBackupId !== run.protectionBackupId
  ) {
    throw new Error('已冻结的中断任务没有可信执行前回滚点');
  }
  readRestorePackage(asset, run.organizationId, installationId, key);
}
