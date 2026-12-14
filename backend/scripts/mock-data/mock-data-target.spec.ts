// scripts/mock-data/mock-data-target.spec.ts
// 离线单测（SQL 替身）：目标守卫——缺确认、错库、同名错实例、迁移版本不符，
// 全部零写入；预检路径不产生任何变更语句。

import {
  assertMockDataTarget,
  computeMigrationFingerprint,
  type MockDataExecutor,
  type MockMigrationEntry,
} from './mock-data-target';
import { StubMockExecutor, hasNoMutatingSql, type StubRowSource } from './mock-data-stub-executor';

const DATABASE = 'lithography_mock_xc_dev';
const SERVER_UUID = '11111111-2222-3333-4444-555555555555';
const EXPECTED_MIGRATIONS: readonly MockMigrationEntry[] = [
  { name: 'First1775200000000', timestamp: 1775200000000 },
  { name: 'Second1775300000000', timestamp: 1775300000000 },
];

interface TargetStubOptions {
  readonly currentDatabase: string;
  readonly serverVersion?: string;
  readonly serverUuid: string | null;
  readonly migrationsTableExists: boolean;
  readonly migrationRows: readonly Record<string, unknown>[];
}

function buildTargetSources(options: TargetStubOptions): StubRowSource[] {
  return [
    (sql) =>
      sql.includes('SELECT DATABASE()')
        ? [
            {
              current_database: options.currentDatabase,
              server_version: options.serverVersion ?? '8.0.46',
            },
          ]
        : null,
    (sql) =>
      sql.includes('@@server_uuid')
        ? options.serverUuid === null
          ? []
          : [{ server_uuid: options.serverUuid }]
        : null,
    (sql) =>
      sql.includes('information_schema.tables')
        ? [{ total_count: options.migrationsTableExists ? 1 : 0 }]
        : null,
    (sql) => (sql.includes('FROM migrations') ? [...options.migrationRows] : null),
  ];
}

function makeExecutor(options: TargetStubOptions): StubMockExecutor {
  return new StubMockExecutor(buildTargetSources(options));
}

function validInput(overrides: {
  nodeEnv?: string | null;
  mode?: 'precheck' | 'write';
  confirm?: string | null;
  expectedDatabase?: string;
  expectedServerUuid?: string;
}): Parameters<typeof assertMockDataTarget>[1] {
  return {
    nodeEnv: overrides.nodeEnv ?? 'development',
    expectedDatabase: overrides.expectedDatabase ?? DATABASE,
    expectedServerUuid: overrides.expectedServerUuid ?? SERVER_UUID,
    mode: overrides.mode ?? 'write',
    confirm:
      overrides.confirm !== undefined
        ? overrides.confirm
        : overrides.mode === 'precheck'
          ? null
          : 'APPLY-MOCK-DATA',
    expectedMigrations: EXPECTED_MIGRATIONS,
  };
}

