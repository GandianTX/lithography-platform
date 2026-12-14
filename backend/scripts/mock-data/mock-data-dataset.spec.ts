// scripts/mock-data/mock-data-dataset.spec.ts
// 离线单测：数据集稳定键、确定性派生、合成原件字节事实与 CLI 参数解析。

import {
  MOCK_DATA_CREATED_AT,
  MOCK_DATA_DATASET_VERSION,
  MOCK_XC_DATASET,
  computeMockOriginalFileBytes,
  computeMockOriginalFileBytesForDataset,
  deriveMockDataUuid,
  deriveMockStorageReference,
  getMockCustomerAccount,
} from './mock-data-dataset';
import { parseMockDataCliArgs } from './mock-data-cli-options';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const STORAGE_REFERENCE_PATTERN = /^[0-9a-f]{32}\.txt$/;

describe('Mock 数据集稳定键（计划固定口径）', () => {
  it('组织/账号/型号/工单与计划一致，不另起命名', () => {
    expect(MOCK_XC_DATASET.organization.code).toBe('MOCK-XC');
    expect(MOCK_XC_DATASET.organization.name).toBe('星辰精密');
    expect(MOCK_XC_DATASET.organization.isServiceProvider).toBe(true);
    const loginNames = MOCK_XC_DATASET.accounts.map((account) => account.loginName);
    expect(loginNames).toEqual(['mock_xc_cust01', 'mock_xc_eng01']);
    expect(MOCK_XC_DATASET.accounts[0]?.realName).toBe('许晴');
    expect(MOCK_XC_DATASET.accounts[1]?.realName).toBe('林峻');
    expect(MOCK_XC_DATASET.equipmentModel.code).toBe('MOCK-LX-210');
    expect(MOCK_XC_DATASET.repairRequest.requestNo).toBe('MOCK-RR-XC-0001');
    expect(MOCK_XC_DATASET.datasetVersion).toBe(MOCK_DATA_DATASET_VERSION);
  });

  it('固定 created_at 与数据集版本不变（密码哈希盐同源）', () => {
    expect(MOCK_DATA_CREATED_AT.toISOString()).toBe('2026-06-01T00:00:00.000Z');
  });

  it('客户账号可从数据集解析（报修提交人）', () => {
    expect(getMockCustomerAccount(MOCK_XC_DATASET).loginName).toBe('mock_xc_cust01');
  });
});

describe('确定性派生', () => {
  it('UUID v5 派生确定且格式合法；不同键互不相同', () => {
    const first = deriveMockDataUuid('account', 'mock_xc_cust01');
    const second = deriveMockDataUuid('account', 'mock_xc_cust01');
    expect(first).toBe(second);
    expect(first).toMatch(UUID_PATTERN);
    expect(deriveMockDataUuid('stored-file', 'x')).not.toBe(deriveMockDataUuid('account', 'x'));
    expect(deriveMockDataUuid('account', 'a')).not.toBe(deriveMockDataUuid('account', 'b'));
  });

  it('存储引用符合 32hex+txt 白名单形态且确定', () => {
    const reference = deriveMockStorageReference('MOCK-RR-XC-0001-original');
    expect(reference).toMatch(STORAGE_REFERENCE_PATTERN);
    expect(reference).toBe(deriveMockStorageReference('MOCK-RR-XC-0001-original'));
  });
});

describe('合成报修原件字节事实', () => {
  it('字节数与 SHA-256 确定且为小型纯文本文件', () => {
    const bytes = computeMockOriginalFileBytesForDataset(MOCK_XC_DATASET);
    expect(bytes.byteSize).toBeGreaterThan(0);
    expect(bytes.byteSize).toBeLessThan(2048);
    expect(bytes.sha256).toMatch(SHA256_PATTERN);
    expect(computeMockOriginalFileBytesForDataset(MOCK_XC_DATASET)).toEqual(bytes);
    expect(MOCK_XC_DATASET.originalFile.mimeType).toBe('text/plain');
    expect(MOCK_XC_DATASET.originalFile.content).toContain('MOCK-RR-XC-0001');
    expect(MOCK_XC_DATASET.originalFile.content).toContain('MOCK-LX-210');
  });

  it('原件登记字段与工单绑定口径齐全', () => {
    expect(MOCK_XC_DATASET.originalFile.fileId).toMatch(UUID_PATTERN);
    expect(MOCK_XC_DATASET.originalFile.uploadContextId).toMatch(UUID_PATTERN);
    expect(MOCK_XC_DATASET.originalFile.originalFilename).toMatch(/\.txt$/);
    expect(MOCK_XC_DATASET.repairRequest.intakeRecordUuid).toMatch(UUID_PATTERN);
    expect(MOCK_XC_DATASET.repairRequest.repairRecordUuid).toMatch(UUID_PATTERN);
  });

  it('computeMockOriginalFileBytes 与数据集计算一致', () => {
    const direct = computeMockOriginalFileBytes(MOCK_XC_DATASET.originalFile.content);
    expect(direct).toEqual(computeMockOriginalFileBytesForDataset(MOCK_XC_DATASET));
  });
});

