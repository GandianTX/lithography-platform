// src/modules/lithography/backup-restore-precheck.service.spec.ts

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';

import { BackupRestorePrecheckService } from './backup-restore-precheck.service';
import {
  backupManifestChecksum,
  BACKUP_SCOPE_TABLES,
  encryptBackupPayload,
  parseProtectionKey,
} from '@core/local-runtime/policy/protected-backup.policy';
import { asPinoLogger, createTestPinoLogger } from '../../../test/utils/test-pino-logger';

/**
 * 恢复预检执行层单测（任务 09 S4，R085-01／02）。
 *
 * 覆盖：同机同公司通过、异设备拒绝、异公司拒绝、损坏包拒绝、
 * 本地包已清理拒绝、保护副本生成与绑定、预检不写业务表。
 */
describe('backup restore precheck service', () => {
  const keyHex = '01'.repeat(32);
  const now = new Date('2026-11-21T00:00:00.000Z');
  let packageRoot: string;

  beforeEach(() => {
    packageRoot = mkdtempSync(nodePath.join(tmpdir(), 'task09-precheck-'));
  });

  afterEach(() => {
    rmSync(packageRoot, { recursive: true, force: true });
  });

  function writePackage(options: { corrupt?: boolean } = {}): { path: string } {
    const dir = nodePath.join(packageRoot, 'pkg');
    mkdirSync(dir, { recursive: true });
    const {
      data: payload,
      iv,
      authTag,
    } = encryptBackupPayload(parseProtectionKey(keyHex), Buffer.from('{}'));
    writeFileSync(nodePath.join(dir, 'payload.enc'), payload);
    const digest = options.corrupt
      ? 'b'.repeat(64)
      : createHash('sha256').update(payload).digest('hex');

    const manifest = {
      schema_version: 1,
      backup_id: '11111111-2222-4333-8444-555555555555',
      organization_id: 4,
      installation_id: 'inst-1',
      run_id: 10,
      generated_at: '2026-11-21T00:00:00.000Z',
      encryption: {
        algorithm: 'AES-256-GCM',
        key_id: 'key-1',
        iv,
        auth_tag: authTag,
      },
      scope: BACKUP_SCOPE_TABLES.map((table) => ({
        table,
        rowCount: 0,
        lastUpdatedAt: '2026-11-21T00:00:00.000Z',
      })),
      files: [
        {
          relative_path: 'payload.enc',
          sha256: digest,
          byte_size: payload.byteLength,
        },
      ],
      originals: [],
    };
    writeFileSync(nodePath.join(dir, 'manifest.json'), JSON.stringify(manifest));

    return { path: dir };
  }

  function buildService(configuredKey = keyHex) {
    const inserted: Record<string, unknown>[] = [];
    const restoreRunRepository = {
      insert: jest.fn().mockImplementation((row: Record<string, unknown>) => {
        inserted.push(row);
        return Promise.resolve({ identifiers: [] });
      }),
    };
    const service = new BackupRestorePrecheckService(
      restoreRunRepository as never,
      asPinoLogger(createTestPinoLogger()),
      { keyHex: configuredKey, keyId: 'key-1' },
    );

    return { service, inserted };
  }

  const asset = (overrides: Record<string, unknown> = {}) => ({
    backupId: '11111111-2222-4333-8444-555555555555',
    organizationId: 4,
    installationId: 'inst-1',
    localReference: null,
    localStatus: 'PENDING',
    manifestChecksum: null,
    ...overrides,
  });

  const protection = () =>
    Promise.resolve({
      backupId: 'protection-1',
      packagePath: '/tmp/protection',
    });

  it('同机同公司且包完整时通过，并写入预检事实', async () => {
    const pkg = writePackage();
    const { service, inserted } = buildService();

    const result = await service.execute({
      asset: asset({ localReference: pkg.path }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: 4,
      startedByAccountId: 7,
      createProtectionCopy: protection,
      now,
    });

    expect(result.outcome).toBe('PASSED');
    expect(result.snapshot.protection.backupId).toBe('protection-1');
    expect(result.snapshot.package.verifiedFileCount).toBe(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      backupId: '11111111-2222-4333-8444-555555555555',
      // 库级 CHECK `chk_backup_restore_run_execution_guard`：
      // `status='PENDING'` ⇒ `protection_backup_id IS NULL AND confirmation IS NULL`。
      // 保护副本标识随**快照**落库（受理阶段再写回本列）——
      // 此前 PENDING 行带保护副本 ⇒ 真实数据库上预检必然违反 CHECK。
      protectionBackupId: null,
      checkStatus: 'PASSED',
      status: 'PENDING',
      startedAt: null,
      finishedAt: null,
    });
    // 保护副本标识确实随快照落库（受理阶段据此还原）
    expect(JSON.parse(String(inserted[0]?.checkSnapshot))).toMatchObject({
      protection: { backupId: 'protection-1' },
    });
  });

  // review M8：预检事实写失败 → 回收保护副本，不留孤儿包与孤儿资产
  it('预检事实写入失败时回收保护副本并抛出原始异常', async () => {
    const pkg = writePackage();
    const discarded: string[] = [];
    const { service } = buildService();
    const failing = service['restoreRunRepository'];
    jest.spyOn(failing, 'insert').mockRejectedValue(new Error('写库失败：磁盘配额超限'));

    await expect(
      service.execute({
        asset: asset({ localReference: pkg.path }),
        currentInstallationId: 'inst-1',
        allowedOrganizationId: 4,
        startedByAccountId: 7,
        createProtectionCopy: protection,
        discardProtectionCopy: () => {
          discarded.push('discarded');
          return Promise.resolve();
        },
        now,
      }),
    ).rejects.toThrow('写库失败');
    expect(discarded).toEqual(['discarded']);
  });

  it('异设备恢复被拒绝', async () => {
    const pkg = writePackage();
    const { service } = buildService();

    const result = await service.execute({
      asset: asset({ localReference: pkg.path, installationId: 'inst-other' }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: null,
      startedByAccountId: 7,
      createProtectionCopy: protection,
      now,
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.snapshot.findings.map((finding) => finding.code)).toContain(
      'TARGET_INSTALLATION_MISMATCH',
    );
  });

  it('异公司恢复被拒绝', async () => {
    const pkg = writePackage();
    const { service } = buildService();

    const result = await service.execute({
      asset: asset({ localReference: pkg.path, organizationId: 9 }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: 4,
      startedByAccountId: 7,
      createProtectionCopy: protection,
      now,
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.snapshot.findings.map((finding) => finding.code)).toContain(
      'TARGET_ORGANIZATION_MISMATCH',
    );
  });

  it('损坏包（校验值不符）被拒绝', async () => {
    const pkg = writePackage({ corrupt: true });
    const { service } = buildService();

    const result = await service.execute({
      asset: asset({ localReference: pkg.path }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: 4,
      startedByAccountId: 7,
      createProtectionCopy: protection,
      now,
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.snapshot.findings.map((finding) => finding.code)).toContain(
      'FILE_CHECKSUM_MISMATCH',
    );
  });

  it('清单缺失时如实标记不可读', async () => {
    const dir = nodePath.join(packageRoot, 'empty');
    mkdirSync(dir, { recursive: true });
    const { service } = buildService();

    const result = await service.execute({
      asset: asset({ localReference: dir }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: 4,
      startedByAccountId: 7,
      createProtectionCopy: protection,
      now,
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.snapshot.package.readable).toBe(false);
    expect(result.snapshot.findings.map((finding) => finding.code)).toContain('PACKAGE_UNREADABLE');
  });

  it('本地包已清理时拒绝恢复', async () => {
    const { service } = buildService();

    const result = await service.execute({
      asset: asset({ localStatus: 'CLEANED', localReference: null }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: 4,
      startedByAccountId: 7,
      createProtectionCopy: protection,
      now,
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.snapshot.findings.map((finding) => finding.code)).toContain(
      'LOCAL_PACKAGE_MISSING',
    );
  });

  it.each(['wrong key', 'changed manifest'] as const)(
    '拒绝 %s 且不创建保护副本',
    async (problem) => {
      const pkg = writePackage();
      const validSha = backupManifestChecksum('registered manifest');
      const { service } = buildService(problem === 'wrong key' ? '02'.repeat(32) : keyHex);
      const createProtectionCopy = jest.fn(protection);
      const result = await service.execute({
        asset: asset({
          localReference: pkg.path,
          manifestChecksum: problem === 'changed manifest' ? validSha : null,
        }),
        currentInstallationId: 'inst-1',
        allowedOrganizationId: 4,
        startedByAccountId: 7,
        createProtectionCopy,
        now,
      });
      expect(result.outcome).toBe('FAILED');
      expect(result.snapshot.findings).toEqual([
        {
          code: 'MANIFEST_INVALID',
          message:
            problem === 'wrong key'
              ? 'LOCAL_RESTORE_PACKAGE_AUTHENTICATION_FAILED'
              : 'LOCAL_PACKAGE_MANIFEST_UNPARSABLE',
        },
      ]);
      expect(createProtectionCopy).not.toHaveBeenCalled();
    },
  );

  it('保护副本生成失败时如实记录发现项并判失败', async () => {
    const pkg = writePackage();
    const { service } = buildService();

    const result = await service.execute({
      asset: asset({ localReference: pkg.path }),
      currentInstallationId: 'inst-1',
      allowedOrganizationId: 4,
      startedByAccountId: 7,
      createProtectionCopy: () => Promise.reject(new Error('磁盘空间不足')),
      now,
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.snapshot.protection.created).toBe(false);
    expect(result.snapshot.findings.map((finding) => finding.code)).toContain(
      'PROTECTION_COPY_FAILED',
    );
  });
});
