import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const SHA256 = /^[a-f0-9]{64}$/;
const TOKEN = /^[a-zA-Z0-9_-]{1,100}$/;

export interface PackageItem {
  recordUuid: string;
  versionNo: number;
  checkResult: string | null;
  result: string | null;
}

export interface PackageBatch {
  packageId: string;
  organizationId: number;
  manifestChecksum: string;
  checkStatus: string;
  status: string;
}

export interface PackageResult {
  import: PackageBatch;
  items: readonly PackageItem[];
}

export function assertMockExportDestination(root: string, name: string): string {
  if (!root.startsWith('/') || realpathSync(root) !== root || !TOKEN.test(name)) {
    throw new Error('记录包目录越界');
  }
  const info = lstatSync(root);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
    throw new Error('记录包根目录不是私有目录');
  }
  const destination = join(root, name);
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    throw new Error('拒绝覆盖既有包');
  }
  return destination;
}

export function verifyMockPackageManifest(bytes: Buffer, expected: string): void {
  if (
    bytes.length === 0 ||
    !SHA256.test(expected) ||
    createHash('sha256').update(bytes).digest('hex') !== expected
  ) {
    throw new Error('记录包清单漂移');
  }
}

export function buildMockImportConfirmation(
  packagePath: string,
  exported: { packageId: string; manifestChecksum: string },
  checked: PackageResult,
  targetOrganizationId: number,
  manifest: Buffer,
) {
  verifyMockPackageManifest(manifest, exported.manifestChecksum);
  const batch = checked.import;
  if (
    !TOKEN.test(exported.packageId) ||
    !Number.isSafeInteger(targetOrganizationId) ||
    targetOrganizationId <= 0 ||
    batch.organizationId !== targetOrganizationId ||
    batch.packageId !== exported.packageId ||
    batch.manifestChecksum !== exported.manifestChecksum ||
    batch.checkStatus !== 'PASSED' ||
    batch.status !== 'PENDING'
  ) {
    throw new Error('记录包检查或归属不符');
  }
  const identities = new Set(
    checked.items.map((item) => JSON.stringify([item.recordUuid, item.versionNo])),
  );
  if (
    checked.items.length === 0 ||
    identities.size !== checked.items.length ||
    checked.items.some(
      (item) =>
        !item.recordUuid ||
        !Number.isSafeInteger(item.versionNo) ||
        item.versionNo <= 0 ||
        item.checkResult !== 'PASSED' ||
        item.result !== null,
    )
  ) {
    throw new Error('记录包逐条资格不符');
  }
  return { packageId: batch.packageId, packagePath, manifestChecksum: batch.manifestChecksum };
}

export function verifyMockBackupPrecheck(
  backup: { backupId: string; organizationId: number; manifestChecksum: string },
  installationId: string,
  precheck: {
    targetBackupId: string;
    targetOrganizationId: number;
    targetInstallationId: string;
    manifestChecksum: string;
    outcome: string;
    packageReadable: boolean;
    fileCount: number;
    originalCount: number;
    verifiedFileCount: number;
    protectionBackupId: string | null;
    protectionCreated: boolean;
  },
): void {
  if (
    backup.backupId !== precheck.targetBackupId ||
    backup.organizationId !== precheck.targetOrganizationId ||
    !installationId ||
    installationId !== precheck.targetInstallationId ||
    !SHA256.test(backup.manifestChecksum) ||
    backup.manifestChecksum !== precheck.manifestChecksum
  ) {
    throw new Error('备份预检目标不符');
  }
  if (
    precheck.outcome !== 'PASSED' ||
    !precheck.packageReadable ||
    !precheck.protectionCreated ||
    !precheck.protectionBackupId ||
    precheck.protectionBackupId === backup.backupId
  ) {
    throw new Error('备份预检或保护副本未完整核验');
  }
  verifyMockBackupCounts(precheck);
}

function verifyMockBackupCounts(precheck: {
  fileCount: number;
  originalCount: number;
  verifiedFileCount: number;
}): void {
  if (
    !Number.isSafeInteger(precheck.fileCount) ||
    precheck.fileCount < 1 ||
    !Number.isSafeInteger(precheck.originalCount) ||
    precheck.originalCount < 1 ||
    precheck.originalCount > precheck.fileCount ||
    precheck.verifiedFileCount !== precheck.fileCount
  ) {
    throw new Error('备份文件或保护副本未完整核验');
  }
}