describe('CLI 参数解析', () => {
  const baseWriteArgs = [
    '--mode',
    'write',
    '--confirm',
    'APPLY-MOCK-DATA',
    '--config-env',
    '/srv/mock-data/mock-round.env',
    '--expect-database',
    'lithography_mock_dev',
    '--expect-server-uuid',
    '00000000-1111-2222-3333-444444444444',
    '--storage-root',
    '/srv/mock-data/lithography_mock_dev',
  ];

  it('写入模式完整参数解析成功', () => {
    const parsed = parseMockDataCliArgs(baseWriteArgs);
    expect(parsed.mode).toBe('write');
    expect(parsed.confirm).toBe('APPLY-MOCK-DATA');
    expect(parsed.configEnv).toBe('/srv/mock-data/mock-round.env');
    expect(parsed.expectDatabase).toBe('lithography_mock_dev');
    expect(parsed.expectServerUuid).toBe('00000000-1111-2222-3333-444444444444');
    expect(parsed.storageRoot).toBe('/srv/mock-data/lithography_mock_dev');
  });

  it('默认预检模式；预检不接受确认值', () => {
    const precheckArgs = [
      '--config-env',
      '/srv/mock-data/mock-round.env',
      '--expect-database',
      'lithography_mock_dev',
      '--expect-server-uuid',
      '00000000-1111-2222-3333-444444444444',
      '--storage-root',
      '/srv/mock-data/lithography_mock_dev',
    ];
    expect(parseMockDataCliArgs(precheckArgs).mode).toBe('precheck');
    expect(() => parseMockDataCliArgs([...precheckArgs, '--confirm', 'APPLY-MOCK-DATA'])).toThrow(
      /悬空确认/,
    );
  });

  it('缺显式私有配置文件拒绝（不回退开发/E2E 配置）', () => {
    expect(() =>
      parseMockDataCliArgs([
        '--mode',
        'write',
        '--confirm',
        'APPLY-MOCK-DATA',
        '--expect-database',
        'd',
        '--expect-server-uuid',
        'u',
        '--storage-root',
        '/x',
      ]),
    ).toThrow(/--config-env/);
  });

  it('写入模式缺确认、缺目标库、缺实例 UUID、缺存储根均拒绝', () => {
    expect(() =>
      parseMockDataCliArgs([
        '--mode',
        'write',
        '--config-env',
        '/srv/mock-data/mock-round.env',
        '--expect-database',
        'd',
        '--expect-server-uuid',
        'u',
        '--storage-root',
        '/x',
      ]),
    ).toThrow(/--confirm/);
    expect(() =>
      parseMockDataCliArgs([
        '--mode',
        'write',
        '--confirm',
        'APPLY-MOCK-DATA',
        '--config-env',
        '/srv/mock-data/mock-round.env',
        '--expect-server-uuid',
        'u',
        '--storage-root',
        '/x',
      ]),
    ).toThrow(/expect-database/);
    expect(() =>
      parseMockDataCliArgs([
        '--mode',
        'write',
        '--confirm',
        'APPLY-MOCK-DATA',
        '--config-env',
        '/srv/mock-data/mock-round.env',
        '--expect-database',
        'd',
        '--storage-root',
        '/x',
      ]),
    ).toThrow(/expect-server-uuid/);
    expect(() =>
      parseMockDataCliArgs([
        '--mode',
        'write',
        '--confirm',
        'APPLY-MOCK-DATA',
        '--config-env',
        '/srv/mock-data/mock-round.env',
        '--expect-database',
        'd',
        '--expect-server-uuid',
        'u',
      ]),
    ).toThrow(/storage-root/);
  });

  it('未知参数拒绝', () => {
    expect(() => parseMockDataCliArgs(['--nonsense', 'x'])).toThrow(/未知参数/);
  });

  it('未知 --mode 拒绝', () => {
    expect(() => parseMockDataCliArgs(['--mode', 'dry-run'])).toThrow(/precheck\|write/);
  });
});
