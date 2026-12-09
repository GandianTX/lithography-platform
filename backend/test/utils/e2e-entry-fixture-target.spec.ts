// test/utils/e2e-entry-fixture-target.spec.ts

/**
 * 三个实库入口「如何调用目标实例门禁」的离线回归（Issue #11 / PR #45 Request changes）。
 *
 * 本文件只驱动各真实入口导出的启动门禁函数——与入口 `beforeAll` 共用同一段代码，
 * 因此验证的是入口真实的门禁调用顺序，而不是只单测目标校验 helper 后推断入口已接入。
 * 全部用例使用 SQL 替身：不连接数据库、不读取任何真实配置文件；替身只用于验证
 * 调用顺序与零写入语义，不得表述为真实 MySQL 验证。
 *
 * 覆盖（PR #45 Request changes）：
 * - 维修报告并发入口与本地运行时并发入口在缺少预期实例 UUID 时拒绝；
 * - 库名相同但业务连接 @@server_uuid 不同：在首条夹具写入或设置修改前拒绝；
 * - 库名相同但独立观察连接 @@server_uuid 不同：在首条写入前拒绝（维修报告并发入口
 *   的独立锁观察连接；本地运行时入口现状为锁观察复用业务连接，无独立观察连接）；
 * - 实际库名与目标不一致时拒绝；
 * - 目标匹配时才允许进入后续夹具初始化；
 * - 初始化失败或目标不匹配时不进入任何清理写入，原始错误不被吞掉；
 * - 既有清理许可与库名白名单门禁仍然生效；
 * - 组织范围入口夹具创建顺序（S6 实库证实）：新口径工单的原始报修行必须先以
 *   `converted_request_id = NULL` 插入并登记，插入工单后再精确回填；
 *   单条 INSERT 直接携带回填值会被真实双向外键 `fk_repair_request_intake_converted_request`
 *   立即拒绝（SQL 替身不校验外键，因此只能靠语句顺序断言暴露旧顺序）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EntryFixtureGateConnection } from './e2e-fixture-target';
import { OwnedFixtureLedger } from './e2e-owned-fixture';
import { runLocalRuntimeConcurrencyEntryGate } from '../../src/usecases/local-runtime/local-runtime.concurrency.integration.spec';
import { runMaintenanceReportConcurrencyEntryGate } from '../../src/usecases/maintenance-report/maintenance-report.concurrency.integration.spec';
import {
  RING_UNBIND_PLANS,
  backfillNewProfileOrgIntake,
  insertNewProfileOrgIntake,
  runRepairRequestOrgEntryGate,
  type NewProfileOrgFixtureItem,
} from '../../src/modules/lithography/queries/repair-request.organization.integration.spec';

const TARGET_DB = 'lithography_issue11_gate';
const TARGET_UUID = '357f1917-f37f-11f1-8cd6-eeee73efc98d';
const OTHER_UUID = '909f9587-9fce-11f1-a353-00e0709ef3a9';
const CONSENT_ENV = 'E2E_ALLOW_PHYSICAL_CLEANUP';
const ALLOWED_DB_ENV = 'E2E_ALLOWED_DB_NAMES';

let workspace = '';

/** 各入口声明的目标库环境变量名（与入口 beforeAll 现状一致）。 */
const DECLARED_DB_ENV_BY_ENTRY = {
  maintenanceReport: 'MAINTENANCE_REPORT_INTEGRATION_DATABASE',
  localRuntime: 'LOCAL_RUNTIME_INTEGRATION_DATABASE',
  repairRequestOrg: 'REPAIR_REQUEST_ORG_INTEGRATION_DATABASE',
} as const;

interface FakeConnectionFacts {
  readonly database: string;
  readonly serverUuid: string;
  /** USER_PRIVILEGES 里 PROCESS 权限计数；缺省 1（具备观测能力） */
  readonly processPrivileges?: number;
}

interface FakeConnection extends EntryFixtureGateConnection {
  /** 替身收到的全部语句，用于断言核验顺序与零写入语义 */
  readonly statements: () => readonly string[];
}

const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

