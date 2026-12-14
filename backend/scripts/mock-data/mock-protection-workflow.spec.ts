import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildMockImportConfirmation,
  assertMockExportDestination,
  verifyMockBackupPrecheck,
} from './mock-protection-workflow';

const manifest = Buffer.from('{"synthetic":true}');
const manifestChecksum = createHash('sha256').update(manifest).digest('hex');
const exported = { packageId: 'test-package', manifestChecksum };
const batch = { ...exported, organizationId: 10, checkStatus: 'PASSED', status: 'PENDING' };
const item = { recordUuid: 'synthetic-key', versionNo: 1, checkResult: 'PASSED', result: null };

describe('Mock protection gates', () => {
  it('refuses existing directories and traversals', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mock-protection-')));
    try {
      expect(assertMockExportDestination(root, 'usb-v1')).toBe(join(root, 'usb-v1'));
      mkdirSync(join(root, 'usb-v1'));
      expect(() => assertMockExportDestination(root, 'usb-v1')).toThrow('覆盖');
      expect(() => assertMockExportDestination(root, '../usb-v1')).toThrow('越界');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses only the original package ID and exact checked manifest', () => {
    const checked = { import: batch, items: [item] };
    const run = (data = checked, org = 10, bytes = manifest) =>
      buildMockImportConfirmation('/tmp/fixture', exported, data, org, bytes);
    expect(run()).toEqual({ ...exported, packagePath: '/tmp/fixture' });
    expect(() => run(checked, 11)).toThrow('归属');
    expect(() => run(checked, 10, Buffer.from('{}'))).toThrow('漂移');
    expect(() => run({ ...checked, items: [item, item] })).toThrow('资格');
    expect(() => run({ ...checked, import: { ...batch, status: 'SUCCEEDED' } })).toThrow('检查');
    expect(() => run({ ...checked, items: [{ ...item, checkResult: 'REJECTED' }] })).toThrow(
      '资格',
    );
  });

  it('requires independently registered target and a distinct verified protection backup', () => {
    const backup = { backupId: 'mock-backup', organizationId: 10, manifestChecksum };
    const precheck = {
      targetBackupId: backup.backupId,
      targetOrganizationId: 10,
      targetInstallationId: 'local-test',
      manifestChecksum,
      outcome: 'PASSED',
      packageReadable: true,
      fileCount: 2,
      originalCount: 1,
      verifiedFileCount: 2,
      protectionBackupId: 'protection-copy',
      protectionCreated: true,
    };
    expect(() => verifyMockBackupPrecheck(backup, 'local-test', precheck)).not.toThrow();
    expect(() => verifyMockBackupPrecheck(backup, 'other-installation', precheck)).toThrow('目标');
    expect(() =>
      verifyMockBackupPrecheck(backup, 'local-test', { ...precheck, verifiedFileCount: 1 }),
    ).toThrow('完整');
    expect(() =>
      verifyMockBackupPrecheck(backup, 'local-test', {
        ...precheck,
        protectionBackupId: backup.backupId,
      }),
    ).toThrow('完整');
  });
});
