import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';

import { LOCAL_BACKUP_FAILURE_REASON as reason } from '@core/local-runtime/policy/local-backup-failure-reason';
import type { RestoreCheckFindingCode } from '@core/local-runtime/policy/restore-precheck.policy';
import {
  BACKUP_PAYLOAD_PATH,
  backupManifestChecksum,
  type BackupManifest,
  decryptBackupPayload,
  parseBackupManifest,
} from '@core/local-runtime/policy/protected-backup.policy';
import type {
  LocalRestoreRecordTable,
  LocalRestoreRecordTablePayload,
} from '@usecases/common/ports/local-restore-record-writer.contract';

import { assertPackageOriginalManifest, RestoreScopeRejected } from './local-restore-scope.plan';

export class RestorePackageReadError extends Error {
  constructor(
    readonly code: RestoreCheckFindingCode,
    readonly reason: string,
  ) {
    super(reason);
  }
}

/** Authenticate before any restore writer runs. */
export function readRestorePackage(
  source: { localReference: string | null; manifestChecksum?: string | null },
  organizationId: number,
  installationId: string,
  key: Buffer | null,
): {
  manifest: BackupManifest;
  tables: LocalRestoreRecordTablePayload[];
  expectedRows: Record<string, number>;
} {
  let root: string;
  let manifestRaw: string;
  try {
    if (!source.localReference) throw new Error('Missing package reference');
    root = realpathSync(source.localReference);
    const path = join(root, 'manifest.json');
    if (realpathSync(path) !== path) throw new Error('Unexpected manifest path');
    manifestRaw = readFileSync(path, 'utf8');
  } catch {
    throw new RestorePackageReadError('PACKAGE_UNREADABLE', reason.PACKAGE_MANIFEST_MISSING);
  }
  if (
    typeof source.manifestChecksum === 'string' &&
    backupManifestChecksum(manifestRaw) !== source.manifestChecksum.toLowerCase()
  ) {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
  }
  let manifest: BackupManifest;
  try {
    manifest = parseBackupManifest(JSON.parse(manifestRaw));
  } catch {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
  }
  if (manifest.organization_id !== organizationId || manifest.installation_id !== installationId) {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
  }
  const encrypted = verifySourceFiles(root, manifest);
  if (key === null) {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_AUTHENTICATION_FAILED);
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(
      decryptBackupPayload(
        key,
        encrypted,
        manifest.encryption.iv,
        manifest.encryption.auth_tag,
      ).toString('utf8'),
    ) as Record<string, unknown>;
  } catch {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_AUTHENTICATION_FAILED);
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
  }
  const expectedRows = Object.fromEntries(
    manifest.scope.map((entry) => [entry.table, entry.rowCount]),
  );
  const tables = Object.entries(payload).map(([table, rows]) => {
    if (
      !Object.hasOwn(expectedRows, table) ||
      !Array.isArray(rows) ||
      rows.length !== expectedRows[table]
    ) {
      throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
    }
    return { table: table as LocalRestoreRecordTable, rows: rows as Record<string, unknown>[] };
  });
  if (
    manifest.scope.some(
      (entry) =>
        entry.table !== 'local_backup_run' &&
        entry.rowCount > 0 &&
        !Object.hasOwn(payload, entry.table),
    )
  ) {
    throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
  }
  try {
    assertPackageOriginalManifest(
      new Map(tables.map(({ table, rows }) => [table, rows])),
      organizationId,
      manifest.originals,
    );
  } catch (error) {
    if (error instanceof RestoreScopeRejected) {
      throw new RestorePackageReadError('MANIFEST_INVALID', error.message);
    }
    throw error;
  }
  return { manifest, tables, expectedRows };
}

function verifySourceFiles(root: string, manifest: BackupManifest): Buffer {
  const originalDigests = new Map<string, Set<string>>();
  for (const original of manifest.originals) {
    const path = 'files/' + original.storage_reference;
    const digests = originalDigests.get(path) ?? new Set<string>();
    if (original.sha256 !== null) digests.add(original.sha256.toLowerCase());
    originalDigests.set(path, digests);
  }
  const expectedFiles = new Set([BACKUP_PAYLOAD_PATH, ...originalDigests.keys()]);
  let encrypted: Buffer | undefined;
  for (const fact of manifest.files) {
    if (!expectedFiles.delete(fact.relative_path)) {
      throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
    }
    const expectedPath = join(root, fact.relative_path);
    let location: string;
    try {
      location = realpathSync(expectedPath);
    } catch {
      throw new RestorePackageReadError('FILE_MISSING', reason.PACKAGE_FILE_MISSING);
    }
    if (!location.startsWith(root + sep) || location !== expectedPath) {
      throw new RestorePackageReadError('MANIFEST_INVALID', reason.PACKAGE_MANIFEST_UNPARSABLE);
    }
    const bytes = readFileSync(location);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (
      bytes.length !== fact.byte_size ||
      digest !== fact.sha256.toLowerCase() ||
      [...(originalDigests.get(fact.relative_path) ?? [])].some((sha256) => sha256 !== digest)
    ) {
      throw new RestorePackageReadError(
        'FILE_CHECKSUM_MISMATCH',
        reason.PACKAGE_FILE_CHECKSUM_MISMATCH,
      );
    }
    // Keep only the encrypted payload; originals are re-read and re-verified before publishing.
    if (fact.relative_path === BACKUP_PAYLOAD_PATH) {
      encrypted = bytes;
    }
  }
  if (encrypted === undefined || expectedFiles.size > 0) {
    const hasMissingOriginal = [...expectedFiles].some((path) => path !== BACKUP_PAYLOAD_PATH);
    if (hasMissingOriginal)
      throw new RestorePackageReadError(
        'ORIGINAL_BYTES_MISSING',
        reason.RESTORE_ORIGINAL_BYTES_MISSING,
      );
    throw new RestorePackageReadError('FILE_MISSING', reason.PACKAGE_FILE_MISSING);
  }
  return encrypted;
}
