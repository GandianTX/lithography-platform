import {
  LOCAL_BACKUP_FAILURE_REASON,
  LOCAL_RESTORE_EXECUTION_REASON_CODES,
} from '@core/local-runtime/policy/local-backup-failure-reason';
import { restoreCheckFindingCodeValues } from '@core/local-runtime/policy/restore-precheck.policy';
import { parseProtectionKey } from '@core/local-runtime/policy/protected-backup.policy';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  LOCAL_BACKUP_PROTECTION,
  type ProtectedBackupMaterial,
} from '@usecases/common/ports/protected-backup.contract';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { BackupAssetEntity } from '../entities/backup-asset.entity';
import {
  RESTORE_EXECUTION_LOCK_PREFIX,
  verifyRestoreResumePoint,
} from '../restore-execution-resume';
import { readRestorePackage } from '../restore-package-reader';
import { BackupRestoreRunEntity } from '../entities/backup-restore-run.entity';

type RestoreTaskState =
  | 'PRECHECKED'
  | 'PRECHECK_FAILED'
  | 'ACCEPTED'
  | 'EXECUTING'
  | 'RESUMABLE'
  | 'MANUAL_INTERVENTION'
  | 'CANCELLED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'INTERRUPTED';

export interface LocalRestoreTask {
  restoreId: string;
  backupId: string;
  protectionBackupId: string | null;
  organizationId: number;
  state: RestoreTaskState;
  checkedAt: string | null;
  acceptedAt: string | null;
  finishedAt: string | null;
  holdRetained: boolean;
  findings: Array<{ code: string; message: string }>;
  reasonCode: string | null;
  rolledBack: boolean;
}

export interface LocalRestoreTaskPage {
  items: LocalRestoreTask[];
  hasMore: boolean;
}

const RESTORE_TASK_PAGE_SIZE = 50;

type TaskRow = {
  restoreId: string;
  backupId: string;
  protectionBackupId: string | null;
  organizationId: number;
  status: string;
  checkStatus: string | null;
  checkSnapshot: string | null;
  accepted: number;
  startedAt: Date | string | null;
  finishedAt: Date | string | null;
  holdRetained: number;
  resultSummary: string | null;
  executionLockFree?: number | null;
  resumeVerified?: boolean;
  confirmation?: unknown;
};

const safeFindingCodes = new Set<string>(Object.values(restoreCheckFindingCodeValues));
const safeReasons = new Set<string>([
  ...Object.values(LOCAL_BACKUP_FAILURE_REASON),
  ...Object.values(LOCAL_RESTORE_EXECUTION_REASON_CODES),
]);

