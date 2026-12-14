import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import {
  exportMockUsbPackage,
  importMockUsbPackage,
  runMockBackupPrecheck,
} from './mock-protection-api';

const manifest = Buffer.from('{"synthetic":true}');
const manifestChecksum = createHash('sha256').update(manifest).digest('hex');
const target = {
  origin: 'http://127.0.0.1:43094',
  database: 'lithography_s3_protection_test',
  serverUuid: '30cedc51-efec-11f1-b765-123456789abc',
  organizationId: 3,
  installationId: 'test-install',
};
function fixture(responses: object[]) {
  return {
    target: jest.fn().mockResolvedValue(target),
    reserve: jest.fn().mockResolvedValue(undefined),
    token: jest.fn().mockResolvedValue('synthetic'),
    fetch: jest
      .fn()
      .mockImplementation(() => Promise.resolve(Response.json({ data: responses.shift() }))),
  };
}
const record = {
  backupId: 'manual',
  organizationId: 3,
  runId: 1,
  manifestChecksum,
  installationId: 'test-install',
  localPackageRetained: true,
};
const precheck = {
  outcome: 'PASSED',
  targetBackupId: 'manual',
  targetOrganizationId: 3,
  targetInstallationId: 'test-install',
  manifestChecksum,
  packageReadable: true,
  fileCount: 2,
  originalCount: 1,
  verifiedFileCount: 2,
  protectionBackupId: 'protection',
  protectionCreated: true,
};
const facts = { manifest, payloadBytes: 30, originalCount: 1 };
const pack = {
  packageId: 'package-id',
  packagePath: '/tmp/mock-usb',
  manifestChecksum,
  recordUuid: 'report-fixture',
  versionNo: 1,
  sourceServerUuid: '40cedc51-efec-11f1-b765-123456789abc',
};
const checked = {
  import: {
    packageId: pack.packageId,
    organizationId: 3,
    manifestChecksum,
    checkStatus: 'PASSED',
    status: 'PENDING',
  },
  items: [{ recordUuid: pack.recordUuid, versionNo: 1, checkResult: 'PASSED', result: null }],
};
const imported = {
  import: { ...checked.import, status: 'SUCCEEDED' },
  items: [{ ...checked.items[0], result: 'SUCCEEDED' }],
};

describe('protection formal workflow', () => {
  function backupResponses() {
    return [
      { startManualLocalBackup: { ...record, status: 'SUCCEEDED', byteSize: 100 } },
      { localBackupRecord: { record, originalCount: 1 } },
      { precheckLocalRestore: precheck },
    ];
  }
  it('uses an administrator and verifies the package before the precheck mutation', async () => {
    const deps = fixture(backupResponses());
    const read = jest.fn().mockResolvedValue(facts);
    await expect(runMockBackupPrecheck(deps, read)).resolves.toEqual({
      backupId: 'manual',
      manifestChecksum,
      verifiedFileCount: 2,
    });
    expect(deps.token).toHaveBeenCalledWith('administrator');
    expect(deps.reserve.mock.calls.map((c) => c[0])).toEqual(['manual-backup', 'restore-precheck']);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(deps.reserve.mock.invocationCallOrder[1]);
  });
  it('does not precheck bad bytes or act on a non-loopback target', async () => {
    const deps = fixture(backupResponses());
    await expect(
      runMockBackupPrecheck(deps, () =>
        Promise.resolve({ ...facts, manifest: Buffer.from('bad') }),
      ),
    ).rejects.toThrow('漂移');
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    deps.target.mockResolvedValue({ ...target, origin: 'https://example.test' });
    await expect(runMockBackupPrecheck(deps, () => Promise.resolve(facts))).rejects.toThrow(
      '未核验',
    );
    expect(deps.token).toHaveBeenCalledTimes(1);
  });
  it('uses official export and rejects unproved artefacts', async () => {
    const root = realpathSync(mkdtempSync(tmpdir() + '/mock-usb-api-'));
    try {
      const exported = {
        exportRecordPackage: {
          packageId: pack.packageId,
          packagePath: root + '/usb',
          organizationId: 3,
          manifestChecksum,
          itemExported: 1,
          itemFailed: 0,
          items: [{ recordId: 10, recordUuid: pack.recordUuid, versionNo: 1, outcome: 'EXPORTED' }],
        },
      };
      const plan = { privateRoot: root, name: 'usb', reportId: 10 };
      await expect(
        exportMockUsbPackage(fixture([exported]), plan, () => Promise.resolve(facts)),
      ).resolves.toMatchObject({ recordUuid: pack.recordUuid });
      await expect(
        exportMockUsbPackage(fixture([exported]), plan, () =>
          Promise.resolve({ ...facts, originalCount: 0 }),
        ),
      ).rejects.toThrow('原件');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('checks once, imports the checked digest, and proves the business readback', async () => {
    const deps = fixture([
      { checkRecordPackage: checked },
      { importRecordPackage: imported },
      { recordPackageResult: imported },
    ]);
    const proof = jest.fn().mockResolvedValue(true);
    await expect(
      importMockUsbPackage(deps, pack, () => Promise.resolve(manifest), proof),
    ).resolves.toMatchObject({ recordUuid: pack.recordUuid });
    const body = deps.fetch.mock.calls[1][1].body as string;
    expect(JSON.parse(body)).toMatchObject({
      variables: { packageId: pack.packageId, manifestChecksum },
    });
    expect(proof).toHaveBeenCalledWith({ recordUuid: pack.recordUuid, versionNo: 1 });
    expect(deps.reserve.mock.calls.map((c) => c[0])).toEqual(['usb-check', 'usb-import']);
  });
  it('rejects same instance or a manifest drifting after check before import', async () => {
    const deps = fixture([{ checkRecordPackage: checked }]);
    const proof = jest.fn();
    const bytes = jest
      .fn()
      .mockResolvedValueOnce(manifest)
      .mockResolvedValueOnce(Buffer.from('bad'));
    await expect(
      importMockUsbPackage(deps, { ...pack, sourceServerUuid: target.serverUuid }, bytes, proof),
    ).rejects.toThrow('单独');
    expect(deps.fetch).not.toHaveBeenCalled();
    await expect(importMockUsbPackage(deps, pack, bytes, proof)).rejects.toThrow('漂移');
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(proof).not.toHaveBeenCalled();
  });
});