/** SQL 替身连接：按语句特征应答；未实现的语句直接抛错，避免静默放行。 */
const createFakeConnection = (label: string, facts: FakeConnectionFacts): FakeConnection => {
  const statements: string[] = [];
  return {
    label,
    source: {
      query: <T = unknown>(sql: string): Promise<T> => {
        const text = normalizeSql(sql);
        statements.push(text);
        if (text.includes('@@server_uuid')) {
          return Promise.resolve([
            { databaseName: facts.database, serverUuid: facts.serverUuid },
          ] as T);
        }
        if (text.includes('USER_PRIVILEGES')) {
          return Promise.resolve([{ total: facts.processPrivileges ?? 1 }] as T);
        }
        if (text.includes('performance_schema')) {
          return Promise.resolve([] as T);
        }
        if (/DATABASE\(\)/i.test(text)) {
          return Promise.resolve([{ current_database: facts.database }] as T);
        }
        return Promise.reject(new Error(`替身未实现的语句：${text}`));
      },
    },
    statements: () => [...statements],
  };
};

const envFileWithUuid = (name: string, uuid: string | null): string => {
  const lines = [
    'DB_HOST=127.0.0.1',
    'DB_PORT=33306',
    'DB_USER=fixture_user',
    'DB_PASS=fixture-only-placeholder',
    `DB_NAME=${TARGET_DB}`,
  ];
  if (uuid !== null) {
    lines.push(`E2E_FIXTURE_EXPECTED_SERVER_UUID=${uuid}`);
  }
  const file = join(workspace, name);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
};

interface GateCallExpectation {
  readonly envFile: string;
  readonly expectedUuid: string | null;
}

/** 断言门禁替身收到的全部语句都是只读核验，绝无 INSERT/UPDATE/DELETE。 */
const assertOnlyReadOnlyStatements = (connections: readonly FakeConnection[]): void => {
  const destructive = connections
    .flatMap((connection) => connection.statements())
    .filter((statement) =>
      /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(statement),
    );
  expect(destructive).toEqual([]);
};

let originalConsent: string | undefined;
let originalAllowedDbs: string | undefined;

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'e2e-entry-fixture-target-'));
});