describe('目标守卫：production / 确认语义', () => {
  it('production 环境一律拒绝（预检与写入均不执行）', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(
      assertMockDataTarget(executor, validInput({ nodeEnv: 'production' })),
    ).rejects.toThrow(/production/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('写入模式缺确认值拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(
      assertMockDataTarget(executor, validInput({ mode: 'write', confirm: null })),
    ).rejects.toThrow(/确认值/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('写入模式确认值不正确拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(assertMockDataTarget(executor, validInput({ confirm: 'YES' }))).rejects.toThrow(
      /确认值/,
    );
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('预检模式携带确认值（悬空确认）拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(
      assertMockDataTarget(executor, validInput({ mode: 'precheck', confirm: 'APPLY-MOCK-DATA' })),
    ).rejects.toThrow(/悬空确认|预检/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });
});

describe('目标守卫：库名白名单与实际库', () => {
  it('不含 test/dev/drill/local 标记的库名拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: 'lithography',
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(
      assertMockDataTarget(executor, validInput({ expectedDatabase: 'lithography' })),
    ).rejects.toThrow(/test\/dev\/drill\/local/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('共享演练/E2E 库显式拒绝', async () => {
    for (const forbidden of ['lithography_drill', 'lithography_e2e', 'foo_drill', 'foo_e2e']) {
      const executor = makeExecutor({
        currentDatabase: forbidden,
        serverUuid: SERVER_UUID,
        migrationsTableExists: true,
        migrationRows: [],
      });
      await expect(
        assertMockDataTarget(executor, validInput({ expectedDatabase: forbidden })),
      ).rejects.toThrow(/共享演练|Mock Data 仅允许/);
      expect(hasNoMutatingSql(executor)).toBe(true);
    }
  });

  it('实际 DATABASE() 与声明不一致（错库）拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: 'lithography_other_dev',
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(assertMockDataTarget(executor, validInput({}))).rejects.toThrow(
      /实际连接库与声明不一致.*首条写入前停止/,
    );
    expect(hasNoMutatingSql(executor)).toBe(true);
  });
});

describe('目标守卫：实例 UUID', () => {
  it('同名库但实际实例 UUID 不同（同名错实例）拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: '99999999-8888-7777-6666-555555555555',
      migrationsTableExists: true,
      migrationRows: [],
    });
    await expect(
      assertMockDataTarget(executor, validInput({ expectedServerUuid: SERVER_UUID })),
    ).rejects.toThrow(/实例 UUID 与声明不一致.*首条写入前停止/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('server_uuid 缺失或格式异常拒绝', async () => {
    for (const badUuid of [null, 'not-a-uuid']) {
      const executor = makeExecutor({
        currentDatabase: DATABASE,
        serverUuid: badUuid,
        migrationsTableExists: true,
        migrationRows: [],
      });
      await expect(assertMockDataTarget(executor, validInput({}))).rejects.toThrow(
        /server_uuid|首条写入前停止/,
      );
      expect(hasNoMutatingSql(executor)).toBe(true);
    }
  });
});

describe('目标守卫：迁移前置', () => {
  it('migrations 表缺失拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: false,
      migrationRows: [],
    });
    await expect(assertMockDataTarget(executor, validInput({}))).rejects.toThrow(/migrations 表/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('已执行数量与仓库不符拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [{ id: 1, timestamp: 1775200000000, name: 'First1775200000000' }],
    });
    await expect(assertMockDataTarget(executor, validInput({}))).rejects.toThrow(
      /迁移历史与仓库不一致.*首条写入前停止/,
    );
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('顺序不一致拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [
        { id: 1, timestamp: 1775300000000, name: 'Second1775300000000' },
        { id: 2, timestamp: 1775200000000, name: 'First1775200000000' },
      ],
    });
    await expect(assertMockDataTarget(executor, validInput({}))).rejects.toThrow(/顺序不一致/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('时间戳不一致拒绝', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [
        { id: 1, timestamp: 1775200000001, name: 'First1775200000000' },
        { id: 2, timestamp: 1775300000000, name: 'Second1775300000000' },
      ],
    });
    await expect(assertMockDataTarget(executor, validInput({}))).rejects.toThrow(/时间戳不一致/);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('全部匹配时通过并输出迁移指纹', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [
        { id: 1, timestamp: 1775200000000, name: 'First1775200000000' },
        { id: 2, timestamp: 1775300000000, name: 'Second1775300000000' },
      ],
    });
    const facts = await assertMockDataTarget(executor, validInput({}));
    expect(facts.database).toBe(DATABASE);
    expect(facts.serverUuid).toBe(SERVER_UUID);
    expect(facts.serverVersion).toBe('8.0.46');
    expect(facts.executedMigrationCount).toBe(2);
    expect(facts.migrationFingerprint).toBe(computeMigrationFingerprint(EXPECTED_MIGRATIONS));
    expect(hasNoMutatingSql(executor)).toBe(true);
  });

  it('timestamp 以字符串返回（bigint 驱动形态）同样可比对', async () => {
    const executor = makeExecutor({
      currentDatabase: DATABASE,
      serverUuid: SERVER_UUID,
      migrationsTableExists: true,
      migrationRows: [
        { id: 1, timestamp: '1775200000000', name: 'First1775200000000' },
        { id: 2, timestamp: '1775300000000', name: 'Second1775300000000' },
      ],
    });
    const facts = await assertMockDataTarget(executor, validInput({}));
    expect(facts.executedMigrationCount).toBe(2);
    expect(hasNoMutatingSql(executor)).toBe(true);
  });
});

describe('SQL 替身上界', () => {
  it('替身未配置的查询立即失败（不静默放行）', async () => {
    const empty: MockDataExecutor = new StubMockExecutor([]);
    await expect(empty.query('SELECT 1')).rejects.toThrow(/SQL 替身未配置/);
  });
});