function dateText(value: unknown): string | null {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The execution lock is an observation; the execution command must acquire it again. */
export function toLocalRestoreTask(row: TaskRow): LocalRestoreTask | null {
  const holdRetained = Number(row.holdRetained) === 1;
  const summary = objectValue(row.resultSummary);
  let state: RestoreTaskState;
  switch (row.status) {
    case 'PENDING':
      if (row.checkStatus !== 'PASSED' && row.checkStatus !== 'FAILED') return null;
      state = holdRetained
        ? 'MANUAL_INTERVENTION'
        : row.checkStatus === 'PASSED'
          ? 'PRECHECKED'
          : typeof objectValue(summary.cancellation).at === 'string'
            ? 'CANCELLED'
            : 'PRECHECK_FAILED';
      break;
    case 'RUNNING':
      if (Number(row.accepted) !== 1 || row.checkStatus !== 'PASSED' || !row.protectionBackupId)
        return null;
      state =
        row.executionLockFree !== null &&
        row.executionLockFree !== undefined &&
        Number(row.executionLockFree) === 0
          ? 'EXECUTING'
          : !holdRetained
            ? 'ACCEPTED'
            : row.resumeVerified === true
              ? 'RESUMABLE'
              : 'MANUAL_INTERVENTION';
      break;
    case 'SUCCEEDED':
    case 'FAILED':
    case 'INTERRUPTED':
      state = row.status;
      break;
    default:
      return null;
  }
  const snapshot = objectValue(row.checkSnapshot);
  const protection = objectValue(snapshot.protection);
  const findings = (Array.isArray(snapshot.findings) ? snapshot.findings : []).flatMap(
    (f: unknown) => {
      const { code, message } = objectValue(f);
      return typeof code === 'string' &&
        safeFindingCodes.has(code) &&
        typeof message === 'string' &&
        safeReasons.has(message)
        ? [{ code, message }]
        : [];
    },
  );
  return {
    restoreId: row.restoreId,
    backupId: row.backupId,
    protectionBackupId:
      row.protectionBackupId ??
      (typeof protection.backupId === 'string' ? protection.backupId : null),
    organizationId: row.organizationId,
    state,
    checkedAt: dateText(snapshot.checked_at),
    acceptedAt: Number(row.accepted) === 1 ? dateText(row.startedAt) : null,
    finishedAt: dateText(
      state === 'CANCELLED' ? objectValue(summary.cancellation).at : row.finishedAt,
    ),
    holdRetained,
    findings,
    reasonCode:
      typeof summary.reasonCode === 'string' && safeReasons.has(summary.reasonCode)
        ? summary.reasonCode
        : null,
    rolledBack: summary.rolledBack === true,
  };
}

@Injectable()
export class LocalRestoreTasksQueryService {
  constructor(
    @InjectRepository(BackupRestoreRunEntity)
    private readonly restoreRunRepository: Repository<BackupRestoreRunEntity>,
    @Optional()
    @Inject(LOCAL_BACKUP_PROTECTION)
    private readonly backupProtection?: ProtectedBackupMaterial,
  ) {}

  async list(
    installationId: string,
    organizationId: number,
    restoreId?: string,
    offset = 0,
  ): Promise<LocalRestoreTaskPage> {
    const limit = restoreId === undefined ? RESTORE_TASK_PAGE_SIZE + 1 : 1;
    const rows = await this.restoreRunRepository.query<TaskRow[]>(
      `SELECT r.restore_id AS restoreId, r.backup_id AS backupId,
         r.protection_backup_id AS protectionBackupId, r.organization_id AS organizationId,
         r.status, r.check_status AS checkStatus, r.check_snapshot AS checkSnapshot,
         r.confirmation IS NOT NULL AS accepted, r.confirmation, r.started_at AS startedAt,
         CASE WHEN r.status = 'RUNNING'
           THEN IS_FREE_LOCK(CONCAT('${RESTORE_EXECUTION_LOCK_PREFIX}', LOWER(SHA1(r.restore_id))))
           ELSE NULL END AS executionLockFree,
         r.finished_at AS finishedAt, r.result_summary AS resultSummary,
         EXISTS (SELECT 1 FROM local_write_hold h WHERE h.installation_id = r.target_installation_id
           AND h.organization_id = r.organization_id AND h.restore_id = r.restore_id
           AND h.hold_type = 'RESTORE' AND h.status = 'ACTIVE') AS holdRetained
       FROM backup_restore_run r
       WHERE r.target_installation_id = ? AND r.organization_id = ?
         AND (r.status <> 'PENDING' OR r.check_status IN ('PASSED', 'FAILED'))${restoreId === undefined ? '' : ' AND r.restore_id = ?'}
       ORDER BY COALESCE(r.finished_at, r.started_at, STR_TO_DATE(JSON_UNQUOTE(JSON_EXTRACT(r.check_snapshot, '$.checked_at')), '%Y-%m-%dT%H:%i:%s.%fZ')) DESC, r.restore_id DESC
       LIMIT ? OFFSET ?`,
      [
        installationId,
        organizationId,
        ...(restoreId === undefined ? [] : [restoreId]),
        limit,
        restoreId === undefined ? offset : 0,
      ],
    );
    // Pagination advances across SQL rows, not their (possibly empty) display projection.
    const hasMore = restoreId === undefined && rows.length > RESTORE_TASK_PAGE_SIZE;
    const projected = await Promise.all(
      rows.slice(0, restoreId === undefined ? RESTORE_TASK_PAGE_SIZE : 1).map(async (row) => {
        if (
          row.status === 'RUNNING' &&
          Number(row.holdRetained) === 1 &&
          Number(row.executionLockFree) === 1
        ) {
          row.resumeVerified = await this.verifyResume(row, installationId);
        }
        return toLocalRestoreTask(row);
      }),
    );
    return { items: projected.filter((task): task is LocalRestoreTask => task !== null), hasMore };
  }

  private async verifyResume(row: TaskRow, installationId: string): Promise<boolean> {
    if (
      !row.protectionBackupId ||
      objectValue(row.confirmation).executionProtectionBackupId !== row.protectionBackupId
    )
      return false;
    try {
      const key = parseProtectionKey(this.backupProtection?.keyHex ?? null);
      const assets = this.restoreRunRepository.manager.getRepository(BackupAssetEntity);
      const [source, protection] = await Promise.all([
        assets.findOneBy({ backupId: row.backupId }),
        assets.findOneBy({ backupId: row.protectionBackupId }),
      ]);
      verifyRestoreResumePoint(
        { ...row, confirmation: objectValue(row.confirmation) },
        protection,
        installationId,
        key,
      );
      if (!source || source.localStatus === 'CLEANED') return false;
      readRestorePackage(source, row.organizationId, installationId, key);
      return true;
    } catch {
      return false;
    }
  }
}