afterAll(() => {
  if (workspace.length > 0) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

beforeEach(() => {
  originalConsent = process.env[CONSENT_ENV];
  originalAllowedDbs = process.env[ALLOWED_DB_ENV];
  // 共享清理器的两道既有门禁直接读取 process.env；替身运行时按目标库放行
  process.env[CONSENT_ENV] = '1';
  process.env[ALLOWED_DB_ENV] = TARGET_DB;
});

afterEach(() => {
  if (originalConsent === undefined) {
    delete process.env[CONSENT_ENV];
  } else {
    process.env[CONSENT_ENV] = originalConsent;
  }
  if (originalAllowedDbs === undefined) {
    delete process.env[ALLOWED_DB_ENV];
  } else {
    process.env[ALLOWED_DB_ENV] = originalAllowedDbs;
  }
});

/** 构造入口 env：显式环境文件 + 声明目标库 + 单一删除白名单 */
const buildEntryEnv = (
  declaredDbEnv: string,
  expectation: GateCallExpectation,
): NodeJS.ProcessEnv => ({
  E2E_FIXTURE_ENV_FILE: expectation.envFile,
  [declaredDbEnv]: TARGET_DB,
  [ALLOWED_DB_ENV]: TARGET_DB,
});

describe('维修报告并发入口（业务连接 + 独立锁观察连接）', () => {
  const entryEnv = (envFile: string): NodeJS.ProcessEnv =>
    buildEntryEnv(DECLARED_DB_ENV_BY_ENTRY.maintenanceReport, { envFile, expectedUuid: null });

  it('缺少预期实例 UUID：建立任何连接前拒绝，不进入夹具初始化', async () => {
    const envFile = envFileWithUuid('mr-no-uuid.env', null);
    const opened = jest.fn();
    const initialized = jest.fn();

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: opened,
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/E2E_FIXTURE_EXPECTED_SERVER_UUID/);

    expect(opened).not.toHaveBeenCalled();
    expect(initialized).not.toHaveBeenCalled();
  });

  it('库名相同但业务连接 UUID 不同：首条夹具写入前拒绝，观察连接不代替业务连接核验', async () => {
    const envFile = envFileWithUuid('mr-wrong-business-uuid.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（测试模块）', {
      database: TARGET_DB,
      serverUuid: OTHER_UUID,
    });
    const observer = createFakeConnection('锁观察连接', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const initialized = jest.fn();
    const gatePassed = jest.fn();

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business, observer]),
        onGatePassed: gatePassed,
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/业务连接（测试模块）[\s\S]*server_uuid/);

    expect(business.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    expect(gatePassed).not.toHaveBeenCalled();
    expect(initialized).not.toHaveBeenCalled();
    assertOnlyReadOnlyStatements([business, observer]);
  });

  it('库名相同但独立观察连接 UUID 不同：两条连接各自核验，首条写入前拒绝', async () => {
    const envFile = envFileWithUuid('mr-wrong-observer-uuid.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（测试模块）', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const observer = createFakeConnection('锁观察连接', {
      database: TARGET_DB,
      serverUuid: OTHER_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business, observer]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/锁观察连接[\s\S]*server_uuid/);

    // 两条连接都被独立核验：不得用一个连接的检查结果代替另一个连接
    expect(business.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    expect(observer.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    expect(initialized).not.toHaveBeenCalled();
    assertOnlyReadOnlyStatements([business, observer]);
  });

  it('实际库名与目标不一致：拒绝，不进入夹具初始化', async () => {
    const envFile = envFileWithUuid('mr-wrong-database.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（测试模块）', {
      database: 'lithography_e2e',
      serverUuid: TARGET_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/DATABASE\(\)/);

    expect(initialized).not.toHaveBeenCalled();
  });

  it('目标匹配：门禁全部通过后才进入夹具初始化，且每条连接都独立收到核验', async () => {
    const envFile = envFileWithUuid('mr-target-ok.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（测试模块）', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const observer = createFakeConnection('锁观察连接', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const calls: string[] = [];

    const result = await runMaintenanceReportConcurrencyEntryGate({
      env: entryEnv(envFile),
      prepareConnections: () => Promise.resolve([business, observer]),
      onGatePassed: () => {
        calls.push('gate-passed');
      },
      initializeFixtures: () => {
        calls.push('fixtures');
        return Promise.resolve();
      },
    });

    expect(result.database).toBe(TARGET_DB);
    expect(result.connections).toHaveLength(2);
    expect(calls).toEqual(['gate-passed', 'fixtures']);
    expect(business.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    expect(observer.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    // 锁观察能力门禁仍接线在业务连接上，且先于夹具初始化
    expect(business.statements().some((sql) => sql.includes('USER_PRIVILEGES'))).toBe(true);
    expect(business.statements().some((sql) => sql.includes('performance_schema'))).toBe(true);
    assertOnlyReadOnlyStatements([business, observer]);
  });

  it('初始化失败：不进入任何清理写入，原始错误原样透出不被吞掉', async () => {
    const envFile = envFileWithUuid('mr-init-failure.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（测试模块）', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const observer = createFakeConnection('锁观察连接', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const gatePassed = jest.fn();
    const originalError = new Error('夹具初始化失败（替身注入）');

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business, observer]),
        onGatePassed: gatePassed,
        initializeFixtures: () => Promise.reject(originalError),
      }),
    ).rejects.toThrow(/夹具初始化失败（替身注入）/);

    // 真实入口在门禁通过后即置 setupAllowed=true（与既有行为一致），清理写入由
    // 入口 afterAll 按 setupAllowed 门禁决定；门禁函数自身没有任何清理写入端口
    expect(gatePassed).toHaveBeenCalled();
    assertOnlyReadOnlyStatements([business, observer]);
  });

  it('缺少显式清理许可：既有门禁仍生效，在夹具初始化前拒绝', async () => {
    delete process.env[CONSENT_ENV];
    const envFile = envFileWithUuid('mr-no-consent.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（测试模块）', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(new RegExp(CONSENT_ENV));

    expect(initialized).not.toHaveBeenCalled();
  });

  it('删除白名单与目标库不一致或含多库：建立连接前拒绝，不自行放宽', async () => {
    const envFile = envFileWithUuid('mr-wrong-whitelist.env', TARGET_UUID);
    const opened = jest.fn();
    const initialized = jest.fn();

    // 白名单只有一个库但不等于目标库
    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: {
          E2E_FIXTURE_ENV_FILE: envFile,
          [DECLARED_DB_ENV_BY_ENTRY.maintenanceReport]: TARGET_DB,
          [ALLOWED_DB_ENV]: 'lithography_e2e',
        },
        prepareConnections: opened,
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/与目标库 .* 不一致/);

    await expect(
      runMaintenanceReportConcurrencyEntryGate({
        env: {
          E2E_FIXTURE_ENV_FILE: envFile,
          [DECLARED_DB_ENV_BY_ENTRY.maintenanceReport]: TARGET_DB,
          [ALLOWED_DB_ENV]: `${TARGET_DB},lithography_e2e`,
        },
        prepareConnections: opened,
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/只允许一个目标库/);

    expect(opened).not.toHaveBeenCalled();
    expect(initialized).not.toHaveBeenCalled();
  });
});

describe('本地运行时并发入口（单一业务连接，锁观察复用同一连接）', () => {
  const entryEnv = (envFile: string): NodeJS.ProcessEnv =>
    buildEntryEnv(DECLARED_DB_ENV_BY_ENTRY.localRuntime, { envFile, expectedUuid: null });

  it('缺少预期实例 UUID：建立任何连接前拒绝，不进入夹具初始化', async () => {
    const envFile = envFileWithUuid('lr-no-uuid.env', null);
    const opened = jest.fn();
    const initialized = jest.fn();

    await expect(
      runLocalRuntimeConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: opened,
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/E2E_FIXTURE_EXPECTED_SERVER_UUID/);

    expect(opened).not.toHaveBeenCalled();
    expect(initialized).not.toHaveBeenCalled();
  });

  it('库名相同但业务连接 UUID 不同：首条夹具写入或设置修改前拒绝', async () => {
    const envFile = envFileWithUuid('lr-wrong-uuid.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（含锁观察）', {
      database: TARGET_DB,
      serverUuid: OTHER_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runLocalRuntimeConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/业务连接（含锁观察）[\s\S]*server_uuid/);

    expect(initialized).not.toHaveBeenCalled();
    assertOnlyReadOnlyStatements([business]);
  });

  it('实际库名与目标不一致：拒绝，不进入夹具初始化', async () => {
    const envFile = envFileWithUuid('lr-wrong-database.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（含锁观察）', {
      database: 'lithography_e2e',
      serverUuid: TARGET_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runLocalRuntimeConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/DATABASE\(\)/);

    expect(initialized).not.toHaveBeenCalled();
  });

  it('目标匹配：先核验目标与锁观察能力，再进入夹具初始化', async () => {
    const envFile = envFileWithUuid('lr-target-ok.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（含锁观察）', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const calls: string[] = [];

    const result = await runLocalRuntimeConcurrencyEntryGate({
      env: entryEnv(envFile),
      prepareConnections: () => Promise.resolve([business]),
      onGatePassed: () => {
        calls.push('gate-passed');
      },
      initializeFixtures: () => {
        calls.push('fixtures');
        return Promise.resolve();
      },
    });

    expect(result.database).toBe(TARGET_DB);
    expect(result.connections).toHaveLength(1);
    expect(calls).toEqual(['gate-passed', 'fixtures']);
    expect(business.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    // 锁观察能力门禁复用业务连接（本入口无独立观察连接），仍先于夹具初始化执行
    expect(business.statements().some((sql) => sql.includes('USER_PRIVILEGES'))).toBe(true);
    expect(business.statements().some((sql) => sql.includes('performance_schema'))).toBe(true);
    assertOnlyReadOnlyStatements([business]);
  });

  it('缺少显式清理许可：既有门禁仍生效，在夹具初始化前拒绝', async () => {
    delete process.env[CONSENT_ENV];
    const envFile = envFileWithUuid('lr-no-consent.env', TARGET_UUID);
    const business = createFakeConnection('业务连接（含锁观察）', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runLocalRuntimeConcurrencyEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(new RegExp(CONSENT_ENV));

    expect(initialized).not.toHaveBeenCalled();
  });
});

describe('工单组织范围入口（单一业务连接，默认关闭）', () => {
  const entryEnv = (envFile: string): NodeJS.ProcessEnv =>
    buildEntryEnv(DECLARED_DB_ENV_BY_ENTRY.repairRequestOrg, { envFile, expectedUuid: null });

  it('缺少预期实例 UUID：建立任何连接前拒绝，不进入夹具写入', async () => {
    const envFile = envFileWithUuid('org-no-uuid.env', null);
    const opened = jest.fn();
    const initialized = jest.fn();

    await expect(
      runRepairRequestOrgEntryGate({
        env: entryEnv(envFile),
        prepareConnections: opened,
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/E2E_FIXTURE_EXPECTED_SERVER_UUID/);

    expect(opened).not.toHaveBeenCalled();
    expect(initialized).not.toHaveBeenCalled();
  });

  it('库名正确但实例 UUID 不同：首条夹具写入前拒绝', async () => {
    const envFile = envFileWithUuid('org-wrong-uuid.env', TARGET_UUID);
    const business = createFakeConnection('业务连接', {
      database: TARGET_DB,
      serverUuid: OTHER_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runRepairRequestOrgEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(/业务连接[\s\S]*server_uuid/);

    expect(initialized).not.toHaveBeenCalled();
    assertOnlyReadOnlyStatements([business]);
  });

  it('目标正确：门禁通过后才进入夹具初始化；本入口无锁观察能力门禁（现状一致）', async () => {
    const envFile = envFileWithUuid('org-target-ok.env', TARGET_UUID);
    const business = createFakeConnection('业务连接', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const calls: string[] = [];

    const result = await runRepairRequestOrgEntryGate({
      env: entryEnv(envFile),
      prepareConnections: () => Promise.resolve([business]),
      onGatePassed: () => {
        calls.push('gate-passed');
      },
      initializeFixtures: () => {
        calls.push('fixtures');
        return Promise.resolve();
      },
    });

    expect(result.database).toBe(TARGET_DB);
    expect(result.connections).toHaveLength(1);
    expect(calls).toEqual(['gate-passed', 'fixtures']);
    expect(business.statements().some((sql) => sql.includes('@@server_uuid'))).toBe(true);
    expect(business.statements().some((sql) => sql.includes('performance_schema'))).toBe(false);
    assertOnlyReadOnlyStatements([business]);
  });

  it('缺少显式清理许可：既有门禁仍生效，在夹具写入前拒绝', async () => {
    delete process.env[CONSENT_ENV];
    const envFile = envFileWithUuid('org-no-consent.env', TARGET_UUID);
    const business = createFakeConnection('业务连接', {
      database: TARGET_DB,
      serverUuid: TARGET_UUID,
    });
    const initialized = jest.fn();

    await expect(
      runRepairRequestOrgEntryGate({
        env: entryEnv(envFile),
        prepareConnections: () => Promise.resolve([business]),
        initializeFixtures: initialized,
      }),
    ).rejects.toThrow(new RegExp(CONSENT_ENV));

    expect(initialized).not.toHaveBeenCalled();
  });
});

describe('组织范围夹具创建顺序（SQL 替身，先 NULL 再回填）', () => {
  // 测试对取自真实解环计划的声明，保证「解环计划与最终双向引用匹配」可直接断言
  const PLAN = RING_UNBIND_PLANS[0];
  const PAIR: NewProfileOrgFixtureItem = {
    intakeId: Number(PLAN.key.id),
    requestId: Number(PLAN.referencedRow.key.id),
    customerAccountId: 9906303,
    customerOrganizationId: 9906304,
    serviceOrganizationId: 9906305,
    equipmentModelId: 9906306,
  };

  interface CapturedCall {
    readonly sql: string;
    readonly parameters: readonly unknown[];
  }

  interface FixtureHarness {
    readonly calls: readonly CapturedCall[];
    readonly query: (sql: string, parameters?: unknown[]) => Promise<unknown>;
  }

  const createFixtureHarness = (options?: {
    readonly failOn?: 'intake-insert' | 'request-insert';
    readonly backfillResult?: unknown;
  }): FixtureHarness => {
    const calls: CapturedCall[] = [];
    const query = (sql: string, parameters: unknown[] = []): Promise<unknown> => {
      const normalized = normalizeSql(sql);
      calls.push({ sql: normalized, parameters });
      if (
        options?.failOn === 'intake-insert' &&
        normalized.includes('INSERT INTO repair_request_intake')
      ) {
        return Promise.reject(new Error('注入故障：intake 插入失败'));
      }
      if (
        options?.failOn === 'request-insert' &&
        normalized.includes('INSERT INTO repair_request (')
      ) {
        return Promise.reject(new Error('注入故障：工单插入失败'));
      }
      if (normalized.includes('UPDATE repair_request_intake')) {
        return Promise.resolve(options?.backfillResult ?? { affectedRows: 1 });
      }
      return Promise.resolve([]);
    };
    return { calls, query };
  };

  /** 调用方步骤模拟：创建并登记本轮工单行（与 insertFixtures 的 request 步骤等价）。 */
  const createAndRegisterRequestFixture = (
    harness: FixtureHarness,
    ledger: OwnedFixtureLedger,
    item: { readonly requestId: number },
  ): Promise<void> =>
    harness
      .query(`INSERT INTO repair_request (id, request_no) VALUES (?, ?)`, [
        item.requestId,
        'S5IT_ORDER_TEST',
      ])
      .then(() => {
        ledger.registerCreated('repair_request', item.requestId, {
          request_no: 'S5IT_ORDER_TEST',
          customer_account_id: PAIR.customerAccountId,
          equipment_model_id: PAIR.equipmentModelId,
          owner_organization_id: null,
        });
      });

  it('写入顺序为 intake(NULL) → repair_request → intake 精确回填，解环计划与最终双向引用匹配', async () => {
    const harness = createFixtureHarness();
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    // 调用方流程（与 insertFixtures 一致）：intake(NULL) → 工单 → 回填
    await insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);
    expect(ledger.has('repair_request_intake', PAIR.intakeId)).toBe(true);
    expect(ledger.has('repair_request', PAIR.requestId)).toBe(false);
    await harness.query(`INSERT INTO repair_request (id, request_no) VALUES (?, ?)`, [
      PAIR.requestId,
      'S5IT_ORDER_TEST',
    ]);
    ledger.registerCreated('repair_request', PAIR.requestId, {
      request_no: 'S5IT_ORDER_TEST',
      customer_account_id: PAIR.customerAccountId,
      equipment_model_id: PAIR.equipmentModelId,
      owner_organization_id: null,
    });
    await backfillNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);

    const intakeInsert = harness.calls.findIndex((call) =>
      call.sql.includes('INSERT INTO repair_request_intake'),
    );
    const requestInsert = harness.calls.findIndex((call) =>
      call.sql.includes('INSERT INTO repair_request ('),
    );
    const backfill = harness.calls.findIndex((call) =>
      call.sql.includes('UPDATE repair_request_intake'),
    );
    // 旧顺序（单条 INSERT 直接携带回填值）没有 UPDATE 且 intake INSERT 带 request 主键参数，
    // 以下断言在旧实现上必然失败
    expect(intakeInsert).toBe(0);
    expect(requestInsert).toBe(1);
    expect(backfill).toBe(2);
    expect(harness.calls).toHaveLength(3);
    // intake INSERT 的 converted_request_id 写入 NULL（旧实现写的是 request 主键参数）
    expect(harness.calls[intakeInsert].sql).toContain('converted_request_id)');
    expect(harness.calls[intakeInsert].sql).toContain(', NULL)');
    expect(harness.calls[intakeInsert].parameters).toEqual([
      PAIR.intakeId,
      `s5it-intake-${PAIR.intakeId}-0000000000000000`,
      PAIR.customerAccountId,
      PAIR.customerOrganizationId,
      PAIR.serviceOrganizationId,
      PAIR.equipmentModelId,
    ]);
    expect(harness.calls[intakeInsert].parameters).not.toContain(PAIR.requestId);
    // 回填精确限定本轮 intake、预期旧值 NULL 与目标工单
    expect(harness.calls[backfill].sql).toContain('SET converted_request_id = ?');
    expect(harness.calls[backfill].sql).toContain('WHERE id = ?');
    expect(harness.calls[backfill].sql).toContain('AND converted_request_id IS NULL');
    expect(harness.calls[backfill].parameters).toEqual([PAIR.requestId, PAIR.intakeId]);

    // 双方均已登记；intake 登记事实不认领 converted_request_id（回填前的登记不携带该列）
    expect(ledger.has('repair_request_intake', PAIR.intakeId)).toBe(true);
    expect(ledger.has('repair_request', PAIR.requestId)).toBe(true);
    const intakeRow = ledger
      .list()
      .find((row) => row.table === 'repair_request_intake' && row.key.id === PAIR.intakeId);
    expect(intakeRow).toBeDefined();
    expect(Object.keys(intakeRow?.expected ?? {})).not.toContain('converted_request_id');

    // 解环计划与最终双向引用匹配：回填目标 = 计划声明行
    expect(PLAN.table).toBe('repair_request_intake');
    expect(PLAN.column).toBe('converted_request_id');
    expect(PLAN.referencedRow.table).toBe('repair_request');
    expect(PLAN.referencedRow.key.id).toBe(PAIR.requestId);
    expect(PLAN.key.id).toBe(PAIR.intakeId);
    // 每一条解环计划的回填目标工单 = 计划声明行（覆盖全部新口径夹具对）
    expect(RING_UNBIND_PLANS).toHaveLength(3);
    for (const entry of RING_UNBIND_PLANS) {
      expect(entry.column).toBe('converted_request_id');
      expect(entry.referencedRow.table).toBe('repair_request');
      expect(entry.key.id).not.toBe(entry.referencedRow.key.id);
    }
  });

  it('回填受影响行数不为 1（旧值非 NULL 或行不属于本轮）时失败，不产生其他写入', async () => {
    const harness = createFixtureHarness({ backfillResult: { affectedRows: 0 } });
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    await insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);
    await createAndRegisterRequestFixture(harness, ledger, PAIR);
    await expect(
      backfillNewProfileOrgIntake({ query: harness.query, ledger }, PAIR),
    ).rejects.toThrow(/回填未命中/);

    expect(harness.calls.filter((call) => call.sql.includes('UPDATE'))).toHaveLength(1);
    expect(harness.calls.filter((call) => call.sql.includes('DELETE'))).toHaveLength(0);
  });

  it('回填结果缺少 affectedRows 时拒绝，不把未知结果当作成功', async () => {
    const harness = createFixtureHarness({ backfillResult: [] });
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    await insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);
    await createAndRegisterRequestFixture(harness, ledger, PAIR);
    await expect(
      backfillNewProfileOrgIntake({ query: harness.query, ledger }, PAIR),
    ).rejects.toThrow(/affectedRows/);
  });

  it('intake 未在本轮账本登记：回填前拒绝且零 UPDATE', async () => {
    const harness = createFixtureHarness();
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');
    await createAndRegisterRequestFixture(harness, ledger, PAIR);

    await expect(
      backfillNewProfileOrgIntake({ query: harness.query, ledger }, PAIR),
    ).rejects.toThrow(/intake 行未在本轮账本登记/);

    expect(harness.calls.filter((call) => call.sql.includes('UPDATE'))).toHaveLength(0);
    expect(harness.calls.filter((call) => call.sql.includes('DELETE'))).toHaveLength(0);
    expect(ledger.has('repair_request_intake', PAIR.intakeId)).toBe(false);
  });

  it('目标工单未在本轮账本登记：回填前拒绝且零 UPDATE', async () => {
    const harness = createFixtureHarness();
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    await insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);
    expect(ledger.has('repair_request', PAIR.requestId)).toBe(false);

    await expect(
      backfillNewProfileOrgIntake({ query: harness.query, ledger }, PAIR),
    ).rejects.toThrow(/目标工单未在本轮账本登记/);

    expect(harness.calls.filter((call) => call.sql.includes('UPDATE'))).toHaveLength(0);
    expect(harness.calls.filter((call) => call.sql.includes('DELETE'))).toHaveLength(0);
    expect(ledger.has('repair_request', PAIR.requestId)).toBe(false);
  });

  it('双方已登记但不属于声明配对（目标工单与解环计划不符）：拒绝且零 UPDATE', async () => {
    const harness = createFixtureHarness();
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    await insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);
    // 账本内确实登记了另一个本轮工单行，但声明的回填目标不是计划声明的工单
    const otherRequestId = Number(RING_UNBIND_PLANS[1].referencedRow.key.id);
    await createAndRegisterRequestFixture(harness, ledger, { requestId: otherRequestId });

    await expect(
      backfillNewProfileOrgIntake(
        { query: harness.query, ledger },
        {
          ...PAIR,
          requestId: otherRequestId,
        },
      ),
    ).rejects.toThrow(/配对与解环计划不符/);

    expect(harness.calls.filter((call) => call.sql.includes('UPDATE'))).toHaveLength(0);
    expect(harness.calls.filter((call) => call.sql.includes('DELETE'))).toHaveLength(0);
    // 两个已登记行原样保留，未被错误回填
    expect(ledger.has('repair_request_intake', PAIR.intakeId)).toBe(true);
    expect(ledger.has('repair_request', otherRequestId)).toBe(true);
  });

  it('intake 登记事实与本轮创建事实不一致（登记值漂移）：拒绝且零 UPDATE', async () => {
    const harness = createFixtureHarness();
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    // 归属字段齐全但 record_uuid 与本轮创建输入不一致（非经本轮创建入口登记的形态）
    ledger.registerCreated('repair_request_intake', PAIR.intakeId, {
      record_uuid: `drifted-uuid-${PAIR.intakeId}`,
      customer_account_id: PAIR.customerAccountId,
      customer_organization_id: PAIR.customerOrganizationId,
      service_organization_id: PAIR.serviceOrganizationId,
      equipment_model_id: PAIR.equipmentModelId,
      analysis_status: 'SUCCEEDED',
    });
    await createAndRegisterRequestFixture(harness, ledger, PAIR);

    await expect(
      backfillNewProfileOrgIntake({ query: harness.query, ledger }, PAIR),
    ).rejects.toThrow(/登记事实与本轮创建事实不一致/);

    expect(harness.calls.filter((call) => call.sql.includes('UPDATE'))).toHaveLength(0);
    expect(harness.calls.filter((call) => call.sql.includes('DELETE'))).toHaveLength(0);
  });

  it('解环计划契约：intake 键唯一（1:1 配对），重复或冲突计划由共享清理器拒绝', () => {
    const intakeIds = RING_UNBIND_PLANS.map((entry) => String(entry.key.id));
    expect(new Set(intakeIds).size).toBe(intakeIds.length);
    expect(intakeIds).toHaveLength(3);
  });

  it('intake 插入失败：未创建的数据不得认领，账本不含该行', async () => {
    const harness = createFixtureHarness({ failOn: 'intake-insert' });
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    await expect(insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR)).rejects.toThrow(
      /intake 插入失败/,
    );

    expect(ledger.has('repair_request_intake', PAIR.intakeId)).toBe(false);
    expect(ledger.has('repair_request', PAIR.requestId)).toBe(false);
    expect(ledger.isEmpty()).toBe(true);
  });

  it('工单插入失败：intake 已按创建输入登记（明确保留），工单不认领，回填不执行', async () => {
    const harness = createFixtureHarness({ failOn: 'request-insert' });
    const ledger = new OwnedFixtureLedger('OFFLINE-ORG-ORDER');

    await insertNewProfileOrgIntake({ query: harness.query, ledger }, PAIR);
    expect(ledger.has('repair_request_intake', PAIR.intakeId)).toBe(true);
    expect(ledger.has('repair_request', PAIR.requestId)).toBe(false);

    await expect(
      harness.query(`INSERT INTO repair_request (id, request_no) VALUES (?, ?)`, [
        PAIR.requestId,
        'S5IT_ORDER_TEST',
      ]),
    ).rejects.toThrow(/工单插入失败/);

    expect(ledger.has('repair_request', PAIR.requestId)).toBe(false);
    expect(harness.calls.filter((call) => call.sql.includes('UPDATE'))).toHaveLength(0);
    expect(
      harness.calls.filter((call) => call.sql.includes('INSERT INTO repair_request (')),
    ).toHaveLength(1);
  });
});
