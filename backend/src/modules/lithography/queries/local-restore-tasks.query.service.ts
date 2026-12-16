import {
  LOCAL_BACKUP_FAILURE_REASON,
  LOCAL_RESTORE_EXECUTION_REASON_CODES,
} from '@core/local-runtime/policy/local-backup-failure-reason';
import { restoreCheckFindingCodeValues } from '@core/local-runtime/policy/restore-precheck.policy';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { BackupRestoreRunEntity } from '../entities/backup-restore-run.entity';

type RestoreTaskState =
  | 'PRECHECKED'
  | 'PRECHECK_FAILED'
  | 'ACCEPTED'
  | 'EXECUTION_HELD'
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

/** UI state describes persisted facts, never whether a worker process is still alive. */
export function toLocalRestoreTask(row: TaskRow): LocalRestoreTask | null {
  const holdRetained = Number(row.holdRetained) === 1;
  let state: RestoreTaskState;
  switch (row.status) {
    case 'PENDING':
      if (row.checkStatus !== 'PASSED' && row.checkStatus !== 'FAILED') return null;
      state = row.checkStatus === 'PASSED' ? 'PRECHECKED' : 'PRECHECK_FAILED';
      break;
    case 'RUNNING':
      if (Number(row.accepted) !== 1 || row.checkStatus !== 'PASSED' || !row.protectionBackupId)
        return null;
      state = holdRetained ? 'EXECUTION_HELD' : 'ACCEPTED';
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
  const summary = objectValue(row.resultSummary);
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
    finishedAt: dateText(row.finishedAt),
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
  ) {}

  async list(
    installationId: string,
    organizationId: number,
    restoreId?: string,
  ): Promise<LocalRestoreTask[]> {
    const rows = await this.restoreRunRepository.query<TaskRow[]>(
      `SELECT r.restore_id AS restoreId, r.backup_id AS backupId,
         r.protection_backup_id AS protectionBackupId, r.organization_id AS organizationId,
         r.status, r.check_status AS checkStatus, r.check_snapshot AS checkSnapshot,
         r.confirmation IS NOT NULL AS accepted, r.started_at AS startedAt,
         r.finished_at AS finishedAt, r.result_summary AS resultSummary,
         EXISTS (SELECT 1 FROM local_write_hold h WHERE h.installation_id = r.target_installation_id
           AND h.organization_id = r.organization_id AND h.restore_id = r.restore_id
           AND h.hold_type = 'RESTORE' AND h.status = 'ACTIVE') AS holdRetained
       FROM backup_restore_run r
       WHERE r.target_installation_id = ? AND r.organization_id = ?${restoreId === undefined ? '' : ' AND r.restore_id = ?'}
       ORDER BY COALESCE(r.finished_at, r.started_at, STR_TO_DATE(JSON_UNQUOTE(JSON_EXTRACT(r.check_snapshot, '$.checked_at')), '%Y-%m-%dT%H:%i:%s.%fZ')) DESC, r.restore_id DESC
       LIMIT 50`,
      [installationId, organizationId, ...(restoreId === undefined ? [] : [restoreId])],
    );
    return rows.map(toLocalRestoreTask).filter((task): task is LocalRestoreTask => task !== null);
  }
}
