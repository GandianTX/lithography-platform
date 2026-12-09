// test/utils/e2e-owned-fixture.e2e-spec.ts
//
// 清理保护失败路径回归：
// 1. 拒绝路径、调用顺序、账本外目标与统一收尾用 SQL 替身（无需真实库，默认执行）；
// 2. 事务回滚、引用保护、合法预期变更与正常清理只在显式指定专用配置目录库时执行：
//    E2E_OWNED_FIXTURE_SPECS=1、E2E_OWNED_FIXTURE_CONFIG_FILE、E2E_OWNED_FIXTURE_TARGET_DB、
//    E2E_ALLOWED_DB_NAMES（单目标且与目标一致）、E2E_OWNED_FIXTURE_EXPECTED_SERVER_UUID、
//    E2E_ALLOW_PHYSICAL_CLEANUP=1；任一缺失或不一致即拒绝，不回退 env/.env.e2e 或默认库。

import { DataSource, type EntityManager, type QueryRunner } from 'typeorm';
import {
  loadExplicitEnvConfig,
  type MigrationDbConfig,
} from '../../src/infrastructure/database/incremental-migration';
import { assertPhysicalCleanupConsent } from './e2e-db-guard';
import { recordScopeLockCreationFact } from './e2e-scope-lock-ownership';
import {
  assertFixtureIdsAvailable,
  assertRegisteredRowsAbsent,
  type ControlledFixtureTable,
  type FixtureCleanupResult,
  type FixtureRingUnbindPlan,
  finalizeFixtureTeardown,
  type OwnedFixtureRow,
  OwnedFixtureLedger,
  prepareFixtureSetup,
  type ReferenceGuard,
  runOwnedFixtureCleanup,
  runGuardedQueryRunnerTransaction,
  runTeardownSteps,
} from './e2e-owned-fixture';

jest.setTimeout(180_000);

const SPECS_ENV = 'E2E_OWNED_FIXTURE_SPECS';
const CONFIG_ENV = 'E2E_OWNED_FIXTURE_CONFIG_FILE';
const TARGET_DB_ENV = 'E2E_OWNED_FIXTURE_TARGET_DB';
const UUID_ENV = 'E2E_OWNED_FIXTURE_EXPECTED_SERVER_UUID';
const ROUND_TAG = 'OWNED-FIXTURE-P4';
const CONSENT_ENV = 'E2E_ALLOW_PHYSICAL_CLEANUP';
const ALLOWED_ENV = 'E2E_ALLOWED_DB_NAMES';
/** 跨 schema 用例的第二 schema；必须由 S4 准备阶段在同一个独立实例内显式提供 */
const CROSS_SCHEMA_ENV = 'E2E_OWNED_FIXTURE_CROSS_SCHEMA';
const FAKE_DATABASE = 'lithography_e2e';

/**
 * SQL 替身用例必须与外部真实目标白名单隔离：
 * 运行实库专项时进程环境指向专用库，若替身继续沿用外部白名单会被目标校验拒绝。
 */
const useFakeAllowedDatabase = (): void => {
  let original: string | undefined;
  beforeEach(() => {
    original = process.env[ALLOWED_ENV];
    process.env[ALLOWED_ENV] = FAKE_DATABASE;
  });
  afterEach(() => {
    if (original === undefined) {
      delete process.env[ALLOWED_ENV];
    } else {
      process.env[ALLOWED_ENV] = original;
    }
  });
};

export interface OwnedFixtureTarget {
  readonly configFile: string;
  readonly database: string;
  readonly serverUuid: string;
}

/**
 * 解析自有夹具实库目标；缺参数、多目标白名单、目标与白名单不一致时直接拒绝，
 * 不回退默认库，也不读取固定的 env/.env.e2e。
 */
export const resolveOwnedFixtureTarget = (env: NodeJS.ProcessEnv): OwnedFixtureTarget => {
  if (env[SPECS_ENV] !== '1') {
    throw new Error(`自有夹具实库规格拒绝执行：缺少 ${SPECS_ENV}=1`);
  }
  const configFile = (env[CONFIG_ENV] ?? '').trim();
  if (configFile.length === 0) {
    throw new Error(`自有夹具实库规格拒绝执行：缺少 ${CONFIG_ENV}`);
  }
  const database = (env[TARGET_DB_ENV] ?? '').trim().toLowerCase();
  if (database.length === 0) {
    throw new Error(`自有夹具实库规格拒绝执行：缺少 ${TARGET_DB_ENV}`);
  }
  const allowed = (env[ALLOWED_ENV] ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  if (allowed.length === 0) {
    throw new Error(`自有夹具实库规格拒绝执行：缺少 ${ALLOWED_ENV}`);
  }
  if (allowed.length !== 1) {
    throw new Error(`自有夹具实库规格拒绝执行：${ALLOWED_ENV} 必须是单一目标库`);
  }
  if (allowed[0] !== database) {
    throw new Error(
      `自有夹具实库规格拒绝执行：单目标白名单 ${allowed[0]} 与 ${TARGET_DB_ENV}=${database} 不一致`,
    );
  }
  if (env[CONSENT_ENV] !== '1') {
    throw new Error(`自有夹具实库规格拒绝执行：缺少 ${CONSENT_ENV}=1`);
  }
  const serverUuid = (env[UUID_ENV] ?? '').trim();
  if (serverUuid.length === 0) {
    throw new Error(`自有夹具实库规格拒绝执行：缺少 ${UUID_ENV}`);
  }
  return { configFile, database, serverUuid };
};

/** 连接后核验实际 DATABASE() 与实例 UUID；任一不一致即拒绝。 */
export const assertOwnedFixtureActualTarget = (
  target: OwnedFixtureTarget,
  actual: { readonly database: string; readonly serverUuid: string },
): void => {
  if (actual.database.trim().toLowerCase() !== target.database) {
    throw new Error(
      `自有夹具实库规格拒绝执行：实际 DATABASE()=${actual.database}，` +
        `与单目标白名单 ${target.database} 不一致`,
    );
  }
  if (actual.serverUuid.trim() !== target.serverUuid) {
    throw new Error(
      `自有夹具实库规格拒绝执行：实际 server_uuid=${actual.serverUuid}，` +
        `与 ${UUID_ENV}=${target.serverUuid} 不一致`,
    );
  }
};

const REAL_DB_REQUESTED = process.env[SPECS_ENV] === '1';
const TARGET = REAL_DB_REQUESTED ? resolveOwnedFixtureTarget(process.env) : null;
const describeRealDb = REAL_DB_REQUESTED ? describe : describe.skip;

// ---------------------------------------------------------------------------
// SQL 替身：记录调用顺序与参数，模拟行快照、引用计数与删除失败
// ---------------------------------------------------------------------------

interface FakeRow {
  readonly table: string;
  readonly values: Record<string, unknown>;
}

interface FakeForeignKey {
  readonly constraintName: string;
  /** 引用方 schema；缺省时替身按当前库返回，`null` 表示元数据缺少该列 */
  readonly childSchema?: string | null;
  readonly childTable: string;
  readonly childColumns: readonly string[];
  readonly parentTable: string;
  readonly parentColumns: readonly string[];
  readonly deleteRule?: string;
}

interface FakeConfig {
  readonly configuredDatabase?: string;
  readonly actualDatabase?: string;
  readonly rows?: FakeRow[];
  readonly failDeleteTable?: string;
  readonly referenceTotal?: number;
  /** 入向外键元数据；未配置时替身返回空集（等价于目标库无入边） */
  readonly inboundForeignKeys?: readonly FakeForeignKey[];
  /** 读取入向外键元数据抛错（模拟元数据不可用） */
  readonly failInboundMetadata?: boolean;
  /** `startTransaction` 已把驱动状态置为活动后抛错（模拟 AfterTransactionStart 钩子失败） */
  readonly failStartAfterActive?: boolean;
  /** `rollbackTransaction` 抛错并保持事务活动（模拟真实回滚失败） */
  readonly failRollback?: boolean;
  /** `release` 抛错（模拟提交成功后释放失败） */
  readonly failRelease?: boolean;
  /** 独占连接 `destroy` 抛错 */
  readonly failDestroy?: boolean;
  /** 驱动未暴露可销毁的独占连接 */
  readonly destroyUnavailable?: boolean;
  /** `UPDATE ... SET col = NULL` 语句注入抛错 */
  readonly failUpdate?: boolean;
  /** `UPDATE ... SET col = NULL` 返回的 affectedRows；缺省按行匹配数 */
  readonly updateAffectedRows?: number;
  /** 成功写入后的回读（`SELECT *` / `SELECT id`）抛错，模拟提交后回读窗口失败 */
  readonly failSelect?: boolean;
  /** `local_write_scope_lock` 的 information_schema.COLUMNS 结果；缺省按真实迁移结构返回 */
  readonly lockColumns?: readonly string[];
  /** `local_write_scope_lock` 的 information_schema.STATISTICS 结果；缺省按真实迁移结构返回 */
  readonly lockIndexes?: readonly FakeLockIndex[];
}

interface FakeLockIndex {
  readonly name: string;
  readonly nonUnique: number;
  readonly columns: readonly string[];
}

const DEFAULT_LOCK_COLUMNS = ['id', 'installation_id', 'organization_id', 'created_at'] as const;

const DEFAULT_LOCK_INDEXES: readonly FakeLockIndex[] = [
  { name: 'PRIMARY', nonUnique: 0, columns: ['id'] },
  {
    name: 'uk_local_write_scope_lock_scope',
    nonUnique: 0,
    columns: ['installation_id', 'organization_id'],
  },
];

interface FakeHarness {
  readonly dataSource: DataSource;
  readonly calls: string[];
  readonly deleteCalls: Array<{ sql: string; params: unknown[] }>;
  readonly setRow: (table: string, values: Record<string, unknown>) => void;
  readonly runner: QueryRunner;
  /** 测试自身收尾：断言失败也强制结束替身事务，避免故障注入泄漏状态 */
  readonly dispose: () => void;
}

const CONDITION_PATTERN = /`([a-z0-9_]+)` (?:<=>|=) \?/g;

const parseConditionColumns = (clause: string): string[] =>
  [...clause.matchAll(CONDITION_PATTERN)]
    .map((match) => match[1])
    .filter((column): column is string => typeof column === 'string');

const matchesConditions = (
  row: FakeRow,
  columns: readonly string[],
  parameters: readonly unknown[],
): boolean => columns.every((column, index) => row.values[column] === parameters[index]);

const createFakeDataSource = (config: FakeConfig): FakeHarness => {
  const calls: string[] = [];
  const deleteCalls: Array<{ sql: string; params: unknown[] }> = [];
  const rows = config.rows ?? [];

  const findRows = (table: string, clause: string, parameters: readonly unknown[]): FakeRow[] => {
    const columns = parseConditionColumns(clause);
    return rows.filter((row) => row.table === table && matchesConditions(row, columns, parameters));
  };

  const handler = (sql: string, parameters?: unknown[]): unknown => {
    const text = sql.trim().replace(/\s+/g, ' ');
    const params = parameters ?? [];
    calls.push(text);

    if (text.includes('SELECT DATABASE()')) {
      return [
        {
          current_database: config.actualDatabase ?? config.configuredDatabase ?? 'lithography_e2e',
        },
      ];
    }
    if (text.includes('information_schema.COLUMNS')) {
      return (config.lockColumns ?? DEFAULT_LOCK_COLUMNS).map((column) => ({
        column_name: column,
      }));
    }
    if (text.includes('information_schema.STATISTICS')) {
      return (config.lockIndexes ?? DEFAULT_LOCK_INDEXES).flatMap((index) =>
        index.columns.map((column, position) => ({
          index_name: index.name,
          non_unique: index.nonUnique,
          seq_in_index: position + 1,
          column_name: column,
        })),
      );
    }
    if (text.includes('information_schema.KEY_COLUMN_USAGE')) {
      if (config.failInboundMetadata) {
        throw new Error('注入故障：入向外键元数据读取失败');
      }
      const currentDatabase =
        config.actualDatabase ?? config.configuredDatabase ?? 'lithography_e2e';
      // 范围锁行的入向引用查询带表名字面量：只返回以它为父表的元数据，不与夹具入边混用
      const scopedForeignKeys = text.includes("'local_write_scope_lock'")
        ? (config.inboundForeignKeys ?? []).filter(
            (foreignKey) => foreignKey.parentTable === 'local_write_scope_lock',
          )
        : (config.inboundForeignKeys ?? []);
      const metadata: Array<Record<string, unknown>> = [];
      for (const foreignKey of scopedForeignKeys) {
        const childSchema =
          foreignKey.childSchema === null ? undefined : (foreignKey.childSchema ?? currentDatabase);
        foreignKey.childColumns.forEach((childColumn, index) => {
          metadata.push({
            constraint_name: foreignKey.constraintName,
            child_schema: childSchema,
            child_table: foreignKey.childTable,
            child_column: childColumn,
            parent_table: foreignKey.parentTable,
            parent_column: foreignKey.parentColumns[index],
            ordinal_position: index + 1,
            delete_rule: foreignKey.deleteRule ?? 'RESTRICT',
          });
        });
      }
      return metadata;
    }
    if (config.failSelect && /^SELECT (\*|id) FROM/.test(text)) {
      throw new Error('注入故障：回读 SELECT 失败');
    }
    const available = /^SELECT id FROM `([a-z0-9_]+)` WHERE id IN \((.*)\)$/.exec(text);
    if (available) {
      const ids = params.map(Number);
      return rows
        .filter((row) => row.table === available[1] && ids.includes(Number(row.values.id)))
        .map((row) => ({ id: Number(row.values.id) }));
    }
    const selectAll =
      /^SELECT \* FROM `([a-z0-9_]+)` WHERE (.+?) FOR UPDATE$/.exec(text) ??
      /^SELECT \* FROM `([a-z0-9_]+)` WHERE (.+?) LIMIT 1$/.exec(text);
    if (selectAll) {
      const matched = findRows(selectAll[1], selectAll[2], params)[0];
      return matched ? [{ ...matched.values }] : [];
    }
    // 投影列的锁定读（范围锁行预检）：按条件匹配并返回整行事实
    const projectedSelect = /^SELECT [^*]+? FROM `([a-z0-9_]+)` WHERE (.+) FOR UPDATE$/.exec(text);
    if (projectedSelect) {
      const matched = findRows(projectedSelect[1], projectedSelect[2], params)[0];
      return matched ? [{ ...matched.values }] : [];
    }
    const reread = /^SELECT ((?!\*)[^,]+(?:, [^,]+)*) FROM `([a-z0-9_]+)` WHERE (.+) LIMIT 1$/.exec(
      text,
    );
    if (reread) {
      const matched = findRows(reread[2], reread[3], params)[0];
      if (!matched) return [];
      const columns = [...reread[1].matchAll(/`([a-z0-9_]+)`/g)].map((match) => match[1]);
      const projected: Record<string, unknown> = {};
      for (const column of columns) {
        projected[column] = matched.values[column];
      }
      return [projected];
    }
    const selectWhere = /^SELECT \* FROM `([a-z0-9_]+)` WHERE (.+)$/.exec(text);
    if (selectWhere) {
      return findRows(selectWhere[1], selectWhere[2], params).map((row) => ({ ...row.values }));
    }
    const remove = /^DELETE FROM `([a-z0-9_]+)` WHERE (.+)$/.exec(text);
    if (remove) {
      if (config.failDeleteTable === remove[1]) {
        throw new Error(`注入故障：删除 ${remove[1]} 失败`);
      }
      deleteCalls.push({ sql: text, params: [...params] });
      return { affectedRows: findRows(remove[1], remove[2], params).length };
    }
    const ringUpdate = /^UPDATE `([a-z0-9_]+)` SET `([a-z0-9_]+)` = NULL WHERE (.+)$/.exec(text);
    if (ringUpdate) {
      if (config.failUpdate) {
        throw new Error('注入故障：解环 UPDATE 失败');
      }
      const matched = findRows(ringUpdate[1], ringUpdate[3], params);
      const affected = config.updateAffectedRows ?? matched.length;
      if (affected === matched.length) {
        for (const row of matched) {
          row.values[ringUpdate[2]] = null;
        }
      }
      return { affectedRows: affected };
    }
    const count = /^SELECT COUNT\(\*\) AS total FROM `([a-z0-9_]+)` WHERE (.+)$/.exec(text);
    if (count) {
      if (text.includes(' IN (')) {
        return [{ total: config.referenceTotal ?? 0 }];
      }
      return [{ total: findRows(count[1], count[2], params).length }];
    }
    return [];
  };

  let transactionActive = false;

  const exclusiveConnection = config.destroyUnavailable
    ? {}
    : {
        destroy: (): Promise<void> => {
          calls.push('DESTROY');
          if (config.failDestroy) {
            return Promise.reject(new Error('注入故障：销毁失败'));
          }
          // 销毁独占连接即终止其事务
          transactionActive = false;
          return Promise.resolve();
        },
      };

  const runner = {
    manager: { query: handler },
    databaseConnection: exclusiveConnection,
    connect: (): Promise<void> => Promise.resolve(),
    startTransaction: (): Promise<void> => {
      calls.push('START TRANSACTION');
      transactionActive = true;
      if (config.failStartAfterActive) {
        return Promise.reject(new Error('注入故障：AfterTransactionStart 抛错'));
      }
      return Promise.resolve();
    },
    commitTransaction: (): Promise<void> => {
      transactionActive = false;
      calls.push('COMMIT');
      return Promise.resolve();
    },
    rollbackTransaction: (): Promise<void> => {
      calls.push('ROLLBACK');
      if (config.failRollback) {
        return Promise.reject(new Error('注入故障：回滚失败'));
      }
      transactionActive = false;
      return Promise.resolve();
    },
    release: (): Promise<void> => {
      calls.push('RELEASE');
      if (config.failRelease) {
        return Promise.reject(new Error('注入故障：释放失败'));
      }
      return Promise.resolve();
    },
    get isTransactionActive(): boolean {
      return transactionActive;
    },
  } as unknown as QueryRunner;

  const setRow = (table: string, values: Record<string, unknown>): void => {
    const index = rows.findIndex((row) => row.table === table && row.values.id === values.id);
    if (index >= 0) {
      rows[index] = { table, values: { ...values } };
    } else {
      rows.push({ table, values: { ...values } });
    }
  };

  const dataSource = {
    options: { database: config.configuredDatabase ?? 'lithography_e2e' },
    query: handler,
    createQueryRunner: (): QueryRunner => runner,
  } as unknown as DataSource;

  const dispose = (): void => {
    transactionActive = false;
  };

  return { dataSource, calls, deleteCalls, setRow, runner, dispose };
};

const fixtureRow = (
  table: ControlledFixtureTable,
  keyValue: number | Record<string, number | string>,
  values: Record<string, unknown>,
): OwnedFixtureRow => {
  const key = typeof keyValue === 'number' ? { id: keyValue } : keyValue;
  return { table, key, expected: { ...key, ...values } };
};

const singleRow = (
  table: ControlledFixtureTable,
  id: number,
  values: Record<string, unknown>,
): OwnedFixtureRow => fixtureRow(table, id, values);

// ---------------------------------------------------------------------------
// 实库验收辅助：语句观测、注入故障、独立物理连接读回与锁等待观测
// ---------------------------------------------------------------------------

interface CleanupInstrumentation {
  /** 代理后的 DataSource：删除语句仍由真实驱动执行，只观测/按序注入故障 */
  readonly dataSource: DataSource;
  readonly statements: string[];
  /** 已真正执行的 DELETE；`affectedRows` 来自驱动返回 */
  readonly deletes: Array<{ readonly sql: string; readonly affectedRows: number }>;
  readonly commitCalls: () => number;
  readonly rollbackCalls: () => number;
  /** 清理事务实际使用的物理连接；首次查询时从服务端读取 */
  readonly connectionId: () => string | null;
}

/**
 * 在真实 DataSource 外包一层观测代理：
 * - 记录每条 SQL、已执行的 DELETE 及其影响行数；
 * - `failOnDeleteOrdinal` 在指定序号的 DELETE 真正下发前抛错，其余语句原样执行；
 * - `beforeDelete` 在 DELETE 下发前提供时序屏障，用于并发用例显式交接。
 *
 * 不改变清理实现，也不替换驱动；代理只用于验收观测。
 */
const instrumentCleanupDataSource = (
  source: DataSource,
  options: {
    readonly failOnDeleteOrdinal?: number;
    readonly failMessage?: string;
    readonly beforeDelete?: (ordinal: number) => Promise<void>;
  } = {},
): CleanupInstrumentation => {
  const statements: string[] = [];
  const deletes: Array<{ sql: string; affectedRows: number }> = [];
  let commitCalls = 0;
  let rollbackCalls = 0;
  let deleteOrdinal = 0;
  let connectionId: string | null = null;

  const wrapManager = (manager: EntityManager): EntityManager =>
    new Proxy(manager, {
      get(target, property) {
        if (property === 'query') {
          return async (sql: string, parameters?: unknown[]): Promise<unknown> => {
            const text = sql.trim().replace(/\s+/g, ' ');
            statements.push(text);
            if (connectionId === null) {
              const rows = await target.query<Array<{ connection_id: number | string }>>(
                'SELECT CONNECTION_ID() AS connection_id',
              );
              connectionId = String(rows[0]?.connection_id ?? '');
            }
            const isDelete = /^DELETE /.test(text);
            if (isDelete) {
              deleteOrdinal += 1;
              if (options.failOnDeleteOrdinal === deleteOrdinal) {
                throw new Error(
                  options.failMessage ?? `注入故障：第 ${deleteOrdinal} 条 DELETE 失败`,
                );
              }
              await options.beforeDelete?.(deleteOrdinal);
            }
            const result = await target.query(sql, parameters);
            if (isDelete) {
              const affectedRows = Number(
                (result as { affectedRows?: number } | undefined)?.affectedRows ?? 0,
              );
              deletes.push({ sql: text, affectedRows });
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  const wrapRunner = (runner: QueryRunner): QueryRunner => {
    let wrappedManager: EntityManager | null = null;
    return new Proxy(runner, {
      get(target, property) {
        if (property === 'manager') {
          wrappedManager ??= wrapManager(target.manager);
          return wrappedManager;
        }
        if (property === 'commitTransaction') {
          return async (): Promise<void> => {
            commitCalls += 1;
            await target.commitTransaction();
          };
        }
        if (property === 'rollbackTransaction') {
          return async (): Promise<void> => {
            rollbackCalls += 1;
            await target.rollbackTransaction();
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  const dataSource = new Proxy(source, {
    get(target, property) {
      if (property === 'createQueryRunner') {
        return (...args: Parameters<DataSource['createQueryRunner']>): QueryRunner =>
          wrapRunner(target.createQueryRunner(...args));
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return {
    dataSource,
    statements,
    deletes,
    commitCalls: () => commitCalls,
    rollbackCalls: () => rollbackCalls,
    connectionId: () => connectionId,
  };
};

const readConnectionId = async (target: DataSource): Promise<string> => {
  const rows = await target.query<Array<{ connection_id: number | string }>>(
    'SELECT CONNECTION_ID() AS connection_id',
  );
  return String(rows[0]?.connection_id ?? '');
};

/**
 * 等待指定连接进入服务端锁等待状态。
 *
 * 判定依据是 `information_schema.INNODB_TRX.trx_state = 'LOCK WAIT'` 这一可观测事实，
 * 不是固定延时；有界等待后仍未观测到就明确失败，避免用睡眠时间推断锁行为。
 */
const waitForLockWait = async (
  connectionId: string,
  queryFn: (sql: string, parameters?: unknown[]) => Promise<Array<Record<string, unknown>>>,
  timeoutMs = 15_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await queryFn(
      `SELECT COUNT(*) AS total FROM information_schema.INNODB_TRX
        WHERE trx_mysql_thread_id = ? AND trx_state = 'LOCK WAIT'`,
      [Number(connectionId)],
    );
    if (Number(rows[0]?.total ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`未观测到连接 ${connectionId} 进入锁等待，拒绝按固定延时推断并发行为`);
};

/** 专用 schema 名必须是合法标识符，且不能等于主测试库 */
const assertCrossSchemaName = (crossSchema: string, mainDatabase: string): void => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(crossSchema)) {
    throw new Error(`跨 schema 用例拒绝执行：非法 schema 名 ${crossSchema}`);
  }
  if (crossSchema.toLowerCase() === mainDatabase.trim().toLowerCase()) {
    throw new Error(`跨 schema 用例拒绝执行：${CROSS_SCHEMA_ENV} 与主测试库相同`);
  }
};

// ---------------------------------------------------------------------------
// 真实 MySQL 夹具
// ---------------------------------------------------------------------------

const ACCOUNT_ID = 9904991;
const SENTINEL_MODEL_ID = 9904993;

describe('自有夹具登记与受保护清理（失败路径回归）', () => {
  let dataSource: DataSource;
  let database = '';
  let setupAllowed = false;
  let consentOriginal: string | undefined;
  let dbConfig: MigrationDbConfig | null = null;
  const master = new OwnedFixtureLedger(ROUND_TAG);

  const query = async <T = Record<string, unknown>>(
    sql: string,
    parameters?: unknown[],
  ): Promise<T[]> => dataSource.query(sql, parameters);

  /**
   * 独立 DataSource：与清理连接分属不同连接池，读回时必然使用不同物理连接；
   * 调用方必须自行 destroy。
   */
  const openIndependentDataSource = async (): Promise<DataSource> => {
    if (dbConfig === null) {
      throw new Error('实库目标未初始化，不能建立独立读回连接');
    }
    const observer = new DataSource({
      type: 'mysql',
      host: dbConfig.host,
      port: dbConfig.port,
      username: dbConfig.username,
      password: dbConfig.password,
      database: dbConfig.database,
      timezone: dbConfig.timezone,
      charset: dbConfig.charset,
      synchronize: false,
      logging: false,
    });
    await observer.initialize();
    return observer;
  };

  const register = (
    table: ControlledFixtureTable,
    id: number,
    expected: Record<string, unknown>,
  ): void => {
    master.registerCreated(table, id, expected);
  };

  const rowsOf = (ids: readonly number[]): OwnedFixtureRow[] =>
    master.list().filter((row) => ids.includes(Number(row.key.id)));

  const cleanup = async (ids: readonly number[], guards: ReferenceGuard[] = []): Promise<void> => {
    await runOwnedFixtureCleanup({
      dataSource,
      expectedDatabase: database,
      rows: rowsOf(ids),
      referenceGuards: guards,
    });
  };

  const rowExists = async (row: OwnedFixtureRow): Promise<boolean> => {
    const columns = Object.keys(row.key);
    const conditions = columns.map((column) => `\`${column}\` = ?`).join(' AND ');
    const result = await query<{ total: number | string }>(
      `SELECT COUNT(*) AS total FROM \`${row.table}\` WHERE ${conditions}`,
      columns.map((column) => row.key[column]),
    );
    return Number(result[0]?.total ?? 0) > 0;
  };

  beforeAll(async () => {
    consentOriginal = process.env[CONSENT_ENV];
    // 未显式请求实库时只运行 SQL 替身回归，不读取任何环境文件、不建立连接。
    if (!TARGET) return;
    assertPhysicalCleanupConsent();
    const config = loadExplicitEnvConfig(TARGET.configFile, TARGET.database);
    dbConfig = config;
    dataSource = new DataSource({
      type: 'mysql',
      host: config.host,
      port: config.port,
      username: config.username,
      password: config.password,
      database: config.database,
      timezone: config.timezone,
      charset: config.charset,
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();
    const [actual] = (await dataSource.query(
      'SELECT DATABASE() AS db, @@server_uuid AS server_uuid',
    )) as unknown as Array<{ db: string; server_uuid: string }>;
    assertOwnedFixtureActualTarget(TARGET, {
      database: actual.db,
      serverUuid: actual.server_uuid,
    });
    const gate = await prepareFixtureSetup(dataSource, ROUND_TAG, config.database);
    database = gate.database;
    setupAllowed = true;

    // 保活资源：本轮清理不得触及，用于验证「其他数据不变」
    await assertFixtureIdsAvailable(dataSource, 'base_user_account', [ACCOUNT_ID], ROUND_TAG);
    await assertFixtureIdsAvailable(dataSource, 'equipment_model', [SENTINEL_MODEL_ID], ROUND_TAG);
    await query(
      `INSERT INTO base_user_account (id, login_name, login_password, status)
       VALUES (${ACCOUNT_ID}, 'p4_owned_fixture_9904991', 'p4-fixture', 'ACTIVE')`,
    );
    register('base_user_account', ACCOUNT_ID, {
      login_name: 'p4_owned_fixture_9904991',
      status: 'ACTIVE',
    });
    await query(
      `INSERT INTO equipment_model (id, model_code, model_name, enabled)
       VALUES (${SENTINEL_MODEL_ID}, 'P4-SENTINEL', 'P4 保活机型', 1)`,
    );
    register('equipment_model', SENTINEL_MODEL_ID, {
      model_code: 'P4-SENTINEL',
      model_name: 'P4 保活机型',
      enabled: 1,
    });
  });

  afterAll(async () => {
    try {
      await finalizeFixtureTeardown({
        steps: [
          {
            label: `清理夹具（目标库 ${database || '(未确认)'}）`,
            run: async () => {
              if (!setupAllowed) return;
              // 先移除本轮为验收新建的测试专用表：它们带真实外键，残留会阻塞登记行回收
              const crossSchema = (process.env[CROSS_SCHEMA_ENV] ?? '').trim();
              if (crossSchema.length > 0) {
                try {
                  assertCrossSchemaName(crossSchema, database);
                  await query(`DROP TABLE IF EXISTS \`${crossSchema}\`.\`e2e_s4_cross_ref\``);
                } catch {
                  // 名称不合法时不触碰其他 schema；专用表由授权操作另行收尾
                }
              }
              for (const table of [
                'e2e_s4_composite_ref',
                'e2e_s4_cross_ref',
                'e2e_s4_concurrent_ref',
              ]) {
                await query(`DROP TABLE IF EXISTS \`${table}\``);
              }
              // 只清理仍存在的登记行；未登记的残留一律不推测删除
              const existing: OwnedFixtureRow[] = [];
              for (const row of master.list()) {
                if (await rowExists(row)) existing.push(row);
              }
              await runOwnedFixtureCleanup({
                dataSource,
                expectedDatabase: database,
                rows: existing,
              });
            },
          },
          {
            label: '核对夹具残留',
            run: async () => {
              if (!setupAllowed) return;
              const residue = await assertRegisteredRowsAbsent(
                dataSource,
                master.list(),
                master.pendingRows(),
              );
              if (residue.length > 0) {
                throw new Error(`本轮登记资源仍存在：${residue.join('；')}`);
              }
            },
          },
          {
            label: '关闭数据库连接',
            run: async () => {
              if (dataSource?.isInitialized) {
                await dataSource.destroy();
              }
            },
          },
        ],
      });
    } finally {
      if (consentOriginal === undefined) {
        delete process.env[CONSENT_ENV];
      } else {
        process.env[CONSENT_ENV] = consentOriginal;
      }
    }
  });

  describe('拒绝路径与调用顺序（SQL 替身）', () => {
    useFakeAllowedDatabase();
    it('缺少显式许可：清理入口自身拒绝，零 DELETE', async () => {
      process.env[CONSENT_ENV] = '';
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: { id: 1, model_code: 'P4-CODE', model_name: 'x', enabled: 1 },
          },
        ],
      });
      try {
        await expect(
          prepareFixtureSetup(harness.dataSource, ROUND_TAG, 'lithography_e2e'),
        ).rejects.toThrow(new RegExp(CONSENT_ENV));
        await expect(
          runOwnedFixtureCleanup({
            dataSource: harness.dataSource,
            rows: [
              singleRow('equipment_model', 1, {
                model_code: 'P4-CODE',
                model_name: 'x',
                enabled: 1,
              }),
            ],
          }),
        ).rejects.toThrow(new RegExp(CONSENT_ENV));
        expect(harness.deleteCalls).toHaveLength(0);
        expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      } finally {
        process.env[CONSENT_ENV] = '1';
      }
    });

    it('非白名单库：拒绝，零 DELETE', async () => {
      const harness = createFakeDataSource({
        configuredDatabase: 'lithography_drill',
        actualDatabase: 'lithography_drill',
        rows: [
          {
            table: 'equipment_model',
            values: { id: 1, model_code: 'P4-CODE', model_name: 'x', enabled: 1 },
          },
        ],
      });
      await expect(
        prepareFixtureSetup(harness.dataSource, ROUND_TAG, 'lithography_drill'),
      ).rejects.toThrow(/不在允许的 E2E 库白名单/);
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            singleRow('equipment_model', 1, { model_code: 'P4-CODE', model_name: 'x', enabled: 1 }),
          ],
        }),
      ).rejects.toThrow(/不在允许的 E2E 库白名单/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('声明库与实际库不一致：拒绝，零 DELETE', async () => {
      const allowedOriginal = process.env[ALLOWED_ENV];
      process.env[ALLOWED_ENV] = 'lithography_e2e,lithography_e2e_shadow';
      const harness = createFakeDataSource({
        configuredDatabase: 'lithography_e2e',
        actualDatabase: 'lithography_e2e_shadow',
        rows: [
          {
            table: 'equipment_model',
            values: { id: 1, model_code: 'P4-CODE', model_name: 'x', enabled: 1 },
          },
        ],
      });
      try {
        await expect(
          runOwnedFixtureCleanup({
            dataSource: harness.dataSource,
            expectedDatabase: 'lithography_e2e',
            rows: [
              singleRow('equipment_model', 1, {
                model_code: 'P4-CODE',
                model_name: 'x',
                enabled: 1,
              }),
            ],
          }),
        ).rejects.toThrow(/不一致/);
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        if (allowedOriginal === undefined) {
          delete process.env[ALLOWED_ENV];
        } else {
          process.env[ALLOWED_ENV] = allowedOriginal;
        }
      }
    });

    it('删除连接自身核验 DATABASE() 且发生在任何 DELETE 之前', async () => {
      const harness = createFakeDataSource({
        configuredDatabase: 'lithography_e2e',
        actualDatabase: 'lithography_e2e',
        rows: [
          {
            table: 'equipment_model',
            values: { id: 1, model_code: 'P4-CODE', model_name: 'x', enabled: 1 },
          },
        ],
      });
      await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: [
          singleRow('equipment_model', 1, { model_code: 'P4-CODE', model_name: 'x', enabled: 1 }),
        ],
      });
      const deleteIndex = harness.calls.findIndex((sql) => sql.startsWith('DELETE'));
      const databaseIndexes = harness.calls
        .map((sql, index) => (sql.includes('SELECT DATABASE()') ? index : -1))
        .filter((index) => index >= 0);
      expect(deleteIndex).toBeGreaterThan(-1);
      expect(databaseIndexes.length).toBeGreaterThanOrEqual(1);
      expect(Math.max(...databaseIndexes)).toBeLessThan(deleteIndex);
      expect(harness.calls[deleteIndex]).toContain('`equipment_model`');
    });

    it('空账本：不产生任何 DELETE', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 30, model_name: 'keep', enabled: 1 } }],
      });
      const result = await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: [],
      });
      expect(result).toEqual({ performed: false, deletedRows: 0 });
      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
    });

    it('账本外目标不可登记；未登记同行不删除', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: { id: 11, model_code: 'P4-CODE', model_name: 'mine', enabled: 1 },
          },
          { table: 'equipment_model', values: { id: 22, model_name: 'other', enabled: 1 } },
        ],
      });
      const ledger = new OwnedFixtureLedger(ROUND_TAG);
      expect(() =>
        ledger.register({
          table: 'p4_unknown_table' as ControlledFixtureTable,
          key: { id: 1 },
          expected: { id: 1 },
        }),
      ).toThrow(/未受控/);
      expect(() =>
        ledger.register({
          table: 'maintenance_report_version_attachment',
          key: { version_id: 5 },
          expected: { version_id: 5, attachment_id: 9 },
        }),
      ).toThrow(/主键结构不匹配/);

      ledger.registerCreated('equipment_model', 11, {
        model_code: 'P4-CODE',
        model_name: 'mine',
        enabled: 1,
      });
      await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: ledger.list(),
      });
      expect(harness.deleteCalls).toHaveLength(1);
      expect(harness.deleteCalls[0].params).toEqual([11]);
      expect(harness.deleteCalls.some((call) => call.params.includes(22))).toBe(false);
    });

    it('未登记复合主键子记录：引用闭包拒绝，零 DELETE', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'maintenance_report_version',
            values: {
              id: 501,
              report_id: 400,
              version_no: 1,
              submitted_by_account_id: 900,
              change_kind: 'SUBMIT',
            },
          },
          {
            table: 'maintenance_report_version_attachment',
            values: { version_id: 501, attachment_id: 601, report_id: 400 },
          },
        ],
        referenceTotal: 1,
      });
      // 只登记版本行，不登记复合主键的版本附件
      const row = fixtureRow('maintenance_report_version', 501, {
        report_id: 400,
        version_no: 1,
        submitted_by_account_id: 900,
        change_kind: 'SUBMIT',
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [row],
          referenceGuards: [
            {
              table: 'maintenance_report_version_attachment',
              column: 'version_id',
              ids: [501],
              label: '未登记版本附件',
            },
          ],
        }),
      ).rejects.toThrow(/账本外记录/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('固定 ID 碰撞：创建前拒绝并保留原数据', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 7, model_name: 'existing', enabled: 1 } }],
      });
      await expect(
        assertFixtureIdsAvailable(harness.dataSource, 'equipment_model', [7], ROUND_TAG),
      ).rejects.toThrow(/固定 ID 已被占用/);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
    });

    it('字段变化与 NULL 不匹配：整批零删除', async () => {
      const cases: Array<{
        label: string;
        expected: Record<string, unknown>;
        actual: Record<string, unknown>;
      }> = [
        {
          label: '字段变化',
          expected: { id: 1, model_code: 'P4-CODE', model_name: 'x', note: null },
          actual: { id: 1, model_code: 'P4-CODE', model_name: 'changed', note: null },
        },
        {
          label: '非 NULL 变为 NULL',
          expected: { id: 1, model_code: 'P4-CODE', model_name: 'x', note: 'kept' },
          actual: { id: 1, model_code: 'P4-CODE', model_name: 'x', note: null },
        },
        {
          label: 'NULL 变为非 NULL',
          expected: { id: 1, model_code: 'P4-CODE', model_name: 'x', note: null },
          actual: { id: 1, model_code: 'P4-CODE', model_name: 'x', note: 'leak' },
        },
      ];
      for (const item of cases) {
        const harness = createFakeDataSource({
          rows: [{ table: 'equipment_model', values: item.actual }],
        });
        await expect(
          runOwnedFixtureCleanup({
            dataSource: harness.dataSource,
            rows: [{ table: 'equipment_model', key: { id: 1 }, expected: item.expected }],
          }),
        ).rejects.toThrow(/字段不符/);
        expect(harness.deleteCalls).toHaveLength(0);
      }
    });

    it('额外外部引用：整批零删除', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: { id: 1, model_code: 'P4-CODE', model_name: 'x', enabled: 1 },
          },
        ],
        referenceTotal: 1,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            singleRow('equipment_model', 1, { model_code: 'P4-CODE', model_name: 'x', enabled: 1 }),
          ],
          referenceGuards: [
            { table: 'repair_request', column: 'equipment_model_id', ids: [1], label: '外部引用' },
          ],
        }),
      ).rejects.toThrow(/账本外记录/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('合法字段变化：按明确预期变更后可清理；所有权字段不可改写', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: {
              id: 2,
              model_code: 'P4-M',
              model_name: 'm',
              enabled: 1,
              created_at: '2026-01-01T00:00:00.000Z',
            },
          },
        ],
      });
      const ledger = new OwnedFixtureLedger(ROUND_TAG);
      ledger.registerCreated('equipment_model', 2, {
        model_code: 'P4-M',
        model_name: 'm',
        enabled: 1,
        created_at: '2026-01-01T00:00:00.000Z',
      });

      // 所有权字段必须保持原始预期
      await expect(
        ledger.applyExpectedChange(harness.dataSource.query, 'equipment_model', 2, {
          created_at: '2026-02-01T00:00:00.000Z',
        }),
      ).rejects.toThrow(/所有权字段/);
      await expect(
        ledger.applyExpectedChange(harness.dataSource.query, 'equipment_model', 2, {
          owner_organization_id: 9,
        }),
      ).rejects.toThrow(/不在登记预期内/);
      await expect(
        ledger.applyExpectedChange(harness.dataSource.query, 'equipment_model', 2, {
          id: 3,
        }),
      ).rejects.toThrow(/主键列/);

      // 业务合法停用该机型，只登记该操作确实影响的字段
      harness.setRow('equipment_model', {
        id: 2,
        model_code: 'P4-M',
        model_name: 'm',
        enabled: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      });
      await ledger.applyExpectedChange(harness.dataSource.query, 'equipment_model', 2, {
        enabled: 0,
      });
      await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: ledger.list(),
      });
      expect(harness.deleteCalls).toHaveLength(1);
    });

    it('统一收尾：残留查询、清理与关闭同时失败时全部尝试并保留错误', async () => {
      const attempted: string[] = [];
      const errors = await runTeardownSteps([
        {
          label: '清理夹具',
          run: () => {
            attempted.push('cleanup');
            throw new Error('注入清理失败');
          },
        },
        {
          label: '核对残留',
          run: () => {
            attempted.push('residue');
            throw new Error('注入残留查询失败');
          },
        },
        {
          label: '关闭观测连接',
          run: () => {
            attempted.push('close-observer');
            throw new Error('注入观测连接关闭失败');
          },
        },
        {
          label: '关闭测试模块',
          run: () => {
            attempted.push('close-module');
            throw new Error('注入测试模块关闭失败');
          },
        },
      ]);
      expect(attempted).toEqual(['cleanup', 'residue', 'close-observer', 'close-module']);
      expect(errors).toHaveLength(4);
      await expect(
        finalizeFixtureTeardown({
          primaryError: new Error('主断言失败'),
          steps: [
            { label: '清理夹具', run: () => Promise.reject(new Error('注入清理失败')) },
            { label: '关闭测试模块', run: () => Promise.reject(new Error('注入关闭失败')) },
          ],
        }),
      ).rejects.toThrow(/主断言失败/);
      await expect(
        finalizeFixtureTeardown({
          primaryError: new Error('主断言失败'),
          steps: [
            { label: '清理夹具', run: () => Promise.reject(new Error('注入清理失败')) },
            { label: '关闭测试模块', run: () => Promise.reject(new Error('注入关闭失败')) },
          ],
        }),
      ).rejects.toThrow(/注入清理失败/);
    });
  });

  describe('受控引用环解除（SQL 替身）', () => {
    useFakeAllowedDatabase();

    const RING_REQUEST_ID = 201;
    const RING_INTAKE_ID = 301;
    const RING_RECORD_UUID = 's5it-intake-0301-0000000000000001';
    const RING_FOREIGN_KEYS: readonly FakeForeignKey[] = [
      {
        constraintName: 'fk_repair_request_intake',
        childTable: 'repair_request',
        childColumns: ['intake_id'],
        parentTable: 'repair_request_intake',
        parentColumns: ['id'],
      },
      {
        constraintName: 'fk_repair_request_intake_converted_request',
        childTable: 'repair_request_intake',
        childColumns: ['converted_request_id'],
        parentTable: 'repair_request',
        parentColumns: ['id'],
      },
    ];

    const ringRows = (intakeConvertedRequestId: unknown): FakeRow[] => [
      {
        table: 'repair_request',
        values: {
          id: RING_REQUEST_ID,
          intake_id: RING_INTAKE_ID,
          request_no: 'P4-RING',
          customer_account_id: 11,
          equipment_model_id: 21,
          owner_organization_id: 31,
        },
      },
      {
        table: 'repair_request_intake',
        values: {
          id: RING_INTAKE_ID,
          record_uuid: RING_RECORD_UUID,
          customer_account_id: 11,
          customer_organization_id: 41,
          service_organization_id: 31,
          equipment_model_id: 21,
          analysis_status: 'SUCCEEDED',
          converted_request_id: intakeConvertedRequestId,
        },
      },
    ];

    const ringLedgerRows = (intakeConvertedRequestId: unknown): readonly OwnedFixtureRow[] => [
      singleRow('repair_request', RING_REQUEST_ID, {
        request_no: 'P4-RING',
        customer_account_id: 11,
        equipment_model_id: 21,
        owner_organization_id: 31,
      }),
      singleRow('repair_request_intake', RING_INTAKE_ID, {
        record_uuid: RING_RECORD_UUID,
        customer_account_id: 11,
        customer_organization_id: 41,
        service_organization_id: 31,
        equipment_model_id: 21,
        analysis_status: 'SUCCEEDED',
        converted_request_id: intakeConvertedRequestId,
      }),
    ];

    const ringUnbindPlan: FixtureRingUnbindPlan = {
      table: 'repair_request_intake',
      key: { id: RING_INTAKE_ID },
      column: 'converted_request_id',
      referencedRow: { table: 'repair_request', key: { id: RING_REQUEST_ID } },
    };

    it('已登记且事实完整的双向引用：先解环再按受控顺序删除，事务提交', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      const result = await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: ringLedgerRows(RING_REQUEST_ID),
        ringUnbinds: [ringUnbindPlan],
      });
      expect(result).toEqual({ performed: true, deletedRows: 2 });
      const updateIndex = harness.calls.findIndex((sql) => sql.startsWith('UPDATE'));
      const deleteRequestIndex = harness.calls.findIndex((sql) =>
        sql.startsWith('DELETE FROM `repair_request`'),
      );
      const deleteIntakeIndex = harness.calls.findIndex((sql) =>
        sql.startsWith('DELETE FROM `repair_request_intake`'),
      );
      expect(updateIndex).toBeGreaterThan(-1);
      expect(deleteRequestIndex).toBeGreaterThan(-1);
      expect(deleteIntakeIndex).toBeGreaterThan(-1);
      // 解环 UPDATE 先于两条 DELETE；剩余引用方向要求工单先于 intake 删除
      expect(updateIndex).toBeLessThan(deleteRequestIndex);
      expect(deleteRequestIndex).toBeLessThan(deleteIntakeIndex);
      expect(harness.calls).not.toContain('ROLLBACK');
      // 解环 UPDATE 只触及声明引用列，且带完整条件（主键 + 当前引用值）
      const updateSql = harness.calls[updateIndex];
      expect(updateSql).toContain('UPDATE `repair_request_intake`');
      expect(updateSql).toContain('`converted_request_id` = NULL');
      expect(updateSql).toContain('`converted_request_id` <=> ?');
    });

    it('被引用行不在账本内：解环前置核验拒绝，零写入', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [
            { ...ringUnbindPlan, referencedRow: { table: 'repair_request', key: { id: 999 } } },
          ],
        }),
      ).rejects.toThrow(/解环被引用行未在账本登记/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it.each([
      ['错误声明为同 ID 的账号', 'base_user_account', /解环被引用表不匹配/],
      ['正确声明工单但未登记', 'repair_request', /解环被引用行未在账本登记/],
    ] as const)('实际工单不在账本、同 ID 账号在账本：%s，零写入', async (_, table, error) => {
      const [request, intake] = ringRows(RING_REQUEST_ID);
      const loginName = 'p4-ring-same-id';
      const harness = createFakeDataSource({
        rows: [
          // 工单不反向引用此 intake，避免由另一条入向外键提前拦截。
          { ...request, values: { ...request.values, intake_id: null } },
          intake,
          { table: 'base_user_account', values: { id: RING_REQUEST_ID, login_name: loginName } },
        ],
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            ringLedgerRows(RING_REQUEST_ID)[1],
            singleRow('base_user_account', RING_REQUEST_ID, { login_name: loginName }),
          ],
          ringUnbinds: [
            { ...ringUnbindPlan, referencedRow: { table, key: { id: RING_REQUEST_ID } } },
          ],
        }),
      ).rejects.toThrow(error);
      expect(harness.calls.filter((sql) => /^(UPDATE|DELETE)\b/.test(sql))).toEqual([]);
      expect(harness.calls).toContain('ROLLBACK');
      expect(harness.calls).not.toContain('COMMIT');
    });

    it('解环目标行不在账本内：拒绝，零写入', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [ringLedgerRows(RING_REQUEST_ID)[0]],
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/解环目标行未在账本登记/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('引用字段漂移（当前值不指向计划声明行）：拒绝，零写入', async () => {
      // 行内实际 converted_request_id=999，账本登记事实如实登记 999，
      // 解环计划却声明指向 201 → 前置事实不符，拒绝解环
      const harness = createFakeDataSource({
        rows: ringRows(999),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(999),
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/解环前置事实不符/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('解环 UPDATE 影响行数不符：拒绝并回滚，不进入任何删除', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
        updateAffectedRows: 0,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/解环 UPDATE 未命中唯一登记行/);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
      expect(harness.calls).not.toContain('COMMIT');
    });

    it('解环成功后删除阶段注入失败：整个事务回滚，不提交', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
        failDeleteTable: 'repair_request_intake',
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/注入故障/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(true);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE FROM `repair_request`'))).toBe(
        true,
      );
      expect(harness.calls).toContain('ROLLBACK');
      expect(harness.calls).not.toContain('COMMIT');
      // 替身记录 ROLLBACK 只证明调用顺序；「双向引用与已删除夹具恢复」必须由
      // 实库专项用独立连接读回证明，替身结果不得表述为真实 MySQL 行为。
    });

    it('双向环未提供解环计划：删除顺序失败关闭，零写入', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
        }),
      ).rejects.toThrow(/删除顺序不成立/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('解环列不在受控白名单：拒绝，零写入', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [
            {
              table: 'repair_request',
              key: { id: RING_REQUEST_ID },
              column: 'intake_id',
              referencedRow: { table: 'repair_request_intake', key: { id: RING_INTAKE_ID } },
            },
          ],
        }),
      ).rejects.toThrow(/解环列不在受控白名单/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    // 「全部必要预检通过后才允许首条写入」反例：合法解环计划本身没问题，
    // 但账本里/库里还存在其它未授权引用——拒绝时 UPDATE 与 DELETE 必须均为零，
    // 而不是先发出解环 UPDATE 再靠最终回滚兜底。
    const REPORT_REFERENCE_FOREIGN_KEYS: readonly FakeForeignKey[] = [
      {
        constraintName: 'fk_maintenance_report_request',
        childTable: 'maintenance_report',
        childColumns: ['repair_request_id'],
        parentTable: 'repair_request',
        parentColumns: ['id'],
      },
    ];

    const externalReportRow = (requestId: number): FakeRow => ({
      table: 'maintenance_report',
      values: {
        id: 501,
        repair_request_id: requestId,
        owner_organization_id: 31,
        source_type: 'HISTORICAL_CASE',
      },
    });

    it('合法计划 + 账本外子行引用：拒绝时 UPDATE 与 DELETE 均为零', async () => {
      const harness = createFakeDataSource({
        rows: [...ringRows(RING_REQUEST_ID), externalReportRow(RING_REQUEST_ID)],
        inboundForeignKeys: [...RING_FOREIGN_KEYS, ...REPORT_REFERENCE_FOREIGN_KEYS],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/入向引用存在账本外记录/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
      expect(harness.calls).not.toContain('COMMIT');
    });

    it('合法计划 + 账本外另一条环内引用：拒绝时 UPDATE 与 DELETE 均为零', async () => {
      // 账本外 intake 行同样以 converted_request_id 指向目标工单：
      // 豁免只作用于计划声明的精确边，同表其他行照常按账本外引用拒绝
      const harness = createFakeDataSource({
        rows: [
          ...ringRows(RING_REQUEST_ID),
          {
            table: 'repair_request_intake',
            values: {
              id: 302,
              record_uuid: 's5it-intake-0302-0000000000000001',
              customer_account_id: 11,
              customer_organization_id: 41,
              service_organization_id: 31,
              equipment_model_id: 21,
              analysis_status: 'SUCCEEDED',
              converted_request_id: RING_REQUEST_ID,
            },
          },
        ],
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/入向引用存在账本外记录/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('合法计划 + 调用方引用守卫计数不为零：拒绝时 UPDATE 与 DELETE 均为零', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
        referenceTotal: 1,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          referenceGuards: [
            { table: 'engineer_response', column: 'request_id', ids: [RING_REQUEST_ID] },
          ],
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/引用闭包存在账本外记录/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('合法计划 + 其他账本内引用不符合删除顺序：拒绝时 UPDATE 与 DELETE 均为零', async () => {
      // 构造 child（organization）在受控删除顺序中位于 parent（repair_request）
      // 之后的账本内引用：顺序预检必须拒绝，解环不得先行
      const harness = createFakeDataSource({
        rows: [
          ...ringRows(RING_REQUEST_ID),
          {
            table: 'organization',
            values: { id: RING_REQUEST_ID, organization_code: 'P4-RING-ORG', kind: 'PEER' },
          },
        ],
        inboundForeignKeys: [
          ...RING_FOREIGN_KEYS,
          {
            constraintName: 'fk_fake_organization_request',
            childTable: 'organization',
            childColumns: ['id'],
            parentTable: 'repair_request',
            parentColumns: ['id'],
          },
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            ...ringLedgerRows(RING_REQUEST_ID),
            singleRow('organization', RING_REQUEST_ID, {
              organization_code: 'P4-RING-ORG',
              kind: 'PEER',
            }),
          ],
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/删除顺序不成立/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('解环计划冲突（同目标行列指向不同被引用行）：拒绝时零写入', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [
            ringUnbindPlan,
            { ...ringUnbindPlan, referencedRow: { table: 'repair_request', key: { id: 999 } } },
          ],
        }),
      ).rejects.toThrow(/解环计划冲突/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('解环计划重复（完全相同的两条计划）：拒绝时零写入', async () => {
      const harness = createFakeDataSource({
        rows: ringRows(RING_REQUEST_ID),
        inboundForeignKeys: RING_FOREIGN_KEYS,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          ringUnbinds: [ringUnbindPlan, { ...ringUnbindPlan }],
        }),
      ).rejects.toThrow(/解环计划重复/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('合法计划 + scopeLock + 账本外引用：拒绝时锁行与夹具写入均为零', async () => {
      const harness = createFakeDataSource({
        rows: [
          ...ringRows(RING_REQUEST_ID),
          externalReportRow(RING_REQUEST_ID),
          {
            table: 'local_write_scope_lock',
            values: {
              id: 701,
              installation_id: 'p4-ring-lock-installation',
              organization_id: 31,
              created_at: '2026-12-09 12:00:00.000',
            },
          },
        ],
        inboundForeignKeys: [...RING_FOREIGN_KEYS, ...REPORT_REFERENCE_FOREIGN_KEYS],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: ringLedgerRows(RING_REQUEST_ID),
          referenceGuards: [],
          ringUnbinds: [ringUnbindPlan],
          scopeLock: {
            scope: { installationId: 'p4-ring-lock-installation', organizationId: 31 },
            creation: recordScopeLockCreationFact({ affectedRows: 1, insertId: 701 }),
          },
        }),
      ).rejects.toThrow(/入向引用存在账本外记录/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('合法计划 + 账本外引用 stored_file：拒绝时 UPDATE 与 DELETE 均为零', async () => {
      const harness = createFakeDataSource({
        rows: [
          ...ringRows(RING_REQUEST_ID),
          {
            table: 'stored_file',
            values: {
              file_id: 'p4-ring-file-0000000000000000000000000001',
              uploaded_by_account_id: 11,
              owner_organization_id: 31,
              storage_reference: 'p4/ring.txt',
            },
          },
          {
            table: 'maintenance_report_attachment',
            values: {
              id: 601,
              report_id: 502,
              file_id: 'p4-ring-file-0000000000000000000000000001',
              uploaded_by_account_id: 11,
              storage_reference: 'p4/ring.txt',
              original_filename: 'ring.txt',
            },
          },
        ],
        inboundForeignKeys: [
          ...RING_FOREIGN_KEYS,
          {
            constraintName: 'fk_report_attachment_file',
            childTable: 'maintenance_report_attachment',
            childColumns: ['file_id'],
            parentTable: 'stored_file',
            parentColumns: ['file_id'],
          },
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            ...ringLedgerRows(RING_REQUEST_ID),
            fixtureRow(
              'stored_file',
              { file_id: 'p4-ring-file-0000000000000000000000000001' },
              {
                uploaded_by_account_id: 11,
                owner_organization_id: 31,
                storage_reference: 'p4/ring.txt',
              },
            ),
          ],
          ringUnbinds: [ringUnbindPlan],
        }),
      ).rejects.toThrow(/入向引用存在账本外记录/);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls.some((sql) => sql.startsWith('DELETE'))).toBe(false);
      expect(harness.calls).toContain('ROLLBACK');
    });

    it('无环场景不提供解环计划：不发出任何 UPDATE，既有行为不变', async () => {
      // 单向引用：request.intake_id → intake，intake.converted_request_id 为 NULL。
      // 剩余引用方向要求 repair_request 先于 repair_request_intake 删除。
      const rows: FakeRow[] = [
        {
          table: 'repair_request',
          values: {
            id: RING_REQUEST_ID,
            intake_id: RING_INTAKE_ID,
            request_no: 'P4-ONE-WAY',
            customer_account_id: 11,
            equipment_model_id: 21,
            owner_organization_id: 31,
          },
        },
        {
          table: 'repair_request_intake',
          values: {
            id: RING_INTAKE_ID,
            record_uuid: RING_RECORD_UUID,
            customer_account_id: 11,
            customer_organization_id: 41,
            service_organization_id: 31,
            equipment_model_id: 21,
            analysis_status: 'SUCCEEDED',
            converted_request_id: null,
          },
        },
      ];
      const ledgerRows: readonly OwnedFixtureRow[] = [
        singleRow('repair_request', RING_REQUEST_ID, {
          request_no: 'P4-ONE-WAY',
          customer_account_id: 11,
          equipment_model_id: 21,
          owner_organization_id: 31,
        }),
        singleRow('repair_request_intake', RING_INTAKE_ID, {
          record_uuid: RING_RECORD_UUID,
          customer_account_id: 11,
          customer_organization_id: 41,
          service_organization_id: 31,
          equipment_model_id: 21,
          analysis_status: 'SUCCEEDED',
          converted_request_id: null,
        }),
      ];
      const harness = createFakeDataSource({ rows, inboundForeignKeys: RING_FOREIGN_KEYS });
      const result = await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: ledgerRows,
      });
      expect(result).toEqual({ performed: true, deletedRows: 2 });
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      const deleteRequestIndex = harness.calls.findIndex((sql) =>
        sql.startsWith('DELETE FROM `repair_request`'),
      );
      const deleteIntakeIndex = harness.calls.findIndex((sql) =>
        sql.startsWith('DELETE FROM `repair_request_intake`'),
      );
      expect(deleteRequestIndex).toBeGreaterThan(-1);
      expect(deleteRequestIndex).toBeLessThan(deleteIntakeIndex);
      expect(harness.calls).not.toContain('ROLLBACK');
    });
  });

  describe('归属事实核验（SQL 替身）', () => {
    useFakeAllowedDatabase();

    it('仅主键或缺少归属字段：拒绝登记与清理，零 SQL', async () => {
      const ledger = new OwnedFixtureLedger(`${ROUND_TAG}-EVIDENCE`);
      expect(() => ledger.registerCreated('equipment_model', 71, {})).toThrow(/归属字段/);
      expect(() =>
        ledger.registerCreated('equipment_model', 72, { model_name: 'x', enabled: 1 }),
      ).toThrow(/归属字段/);
      expect(() => ledger.registerCreated('base_user_account', 73, { status: 'ACTIVE' })).toThrow(
        /归属字段/,
      );
      expect(ledger.size).toBe(0);

      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 76, model_name: 'x', enabled: 1 } }],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('equipment_model', 76, { model_name: 'x', enabled: 1 })],
        }),
      ).rejects.toThrow(/归属字段/);
      expect(harness.deleteCalls).toHaveLength(0);
      // 证据校验必须早于连接/事务：直接传 rows 的路径同样零 SQL
      expect(harness.calls).toHaveLength(0);
    });

    it('显式 null 只在表允许的归属列上有效，undefined 视为缺失', () => {
      const ledger = new OwnedFixtureLedger(`${ROUND_TAG}-NULL`);
      expect(() =>
        ledger.registerCreated('repair_request', 78, {
          request_no: 'S1_NULL_OK',
          customer_account_id: 1,
          equipment_model_id: 2,
          owner_organization_id: null,
        }),
      ).not.toThrow();
      // HISTORICAL_CASE 报告按库约束必须 repair_request_id IS NULL：
      // 该列仍是归属锚点，必须显式登记为 null，不能省略
      expect(() =>
        ledger.registerCreated('maintenance_report', 83, {
          owner_organization_id: 1,
          source_type: 'HISTORICAL_CASE',
          repair_request_id: null,
          created_by_account_id: 1,
          maintenance_engineer_account_id: 1,
        }),
      ).not.toThrow();
      expect(() =>
        ledger.registerCreated('maintenance_report', 84, {
          owner_organization_id: 1,
          source_type: 'HISTORICAL_CASE',
          repair_request_id: undefined,
          created_by_account_id: 1,
          maintenance_engineer_account_id: 1,
        }),
      ).toThrow(/undefined/);
      expect(() =>
        ledger.registerCreated('maintenance_report', 79, {
          owner_organization_id: null,
          source_type: 'WORK_ORDER_SUMMARY',
          repair_request_id: 3,
          created_by_account_id: 1,
          maintenance_engineer_account_id: 1,
        }),
      ).toThrow(/不得为空/);
      expect(() =>
        ledger.registerCreated('equipment_model', 80, { model_code: undefined }),
      ).toThrow(/undefined/);
      expect(ledger.size).toBe(2);
    });

    it('同键相同事实幂等；同键不同事实拒绝并保留原登记', () => {
      const ledger = new OwnedFixtureLedger(`${ROUND_TAG}-CONFLICT`);
      ledger.registerCreated('equipment_model', 81, { model_code: 'S1-A', enabled: 1 });
      // 相同事实重复登记保持幂等
      ledger.registerCreated('equipment_model', 81, { model_code: 'S1-A', enabled: 1 });
      expect(ledger.size).toBe(1);

      expect(() =>
        ledger.registerCreated('equipment_model', 81, { model_code: 'S1-B', enabled: 1 }),
      ).toThrow(/登记冲突/);
      expect(ledger.list()).toHaveLength(1);
      expect(ledger.list()[0].expected).toMatchObject({ model_code: 'S1-A', enabled: 1 });
    });

    it('直接传 rows：同键事实冲突拒绝且零 SQL', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 82, model_code: 'S1-R', enabled: 1 } }],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            singleRow('equipment_model', 82, { model_code: 'S1-R', enabled: 1 }),
            singleRow('equipment_model', 82, { model_code: 'S1-R', enabled: 0 }),
          ],
        }),
      ).rejects.toThrow(/登记冲突/);
      expect(harness.calls).toHaveLength(0);
    });

    it('归属锚点不可通过预期变更改写', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 91, model_code: 'S1-KEEP', enabled: 1 } }],
      });
      const ledger = new OwnedFixtureLedger(`${ROUND_TAG}-IMMUTABLE`);
      ledger.registerCreated('equipment_model', 91, { model_code: 'S1-KEEP', enabled: 1 });
      await expect(
        ledger.applyExpectedChange(harness.dataSource.query, 'equipment_model', 91, {
          model_code: 'S1-CHANGED',
        }),
      ).rejects.toThrow(/归属字段/);
      expect(ledger.list()[0].expected).toMatchObject({ model_code: 'S1-KEEP' });
    });

    it('待核验记录证据不足：解析被拒绝且记录仍可追踪', async () => {
      const resolveQuery = jest.fn().mockResolvedValue([{ id: 95 }]);
      const ledger = new OwnedFixtureLedger(`${ROUND_TAG}-PENDING`);
      ledger.registerPending(
        'equipment_model',
        { model_code: 'S1-PENDING' },
        { model_name: 'pending', enabled: 1 },
      );
      await expect(
        ledger.resolvePending(resolveQuery, 'equipment_model', { model_code: 'S1-PENDING' }),
      ).rejects.toThrow(/归属字段/);
      expect(ledger.size).toBe(0);
      expect(ledger.pendingRows()).toHaveLength(1);
    });

    it('待核验自然键命中多行：拒绝解析且不认领任一行', async () => {
      // 替身按 SQL 的 LIMIT 截断，复现真实数据库中「LIMIT 1 只返回一条」的歧义场景
      const ambiguousQuery = jest.fn((sql: string) => {
        const matched = [{ id: 96 }, { id: 97 }];
        const limit = /LIMIT\s+(\d+)/i.exec(sql);
        return Promise.resolve(limit ? matched.slice(0, Number(limit[1])) : matched);
      });
      const ledger = new OwnedFixtureLedger(`${ROUND_TAG}-AMBIGUOUS`);
      ledger.registerPending(
        'equipment_model',
        { model_code: 'S1-DUP' },
        { model_code: 'S1-DUP', model_name: 'dup', enabled: 1 },
      );
      await expect(
        ledger.resolvePending(ambiguousQuery, 'equipment_model', { model_code: 'S1-DUP' }),
      ).rejects.toThrow(/未唯一命中/);
      expect(ledger.size).toBe(0);
      expect(ledger.pendingRows()).toHaveLength(1);
    });
  });

  describe('入向引用预检（SQL 替身）', () => {
    useFakeAllowedDatabase();

    const foreignKey = (config: FakeForeignKey): FakeForeignKey => config;

    /** 拒绝路径的共用断言：零 DELETE、零 UPDATE，且不留 COMMIT */
    const expectNoDestructiveCalls = (harness: FakeHarness): void => {
      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls.some((call) => /^UPDATE /.test(call))).toBe(false);
      expect(harness.calls.some((call) => /^DELETE /.test(call))).toBe(false);
      expect(harness.calls).not.toContain('COMMIT');
    };

    it('调用方遗漏守卫：账本外子行引用目标时拒绝，零 DELETE', async () => {
      const requestRow = singleRow('repair_request', 11, {
        request_no: 'S2-R11',
        customer_account_id: 901,
        equipment_model_id: 902,
        owner_organization_id: null,
      });
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'repair_request',
            values: {
              id: 11,
              request_no: 'S2-R11',
              customer_account_id: 901,
              equipment_model_id: 902,
              owner_organization_id: null,
            },
          },
          {
            table: 'maintenance_report',
            values: { id: 21, repair_request_id: 11, owner_organization_id: null },
          },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_maintenance_report_request',
            childTable: 'maintenance_report',
            childColumns: ['repair_request_id'],
            parentTable: 'repair_request',
            parentColumns: ['id'],
          }),
        ],
      });

      // 未传 referenceGuards：必需核验仍须从目标库外键发现账本外引用
      await expect(
        runOwnedFixtureCleanup({ dataSource: harness.dataSource, rows: [requestRow] }),
      ).rejects.toThrow(/入向引用存在账本外记录.*maintenance_report\(id=21\)/);
      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls.some((call) => call.includes('KEY_COLUMN_USAGE'))).toBe(true);
    });

    it('复合外键整组列匹配：单列相同不算引用，整组相同才拒绝', async () => {
      const versionRow = singleRow('maintenance_report_version', 31, {
        report_id: 41,
        version_no: 1,
        submitted_by_account_id: 903,
        change_kind: 'SUBMIT',
      });
      const metadata = [
        foreignKey({
          constraintName: 'fk_version_attachment_version',
          childTable: 'maintenance_report_version_attachment',
          childColumns: ['version_id', 'report_id'],
          parentTable: 'maintenance_report_version',
          parentColumns: ['id', 'report_id'],
        }),
      ];
      const versionValues = {
        id: 31,
        report_id: 41,
        version_no: 1,
        submitted_by_account_id: 903,
        change_kind: 'SUBMIT',
      };

      // 只有 version_id 相同、report_id 不同：不构成复合引用，正常清理
      const mismatched = createFakeDataSource({
        rows: [
          { table: 'maintenance_report_version', values: versionValues },
          {
            table: 'maintenance_report_version_attachment',
            values: { version_id: 31, attachment_id: 51, report_id: 999 },
          },
        ],
        inboundForeignKeys: metadata,
      });
      const matched = await runOwnedFixtureCleanup({
        dataSource: mismatched.dataSource,
        rows: [versionRow],
      });
      expect(matched.deletedRows).toBe(1);
      expect(mismatched.deleteCalls).toHaveLength(1);

      // 整组列相同：账本外子行成立，拒绝且零 DELETE
      const exact = createFakeDataSource({
        rows: [
          { table: 'maintenance_report_version', values: versionValues },
          {
            table: 'maintenance_report_version_attachment',
            values: { version_id: 31, attachment_id: 51, report_id: 41 },
          },
        ],
        inboundForeignKeys: metadata,
      });
      await expect(
        runOwnedFixtureCleanup({ dataSource: exact.dataSource, rows: [versionRow] }),
      ).rejects.toThrow(/入向引用存在账本外记录/);
      expect(exact.deleteCalls).toHaveLength(0);
    });

    it('正常同库关系：引用方 schema 与已核对目标库一致时仍按闭包清理', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 91, model_code: 'S3-SAME', enabled: 1 } }],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_report_model',
            childSchema: FAKE_DATABASE,
            childTable: 'maintenance_report',
            childColumns: ['equipment_model_id'],
            parentTable: 'equipment_model',
            parentColumns: ['id'],
          }),
        ],
      });
      const result = await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: [singleRow('equipment_model', 91, { model_code: 'S3-SAME', enabled: 1 })],
      });
      expect(result.deletedRows).toBe(1);
      expect(harness.deleteCalls).toHaveLength(1);
    });

    it('跨库同名子表：引用方属其他 schema 时整批拒绝，不查询当前库同名表', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'maintenance_report_step',
            values: { id: 61, report_id: 41, step_no: 1 },
          },
          // 当前库同名表内的无关行：旧实现会把它当引用方表查询并据此放行
          { table: 'maintenance_report_step', values: { id: 62, step_ref: 999 } },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_cross_db_step',
            childSchema: 'other_e2e',
            childTable: 'maintenance_report_step',
            childColumns: ['step_ref'],
            parentTable: 'maintenance_report_step',
            parentColumns: ['id'],
          }),
        ],
      });

      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('maintenance_report_step', 61, { report_id: 41, step_no: 1 })],
        }),
      ).rejects.toThrow(/其他 schema/);
      expectNoDestructiveCalls(harness);
      expect(
        harness.calls.some((call) =>
          /^SELECT \* FROM `maintenance_report_step` WHERE `step_ref`/.test(call),
        ),
      ).toBe(false);
    });

    it('跨 schema 同名子表与同名约束：保持分组边界，不以合并后的列组放行', async () => {
      const harness = createFakeDataSource({
        rows: [
          { table: 'equipment_model', values: { id: 93, model_code: 'S3-MERGE', enabled: 1 } },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_same_name',
            childSchema: FAKE_DATABASE,
            childTable: 'maintenance_report',
            childColumns: ['equipment_model_id'],
            parentTable: 'equipment_model',
            parentColumns: ['id'],
          }),
          foreignKey({
            constraintName: 'fk_same_name',
            childSchema: 'other_e2e',
            childTable: 'maintenance_report',
            childColumns: ['other_model_id'],
            parentTable: 'equipment_model',
            parentColumns: ['id'],
          }),
        ],
      });

      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('equipment_model', 93, { model_code: 'S3-MERGE', enabled: 1 })],
        }),
      ).rejects.toThrow(/其他 schema/);
      expectNoDestructiveCalls(harness);
    });

    it('缺少引用方 schema：不默认为同库，失败关闭且零写入', async () => {
      const harness = createFakeDataSource({
        rows: [
          { table: 'equipment_model', values: { id: 92, model_code: 'S3-NOSCHEMA', enabled: 1 } },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_missing_schema',
            childSchema: null,
            childTable: 'maintenance_report',
            childColumns: ['equipment_model_id'],
            parentTable: 'equipment_model',
            parentColumns: ['id'],
          }),
        ],
      });

      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('equipment_model', 92, { model_code: 'S3-NOSCHEMA', enabled: 1 })],
        }),
      ).rejects.toThrow(/元数据不完整/);
      expectNoDestructiveCalls(harness);
    });

    it('元数据读取失败：拒绝清理，零 DELETE', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'equipment_model', values: { id: 81, model_code: 'S2-META', enabled: 1 } }],
        failInboundMetadata: true,
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('equipment_model', 81, { model_code: 'S2-META', enabled: 1 })],
        }),
      ).rejects.toThrow(/元数据读取失败/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('不支持的删除规则：即使没有子行也在写入前拒绝', async () => {
      const harness = createFakeDataSource({
        rows: [
          { table: 'equipment_model', values: { id: 82, model_code: 'S2-CASCADE', enabled: 1 } },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_cascade_model',
            childTable: 'maintenance_report',
            childColumns: ['equipment_model_id'],
            parentTable: 'equipment_model',
            parentColumns: ['id'],
            deleteRule: 'CASCADE',
          }),
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('equipment_model', 82, { model_code: 'S2-CASCADE', enabled: 1 })],
        }),
      ).rejects.toThrow(/不支持的入向外键删除规则/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('无法用已锁定行评估关系：失败关闭且零 DELETE', async () => {
      const harness = createFakeDataSource({
        rows: [{ table: 'maintenance_report_step', values: { id: 61, report_id: 41, step_no: 1 } }],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_fault_step',
            childTable: 'maintenance_report_fault',
            childColumns: ['report_id', 'step_code'],
            parentTable: 'maintenance_report_step',
            parentColumns: ['report_id', 'step_code'],
          }),
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('maintenance_report_step', 61, { report_id: 41, step_no: 1 })],
        }),
      ).rejects.toThrow(/无法评估入向外键/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('删除顺序不成立：账本内子行排在父行之后时拒绝', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'maintenance_report_attachment',
            values: {
              id: 51,
              report_id: 41,
              uploaded_by_account_id: 904,
              storage_reference: 's2/attachment.txt',
              original_filename: 'attachment.txt',
            },
          },
          {
            table: 'repair_request',
            values: {
              id: 71,
              request_no: 'S2-R71',
              customer_account_id: 901,
              equipment_model_id: 902,
              owner_organization_id: null,
              maintenance_attachment_id: 51,
            },
          },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_request_attachment',
            childTable: 'repair_request',
            childColumns: ['maintenance_attachment_id'],
            parentTable: 'maintenance_report_attachment',
            parentColumns: ['id'],
          }),
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [
            singleRow('maintenance_report_attachment', 51, {
              report_id: 41,
              uploaded_by_account_id: 904,
              storage_reference: 's2/attachment.txt',
              original_filename: 'attachment.txt',
            }),
            singleRow('repair_request', 71, {
              request_no: 'S2-R71',
              customer_account_id: 901,
              equipment_model_id: 902,
              owner_organization_id: null,
            }),
          ],
        }),
      ).rejects.toThrow(/删除顺序不成立/);
      expect(harness.deleteCalls).toHaveLength(0);
    });

    it('正常闭包：账本内子行先删、父行后删', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'maintenance_report_attachment',
            values: {
              id: 52,
              report_id: 42,
              uploaded_by_account_id: 904,
              storage_reference: 's2/own.txt',
              original_filename: 'own.txt',
            },
          },
          {
            table: 'maintenance_report',
            values: {
              id: 42,
              owner_organization_id: 900,
              source_type: 'WORK_ORDER_SUMMARY',
              repair_request_id: 11,
              created_by_account_id: 905,
              maintenance_engineer_account_id: 905,
            },
          },
        ],
        inboundForeignKeys: [
          foreignKey({
            constraintName: 'fk_attachment_report',
            childTable: 'maintenance_report_attachment',
            childColumns: ['report_id'],
            parentTable: 'maintenance_report',
            parentColumns: ['id'],
          }),
        ],
      });
      const result = await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: [
          singleRow('maintenance_report_attachment', 52, {
            report_id: 42,
            uploaded_by_account_id: 904,
            storage_reference: 's2/own.txt',
            original_filename: 'own.txt',
          }),
          singleRow('maintenance_report', 42, {
            owner_organization_id: 900,
            source_type: 'WORK_ORDER_SUMMARY',
            repair_request_id: 11,
            created_by_account_id: 905,
            maintenance_engineer_account_id: 905,
          }),
        ],
      });
      expect(result.deletedRows).toBe(2);
      expect(harness.deleteCalls).toHaveLength(2);
      expect(harness.deleteCalls[0].sql).toContain('maintenance_report_attachment');
      expect(harness.deleteCalls[1].sql).toContain('`maintenance_report`');
    });

    it('多态审计目标引用：账本外侧写入前拒绝', async () => {
      const harness = createFakeDataSource({
        rows: [
          { table: 'base_user_account', values: { id: 71, login_name: 's2-account' } },
          {
            table: 'management_audit_event',
            values: {
              event_id: 1,
              actor_account_id: 999,
              organization_id: 1,
              target_type: 'ACCOUNT',
              target_id: '71',
            },
          },
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [singleRow('base_user_account', 71, { login_name: 's2-account' })],
        }),
      ).rejects.toThrow(/账本外多态引用/);
      expect(harness.deleteCalls).toHaveLength(0);
    });
  });

  describe('清理事务收尾与故障注入（SQL 替身）', () => {
    useFakeAllowedDatabase();
    const cleanupRows = (): OwnedFixtureRow[] => [
      singleRow('equipment_model', 1, { model_code: 'P4-CODE', model_name: 'x', enabled: 1 }),
    ];
    const fixtureRows = (): FakeRow[] => [
      {
        table: 'equipment_model',
        values: { id: 1, model_code: 'P4-CODE', model_name: 'x', enabled: 1 },
      },
    ];

    const catchCleanupError = async (harness: FakeHarness): Promise<Error> =>
      runOwnedFixtureCleanup({ dataSource: harness.dataSource, rows: cleanupRows() }).then(
        () => {
          throw new Error('预期清理失败，但调用成功了');
        },
        (error: unknown) => error as Error,
      );

    it('事务已活动但 AfterTransactionStart 抛错：仍按驱动实际状态回滚', async () => {
      const harness = createFakeDataSource({ rows: fixtureRows(), failStartAfterActive: true });
      try {
        const error = await catchCleanupError(harness);
        expect(error.message).toContain('清理失败');
        expect(harness.calls).toEqual(expect.arrayContaining(['START TRANSACTION', 'ROLLBACK']));
        expect(harness.calls).not.toContain('DESTROY');
        expect(harness.calls).toContain('RELEASE');
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('rollbackTransaction 抛错：销毁独占连接，不普通归池', async () => {
      const harness = createFakeDataSource({
        rows: fixtureRows(),
        failDeleteTable: 'equipment_model',
        failRollback: true,
      });
      try {
        const error = await catchCleanupError(harness);
        expect(error.message).toContain('回滚失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'DESTROY']),
        );
        expect(harness.calls).not.toContain('RELEASE');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('主流程、回滚与销毁同时失败：各阶段错误均可见', async () => {
      const harness = createFakeDataSource({
        rows: fixtureRows(),
        failDeleteTable: 'equipment_model',
        failRollback: true,
        failDestroy: true,
      });
      try {
        const error = await catchCleanupError(harness);
        expect(error.message).toContain('清理失败');
        expect(error.message).toContain('回滚失败');
        expect(error.message).toContain('销毁独占连接未完成');
        expect(error.message).toContain('注入故障：销毁失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'DESTROY']),
        );
        expect(harness.calls).not.toContain('RELEASE');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('驱动无法安全销毁独占连接时明确报告，且不普通归池', async () => {
      const harness = createFakeDataSource({
        rows: fixtureRows(),
        failDeleteTable: 'equipment_model',
        failRollback: true,
        destroyUnavailable: true,
      });
      try {
        const error = await catchCleanupError(harness);
        expect(error.message).toContain('销毁独占连接未完成');
        expect(error.message).toContain('当前驱动不支持 destroy');
        expect(harness.calls).not.toContain('RELEASE');
        expect(harness.calls).not.toContain('DESTROY');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('正常失败回滚：行为不回退（回滚后释放）', async () => {
      const harness = createFakeDataSource({
        rows: fixtureRows(),
        failDeleteTable: 'equipment_model',
      });
      try {
        const error = await catchCleanupError(harness);
        expect(error.message).toContain('清理失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('正常成功提交：行为不回退（提交后释放）', async () => {
      const harness = createFakeDataSource({ rows: fixtureRows() });
      try {
        const result = await runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: cleanupRows(),
        });
        expect(result).toEqual({ performed: true, deletedRows: 1 });
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'COMMIT', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
        expect(harness.deleteCalls).toHaveLength(1);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('提交成功但释放失败：明确失败，不宣称资源释放成功', async () => {
      const harness = createFakeDataSource({ rows: fixtureRows(), failRelease: true });
      try {
        const error = await catchCleanupError(harness);
        expect(error.message).toContain('关闭清理连接失败');
        expect(error.message).toContain('注入故障：释放失败');
        // 提交已生效：删除确实发生，但收尾失败必须向调用方暴露
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'COMMIT', 'RELEASE']),
        );
        expect(harness.deleteCalls).toHaveLength(1);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });
  });

  describe('首次登记不依赖回读（SQL 替身）', () => {
    useFakeAllowedDatabase();
    it('创建成功后回读抛错：已知 ID 与事实仍在账本', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: { id: 41, model_code: 'P4-DIRECT', model_name: 'P4 直登机型', enabled: 1 },
          },
        ],
        failSelect: true,
      });
      const ledger = new OwnedFixtureLedger(ROUND_TAG);
      try {
        ledger.registerCreated('equipment_model', 41, {
          model_code: 'P4-DIRECT',
          model_name: 'P4 直登机型',
          enabled: 1,
        });
        await expect(
          ledger.verifyRegistered(harness.dataSource.query, 'equipment_model', 41),
        ).rejects.toThrow(/回读 SELECT 失败/);
        // 回读失败不得抹掉已提交资源的登记事实
        expect(ledger.has('equipment_model', 41)).toBe(true);
        const residue = await assertRegisteredRowsAbsent(
          harness.dataSource,
          ledger.list(),
          ledger.pendingRows(),
        );
        expect(residue).toEqual(['equipment_model(id=41)']);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('回读发现字段漂移：拒绝清理，原预期不变', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: { id: 42, model_code: 'P4-DRIFT', model_name: '被外部改写', enabled: 1 },
          },
        ],
      });
      const ledger = new OwnedFixtureLedger(ROUND_TAG);
      try {
        ledger.registerCreated('equipment_model', 42, {
          model_code: 'P4-DRIFT',
          model_name: '登记时名称',
          enabled: 1,
        });
        await expect(
          runOwnedFixtureCleanup({
            dataSource: harness.dataSource,
            expectedDatabase: 'lithography_e2e',
            rows: ledger.list(),
          }),
        ).rejects.toThrow(/字段不符/);
        expect(harness.deleteCalls).toHaveLength(0);
        // 原始归属与预期不被回读结果覆盖
        expect(ledger.list()[0]?.expected.model_name).toBe('登记时名称');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('并发部分成功：成功资源已登记，全部分支结束后才收尾', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'equipment_model',
            values: { id: 51, model_code: 'P4-PARTIAL-51', model_name: '成功分支', enabled: 1 },
          },
          {
            table: 'equipment_model',
            values: { id: 52, model_code: 'P4-PARTIAL-52', model_name: '失败分支', enabled: 1 },
          },
        ],
      });
      const ledger = new OwnedFixtureLedger(ROUND_TAG);
      try {
        const settled = await Promise.allSettled([
          Promise.resolve().then(() => {
            ledger.registerCreated('equipment_model', 51, {
              model_code: 'P4-PARTIAL-51',
              model_name: '成功分支',
              enabled: 1,
            });
          }),
          Promise.resolve().then(() => {
            throw new Error('注入另一分支失败');
          }),
        ]);
        expect(settled.map((item) => item.status)).toEqual(['fulfilled', 'rejected']);
        // 各分支各自登记，不等待另一分支成功
        expect(ledger.has('equipment_model', 51)).toBe(true);
        expect(ledger.has('equipment_model', 52)).toBe(false);
        // 全部分支结束（allSettled）后才收尾，且只删除成功分支
        await runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          expectedDatabase: 'lithography_e2e',
          rows: ledger.list(),
        });
        expect(harness.deleteCalls.map((call) => call.params)).toEqual([[51]]);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('残留核对包含已登记但回读失败的目标，不能返回假零残留', async () => {
      const harness = createFakeDataSource({
        rows: [
          {
            table: 'maintenance_report_alarm',
            values: { id: 61, report_id: 62, alarm_index: 1 },
          },
        ],
        failSelect: true,
      });
      const ledger = new OwnedFixtureLedger(ROUND_TAG);
      try {
        ledger.registerPending(
          'maintenance_report_alarm',
          { report_id: 62, alarm_index: 1 },
          { report_id: 62, alarm_index: 1, alarm_code: 'ALM-P4' },
        );
        await expect(
          ledger.resolvePending(harness.dataSource.query, 'maintenance_report_alarm', {
            report_id: 62,
            alarm_index: 1,
          }),
        ).rejects.toThrow(/回读 SELECT 失败/);
        // 解析失败后条目仍留在待核验集合
        expect(ledger.pendingRows()).toHaveLength(1);
        const residue = await assertRegisteredRowsAbsent(
          harness.dataSource,
          ledger.list(),
          ledger.pendingRows(),
        );
        expect(residue).toEqual(['待核验 maintenance_report_alarm(report_id=62, alarm_index=1)']);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });
  });

  describe('恢复路径受保护事务收尾（SQL 替身）', () => {
    useFakeAllowedDatabase();
    const label = '安装设置恢复';

    const runGuarded = (
      harness: FakeHarness,
      work: () => Promise<void>,
    ): ReturnType<typeof runGuardedQueryRunnerTransaction> =>
      runGuardedQueryRunnerTransaction({
        createRunner: () => harness.runner,
        label,
        work,
      });

    it('恢复写入失败、回滚成功：错误上报并在回滚后释放', async () => {
      const harness = createFakeDataSource({});
      try {
        const outcome = await runGuarded(harness, () =>
          Promise.reject(new Error('注入恢复写入失败')),
        );
        expect(outcome.committed).toBe(false);
        expect(outcome.errors.join('；')).toContain(`${label}失败`);
        expect(outcome.errors.join('；')).toContain('注入恢复写入失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('恢复写入与回滚均失败：销毁独占连接，不普通归池', async () => {
      const harness = createFakeDataSource({ failRollback: true });
      try {
        const outcome = await runGuarded(harness, () =>
          Promise.reject(new Error('注入恢复写入失败')),
        );
        expect(outcome.committed).toBe(false);
        expect(outcome.errors.join('；')).toContain(`${label}失败`);
        expect(outcome.errors.join('；')).toContain(`${label}回滚失败`);
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'DESTROY']),
        );
        expect(harness.calls).not.toContain('RELEASE');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('回滚与销毁均失败：各阶段错误完整保留', async () => {
      const harness = createFakeDataSource({ failRollback: true, failDestroy: true });
      try {
        const outcome = await runGuarded(harness, () =>
          Promise.reject(new Error('注入恢复写入失败')),
        );
        const message = outcome.errors.join('；');
        expect(message).toContain(`${label}失败`);
        expect(message).toContain(`${label}回滚失败`);
        expect(message).toContain(`${label}回滚后销毁独占连接未完成`);
        expect(message).toContain('注入故障：销毁失败');
        expect(harness.calls).not.toContain('RELEASE');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('事务启动后事件抛错：仍依据活动状态收尾', async () => {
      const harness = createFakeDataSource({ failStartAfterActive: true });
      let workRan = false;
      try {
        const outcome = await runGuarded(harness, () => {
          workRan = true;
          return Promise.resolve();
        });
        expect(workRan).toBe(false);
        expect(outcome.committed).toBe(false);
        expect(outcome.errors.join('；')).toContain(`${label}失败`);
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('提交成功、释放失败：明确报告失败', async () => {
      const harness = createFakeDataSource({ failRelease: true });
      try {
        const outcome = await runGuarded(harness, () => Promise.resolve());
        expect(outcome.committed).toBe(true);
        expect(outcome.errors.join('；')).toContain(`${label}释放失败`);
        expect(outcome.errors.join('；')).toContain('注入故障：释放失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'COMMIT', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });
  });

  describe('回滚事务模式（专项验收，不提交、不按名称 DELETE）', () => {
    useFakeAllowedDatabase();
    const label = 'D3 专项事务';

    const runRollback = (
      harness: FakeHarness,
      work: () => Promise<void>,
    ): ReturnType<typeof runGuardedQueryRunnerTransaction> =>
      runGuardedQueryRunnerTransaction({
        createRunner: () => harness.runner,
        label,
        outcome: 'rollback',
        work,
      });

    it('写入成功：先 ROLLBACK 再 RELEASE，零 DELETE、零 COMMIT', async () => {
      const harness = createFakeDataSource({});
      try {
        const outcome = await runRollback(harness, () => Promise.resolve());
        expect(outcome.errors).toEqual([]);
        expect(outcome.committed).toBe(false);
        expect(outcome.rolledBack).toBe(true);
        expect(outcome.residualPossible).toBe(false);
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('COMMIT');
        expect(harness.calls).not.toContain('DESTROY');
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('部分成功后写入失败：错误保留并回滚释放，零 DELETE', async () => {
      const harness = createFakeDataSource({});
      try {
        const outcome = await runRollback(harness, () =>
          Promise.reject(new Error('注入第 2 步失败')),
        );
        expect(outcome.committed).toBe(false);
        expect(outcome.rolledBack).toBe(true);
        expect(outcome.errors.join('；')).toContain(`${label}失败`);
        expect(outcome.errors.join('；')).toContain('注入第 2 步失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('事务启动后事件失败：按实际活动状态回滚释放', async () => {
      const harness = createFakeDataSource({ failStartAfterActive: true });
      let workRan = false;
      try {
        const outcome = await runRollback(harness, () => {
          workRan = true;
          return Promise.resolve();
        });
        expect(workRan).toBe(false);
        expect(outcome.rolledBack).toBe(true);
        expect(outcome.errors.join('；')).toContain(`${label}失败`);
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('回滚失败：销毁独占连接，不普通归池', async () => {
      const harness = createFakeDataSource({ failRollback: true });
      try {
        const outcome = await runRollback(harness, () => Promise.resolve());
        expect(outcome.rolledBack).toBe(false);
        expect(outcome.errors.join('；')).toContain(`${label}回滚失败`);
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'DESTROY']),
        );
        expect(harness.calls).not.toContain('RELEASE');
        expect(outcome.residualPossible).toBe(false);
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('回滚与销毁均失败：保留各阶段错误并标记可能残留', async () => {
      const harness = createFakeDataSource({ failRollback: true, failDestroy: true });
      try {
        const outcome = await runRollback(harness, () => Promise.resolve());
        const message = outcome.errors.join('；');
        expect(message).toContain(`${label}回滚失败`);
        expect(message).toContain(`${label}回滚后销毁独占连接未完成`);
        expect(outcome.residualPossible).toBe(true);
        expect(harness.calls).not.toContain('RELEASE');
        expect(harness.deleteCalls).toHaveLength(0);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });

    it('回滚成功但释放失败：回滚事实保留，关闭错误单独上报', async () => {
      const harness = createFakeDataSource({ failRelease: true });
      try {
        const outcome = await runRollback(harness, () => Promise.resolve());
        expect(outcome.rolledBack).toBe(true);
        expect(outcome.committed).toBe(false);
        expect(outcome.errors.join('；')).toContain(`${label}释放失败`);
        expect(outcome.errors.join('；')).toContain('注入故障：释放失败');
        expect(harness.calls).toEqual(
          expect.arrayContaining(['START TRANSACTION', 'ROLLBACK', 'RELEASE']),
        );
        expect(harness.calls).not.toContain('DESTROY');
        expect(outcome.residualPossible).toBe(false);
      } finally {
        harness.dispose();
        expect(harness.runner.isTransactionActive).toBe(false);
      }
    });
  });

  describeRealDb('真实 MySQL 事务与引用保护', () => {
    it('并发部分成功且后续断言失败：成功资源已登记并完成受保护清理，错误同时保留', async () => {
      const modelId = 9905013;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-PARTIAL', 'P4 部分成功机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-PARTIAL',
        model_name: 'P4 部分成功机型',
        enabled: 1,
      });

      // 成功分支已登记；另一分支失败；随后断言失败。统一收尾必须清理成功资源并保留全部错误
      let teardownMessage = '';
      try {
        await finalizeFixtureTeardown({
          primaryError: new Error('并发另一分支失败：注入'),
          steps: [
            {
              label: '清理夹具',
              run: () => cleanup([modelId]),
            },
            {
              label: '核对残留',
              run: () => {
                throw new Error('注入残留查询失败');
              },
            },
            {
              label: '关闭观测连接',
              run: () => {
                throw new Error('注入观测连接关闭失败');
              },
            },
          ],
        });
      } catch (error) {
        teardownMessage = (error as Error).message;
      }
      expect(teardownMessage).toContain('并发另一分支失败');
      expect(teardownMessage).toContain('注入残留查询失败');
      expect(teardownMessage).toContain('注入观测连接关闭失败');
      expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(0);
    });

    it('正常清理与空账本：本轮资源零残留，保活数据不变', async () => {
      const modelId = 9904992;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-NORMAL', 'P4 正常清理机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-NORMAL',
        model_name: 'P4 正常清理机型',
        enabled: 1,
      });

      const sentinelBefore = await query('SELECT * FROM equipment_model WHERE id = ?', [
        SENTINEL_MODEL_ID,
      ]);

      await cleanup([modelId]);
      const residue = await query('SELECT id FROM equipment_model WHERE id = ?', [modelId]);
      expect(residue).toHaveLength(0);

      // 空账本直接 no-op，不产生任何删除
      const emptyResult = await runOwnedFixtureCleanup({
        dataSource,
        expectedDatabase: database,
        rows: [],
      });
      expect(emptyResult).toEqual({ performed: false, deletedRows: 0 });

      const sentinelAfter = await query('SELECT * FROM equipment_model WHERE id = ?', [
        SENTINEL_MODEL_ID,
      ]);
      expect(sentinelAfter).toEqual(sentinelBefore);
    });

    it('外部改写账号、组织归属或机型：拒绝清理且原数据保留', async () => {
      const modelId = 9905002;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-CHANGED', 'P4 原始名称', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-CHANGED',
        model_name: 'P4 原始名称',
        enabled: 1,
      });

      await query('UPDATE equipment_model SET model_name = ? WHERE id = ?', [
        'P4 外部改写',
        modelId,
      ]);
      await expect(cleanup([modelId])).rejects.toThrow(/字段不符/);
      expect(
        await query('SELECT model_name FROM equipment_model WHERE id = ?', [modelId]),
      ).toHaveLength(1);

      await query('UPDATE equipment_model SET model_name = ? WHERE id = ?', [
        'P4 原始名称',
        modelId,
      ]);
      await cleanup([modelId]);
      expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(0);
    });

    it('合法业务字段变化：按明确预期正常清理', async () => {
      const modelId = 9905014;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-LEGIT', 'P4 合法变更机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-LEGIT',
        model_name: 'P4 合法变更机型',
        enabled: 1,
      });

      await query('UPDATE equipment_model SET enabled = 0 WHERE id = ?', [modelId]);
      await master.applyExpectedChange(query, 'equipment_model', modelId, { enabled: 0 });
      await cleanup([modelId]);
      expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(0);
    });

    it('外部引用：整批零删除；解除引用后方可清理', async () => {
      const modelId = 9905003;
      const requestId = 9905004;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await assertFixtureIdsAvailable(dataSource, 'repair_request', [requestId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-REF', 'P4 引用机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-REF',
        model_name: 'P4 引用机型',
        enabled: 1,
      });
      await query(
        `INSERT INTO repair_request
           (id, request_no, customer_account_id, equipment_model_id, error_code,
            fault_description, content_md)
         VALUES (${requestId}, 'P4_REF_REQUEST', ${ACCOUNT_ID}, ${modelId}, 'E-P4',
                 'P4 外部引用', '# P4 外部引用')`,
      );
      register('repair_request', requestId, {
        request_no: 'P4_REF_REQUEST',
        customer_account_id: ACCOUNT_ID,
        equipment_model_id: modelId,
        owner_organization_id: null,
        error_code: 'E-P4',
        fault_description: 'P4 外部引用',
        content_md: '# P4 外部引用',
      });

      // 本次清理批次只包含机型：引用它的申请行不在删除目标内，属账本外记录，整批拒绝
      await expect(
        cleanup(
          [modelId],
          [
            {
              table: 'repair_request',
              column: 'equipment_model_id',
              ids: [modelId],
              label: '引用闭包',
            },
          ],
        ),
      ).rejects.toThrow(/账本外记录/);
      expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(1);
      expect(await query('SELECT id FROM repair_request WHERE id = ?', [requestId])).toHaveLength(
        1,
      );

      // 把引用行一并纳入清理目标后，闭包内无账本外记录，可正常删除
      await cleanup([requestId, modelId]);
      expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(0);
      expect(await query('SELECT id FROM repair_request WHERE id = ?', [requestId])).toHaveLength(
        0,
      );
    });

    it('外部引用在预检阶段拒绝：零 UPDATE、零 DELETE，未进入删除阶段', async () => {
      const firstModelId = 9905010;
      const secondModelId = 9905011;
      const requestId = 9905012;
      for (const modelId of [firstModelId, secondModelId]) {
        await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      }
      await assertFixtureIdsAvailable(dataSource, 'repair_request', [requestId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${firstModelId}, 'P4-PRECHECK-A', 'P4 预检机型 A', 1)`,
      );
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${secondModelId}, 'P4-PRECHECK-B', 'P4 预检机型 B', 1)`,
      );
      register('equipment_model', firstModelId, {
        model_code: 'P4-PRECHECK-A',
        model_name: 'P4 预检机型 A',
        enabled: 1,
      });
      register('equipment_model', secondModelId, {
        model_code: 'P4-PRECHECK-B',
        model_name: 'P4 预检机型 B',
        enabled: 1,
      });
      // 账本外引用：旧行为靠第二笔 DELETE 撞外键才发现；现在必须在预检阶段拒绝
      await query(
        `INSERT INTO repair_request
           (id, request_no, customer_account_id, equipment_model_id, error_code,
            fault_description, content_md)
         VALUES (${requestId}, 'P4_PRECHECK_REQUEST', ${ACCOUNT_ID}, ${secondModelId}, 'E-P4',
                 'P4 预检引用', '# P4 预检引用')`,
      );
      register('repair_request', requestId, {
        request_no: 'P4_PRECHECK_REQUEST',
        customer_account_id: ACCOUNT_ID,
        equipment_model_id: secondModelId,
        owner_organization_id: null,
        error_code: 'E-P4',
        fault_description: 'P4 预检引用',
        content_md: '# P4 预检引用',
      });

      const instrumented = instrumentCleanupDataSource(dataSource);
      await expect(
        runOwnedFixtureCleanup({
          dataSource: instrumented.dataSource,
          expectedDatabase: database,
          rows: rowsOf([firstModelId, secondModelId]),
        }),
      ).rejects.toThrow(/入向引用存在账本外记录/);

      // 预检拒绝：没有任何 DELETE/UPDATE 下发，也没有提交
      expect(instrumented.deletes).toHaveLength(0);
      expect(instrumented.statements.filter((sql) => /^DELETE /.test(sql))).toHaveLength(0);
      expect(instrumented.statements.filter((sql) => /^UPDATE /.test(sql))).toHaveLength(0);
      expect(instrumented.commitCalls()).toBe(0);
      expect(instrumented.rollbackCalls()).toBe(1);

      expect(
        await query('SELECT id FROM equipment_model WHERE id = ?', [firstModelId]),
      ).toHaveLength(1);
      expect(
        await query('SELECT id FROM equipment_model WHERE id = ?', [secondModelId]),
      ).toHaveLength(1);

      // 解除引用后方可按闭包清理
      await cleanup([requestId]);
      await cleanup([firstModelId, secondModelId]);
      expect(
        await query('SELECT id FROM equipment_model WHERE id = ?', [firstModelId]),
      ).toHaveLength(0);
      expect(
        await query('SELECT id FROM equipment_model WHERE id = ?', [secondModelId]),
      ).toHaveLength(0);
    });

    it('第二条 DELETE 注入失败：首条已命中后整批回滚，独立连接读回两行仍在', async () => {
      const firstModelId = 9905015;
      const secondModelId = 9905016;
      for (const modelId of [firstModelId, secondModelId]) {
        await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      }
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${firstModelId}, 'P4-ROLLBACK-A', 'P4 回滚机型 A', 1)`,
      );
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${secondModelId}, 'P4-ROLLBACK-B', 'P4 回滚机型 B', 1)`,
      );
      register('equipment_model', firstModelId, {
        model_code: 'P4-ROLLBACK-A',
        model_name: 'P4 回滚机型 A',
        enabled: 1,
      });
      register('equipment_model', secondModelId, {
        model_code: 'P4-ROLLBACK-B',
        model_name: 'P4 回滚机型 B',
        enabled: 1,
      });

      // 两行都能通过预检：没有外部引用，失败只来自第二轮 DELETE 的注入
      const instrumented = instrumentCleanupDataSource(dataSource, {
        failOnDeleteOrdinal: 2,
        failMessage: '注入故障：第二条 DELETE 失败',
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: instrumented.dataSource,
          expectedDatabase: database,
          rows: rowsOf([firstModelId, secondModelId]),
        }),
      ).rejects.toThrow(/清理失败.*第二条 DELETE 失败/);

      // 第一条 DELETE 已真正命中一行，第二条未下发，事务回滚且没有提交
      expect(instrumented.deletes).toHaveLength(1);
      expect(instrumented.deletes[0].affectedRows).toBe(1);
      expect(instrumented.commitCalls()).toBe(0);
      expect(instrumented.rollbackCalls()).toBe(1);

      const cleanupConnectionId = instrumented.connectionId();
      expect(cleanupConnectionId).not.toBeNull();

      const observer = await openIndependentDataSource();
      try {
        const observerConnectionId = await readConnectionId(observer);
        expect(observerConnectionId).not.toBe(cleanupConnectionId);
        const rows = await observer.query<Array<{ id: number }>>(
          'SELECT id FROM equipment_model WHERE id IN (?, ?)',
          [firstModelId, secondModelId],
        );
        expect(rows).toHaveLength(2);
      } finally {
        await observer.destroy();
      }

      // 回滚后数据完整，仍可按正常路径清理
      await cleanup([firstModelId, secondModelId]);
      expect(
        await query('SELECT id FROM equipment_model WHERE id = ?', [firstModelId]),
      ).toHaveLength(0);
      expect(
        await query('SELECT id FROM equipment_model WHERE id = ?', [secondModelId]),
      ).toHaveLength(0);
    });

    it('真实复合外键：单列相同不算引用，整组相同才拒绝且零 DELETE', async () => {
      const organizationId = 9905020;
      const modelId = 9905021;
      const keepRequestId = 9905022;
      const deleteRequestId = 9905023;
      await assertFixtureIdsAvailable(dataSource, 'organization', [organizationId], ROUND_TAG);
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      for (const requestId of [keepRequestId, deleteRequestId]) {
        await assertFixtureIdsAvailable(dataSource, 'repair_request', [requestId], ROUND_TAG);
      }
      await query(
        `INSERT INTO organization (id, organization_code, name, kind, status)
         VALUES (${organizationId}, 'P4-COMPOSITE-ORG', 'P4 复合外键组织', 'CLIENT', 'ACTIVE')`,
      );
      register('organization', organizationId, {
        organization_code: 'P4-COMPOSITE-ORG',
        name: 'P4 复合外键组织',
        kind: 'CLIENT',
        status: 'ACTIVE',
      });
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-COMPOSITE-MODEL', 'P4 复合外键机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-COMPOSITE-MODEL',
        model_name: 'P4 复合外键机型',
        enabled: 1,
      });
      for (const [requestId, requestNo] of [
        [keepRequestId, 'P4_COMPOSITE_KEEP'],
        [deleteRequestId, 'P4_COMPOSITE_DELETE'],
      ] as const) {
        await query(
          `INSERT INTO repair_request
             (id, request_no, customer_account_id, equipment_model_id, owner_organization_id,
              error_code, fault_description, content_md)
           VALUES (${requestId}, '${requestNo}', ${ACCOUNT_ID}, ${modelId}, ${organizationId},
                   'E-P4', 'P4 复合外键引用', '# P4 复合外键引用')`,
        );
        register('repair_request', requestId, {
          request_no: requestNo,
          customer_account_id: ACCOUNT_ID,
          equipment_model_id: modelId,
          owner_organization_id: organizationId,
          error_code: 'E-P4',
          fault_description: 'P4 复合外键引用',
          content_md: '# P4 复合外键引用',
        });
      }

      // 真实复合外键：repair_request 的 (id, owner_organization_id) 唯一键
      await query(
        `CREATE TABLE \`e2e_s4_composite_ref\` (
           \`id\` int NOT NULL,
           \`request_id\` int NOT NULL,
           \`owner_organization_id\` int NOT NULL,
           \`note\` varchar(32) NOT NULL,
           PRIMARY KEY (\`id\`),
           CONSTRAINT \`fk_e2e_s4_composite_ref\`
             FOREIGN KEY (\`request_id\`, \`owner_organization_id\`)
             REFERENCES \`repair_request\` (\`id\`, \`owner_organization_id\`)
             ON DELETE RESTRICT ON UPDATE RESTRICT
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      );
      try {
        await query(
          `INSERT INTO \`e2e_s4_composite_ref\` (id, request_id, owner_organization_id, note)
           VALUES (1, ?, ?, 'composite')`,
          [keepRequestId, organizationId],
        );
        const metadata = await query<{ total: number | string }>(
          `SELECT COUNT(*) AS total FROM information_schema.KEY_COLUMN_USAGE
            WHERE CONSTRAINT_SCHEMA = DATABASE()
              AND CONSTRAINT_NAME = 'fk_e2e_s4_composite_ref'`,
        );
        expect(Number(metadata[0]?.total ?? 0)).toBe(2);

        // 同组织、不同 id：只有组织列相同，不构成整组引用
        await cleanup([deleteRequestId]);
        expect(
          await query('SELECT id FROM repair_request WHERE id = ?', [deleteRequestId]),
        ).toHaveLength(0);

        // 整组列相同：预检拒绝，零 DELETE
        const instrumented = instrumentCleanupDataSource(dataSource);
        await expect(
          runOwnedFixtureCleanup({
            dataSource: instrumented.dataSource,
            expectedDatabase: database,
            rows: rowsOf([keepRequestId]),
          }),
        ).rejects.toThrow(/入向引用存在账本外记录/);
        expect(instrumented.deletes).toHaveLength(0);
        expect(instrumented.statements.filter((sql) => /^UPDATE /.test(sql))).toHaveLength(0);
      } finally {
        await query('DROP TABLE IF EXISTS `e2e_s4_composite_ref`');
      }

      await cleanup([keepRequestId]);
      await cleanup([modelId, organizationId]);
    });

    it('跨 schema 引用：拒绝整批清理，且不查询当前库同名表', async () => {
      const crossSchema = (process.env[CROSS_SCHEMA_ENV] ?? '').trim();
      if (crossSchema.length === 0) {
        throw new Error(`跨 schema 用例缺少 ${CROSS_SCHEMA_ENV}，失败关闭`);
      }
      assertCrossSchemaName(crossSchema, database);
      const schemas = await query<{ total: number | string }>(
        'SELECT COUNT(*) AS total FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
        [crossSchema],
      );
      if (Number(schemas[0]?.total ?? 0) !== 1) {
        throw new Error(`跨 schema 用例拒绝执行：专用 schema ${crossSchema} 不存在`);
      }

      const modelId = 9905030;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-CROSS-SCHEMA', 'P4 跨 schema 机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-CROSS-SCHEMA',
        model_name: 'P4 跨 schema 机型',
        enabled: 1,
      });

      // 当前库同名表：若实现丢掉 schema，就会错误地把它当作实际引用方来查询
      await query(
        `CREATE TABLE \`e2e_s4_cross_ref\` (
           \`id\` int NOT NULL,
           \`model_id\` int NOT NULL,
           PRIMARY KEY (\`id\`)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      );
      await query(`INSERT INTO \`e2e_s4_cross_ref\` (id, model_id) VALUES (1, 999999)`);
      await query(
        `CREATE TABLE \`${crossSchema}\`.\`e2e_s4_cross_ref\` (
           \`id\` int NOT NULL,
           \`model_id\` int NOT NULL,
           PRIMARY KEY (\`id\`),
           CONSTRAINT \`fk_e2e_s4_cross_ref\`
             FOREIGN KEY (\`model_id\`) REFERENCES \`${database}\`.\`equipment_model\` (\`id\`)
             ON DELETE RESTRICT ON UPDATE RESTRICT
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      );
      try {
        await query(
          `INSERT INTO \`${crossSchema}\`.\`e2e_s4_cross_ref\` (id, model_id) VALUES (1, ?)`,
          [modelId],
        );
        // 元数据必须对当前连接可见，否则拒绝继续（不能把不可见当成无引用）
        const metadata = await query<{ total: number | string }>(
          `SELECT COUNT(*) AS total FROM information_schema.KEY_COLUMN_USAGE
            WHERE TABLE_SCHEMA = ? AND CONSTRAINT_NAME = 'fk_e2e_s4_cross_ref'`,
          [crossSchema],
        );
        if (Number(metadata[0]?.total ?? 0) === 0) {
          throw new Error(`跨 schema 外键元数据不可见：${crossSchema}.e2e_s4_cross_ref`);
        }

        const instrumented = instrumentCleanupDataSource(dataSource);
        await expect(
          runOwnedFixtureCleanup({
            dataSource: instrumented.dataSource,
            expectedDatabase: database,
            rows: rowsOf([modelId]),
          }),
        ).rejects.toThrow(/其他 schema/);
        expect(instrumented.deletes).toHaveLength(0);
        expect(instrumented.statements.filter((sql) => /^UPDATE /.test(sql))).toHaveLength(0);
        expect(
          instrumented.statements.some((sql) => /^SELECT \* FROM `e2e_s4_cross_ref`/.test(sql)),
        ).toBe(false);
        expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(
          1,
        );
      } finally {
        await query(`DROP TABLE IF EXISTS \`${crossSchema}\`.\`e2e_s4_cross_ref\``);
        await query('DROP TABLE IF EXISTS `e2e_s4_cross_ref`');
      }

      await cleanup([modelId]);
    });

    it('并发插入：预检锁阻止删除前新增引用，插入在提交后失败', async () => {
      const modelId = 9905040;
      await assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG);
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-CONCURRENT', 'P4 并发机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-CONCURRENT',
        model_name: 'P4 并发机型',
        enabled: 1,
      });
      await query(
        `CREATE TABLE \`e2e_s4_concurrent_ref\` (
           \`id\` int NOT NULL,
           \`model_id\` int NOT NULL,
           PRIMARY KEY (\`id\`),
           CONSTRAINT \`fk_e2e_s4_concurrent_ref\`
             FOREIGN KEY (\`model_id\`) REFERENCES \`equipment_model\` (\`id\`)
             ON DELETE RESTRICT ON UPDATE RESTRICT
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      );

      const observer = await openIndependentDataSource();
      const insertRunner = observer.createQueryRunner();
      let cleanupPromise: ReturnType<typeof runOwnedFixtureCleanup> | null = null;
      let releaseDelete: () => void = () => undefined;
      try {
        await insertRunner.connect();
        const insertConnectionId = String(
          (
            (await insertRunner.query('SELECT CONNECTION_ID() AS connection_id')) as Array<{
              connection_id: number | string;
            }>
          )[0]?.connection_id ?? '',
        );
        expect(insertConnectionId).not.toBe('');

        let signalPrecheck: () => void = () => undefined;
        const precheckReached = new Promise<void>((resolve) => {
          signalPrecheck = resolve;
        });
        const deleteReleased = new Promise<void>((resolve) => {
          releaseDelete = resolve;
        });

        const instrumented = instrumentCleanupDataSource(dataSource, {
          beforeDelete: async (ordinal) => {
            if (ordinal !== 1) return;
            signalPrecheck();
            await deleteReleased;
          },
        });

        cleanupPromise = runOwnedFixtureCleanup({
          dataSource: instrumented.dataSource,
          expectedDatabase: database,
          rows: rowsOf([modelId]),
        });

        // 屏障：预检完成、锁已持有后再让并发插入进入锁等待
        await precheckReached;
        expect(instrumented.deletes).toHaveLength(0);

        const insertSettled = insertRunner
          .query('INSERT INTO `e2e_s4_concurrent_ref` (id, model_id) VALUES (1, ?)', [modelId])
          .then(
            () => null,
            (error: unknown) => error,
          );

        // 只有观测到插入真实进入锁等待后才放行删除
        await waitForLockWait(insertConnectionId, (sql, parameters) => query(sql, parameters));
        releaseDelete();

        const result = await cleanupPromise;
        expect(result.deletedRows).toBe(1);

        const insertError = (await insertSettled) as { errno?: number; sqlMessage?: string } | null;
        expect(insertError).not.toBeNull();
        // 1216 与 1452 同为子行外键校验失败（ER_NO_REFERENCED_ROW / _2）
        expect([1216, 1452]).toContain(insertError?.errno);
        expect(insertError?.sqlMessage ?? '').toMatch(/foreign key constraint/i);

        const residue = await query('SELECT id FROM `e2e_s4_concurrent_ref` WHERE id = 1');
        expect(residue).toHaveLength(0);
        expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(
          0,
        );
      } finally {
        // 断言失败也要放行并收回清理事务，避免挂起连接
        releaseDelete();
        if (cleanupPromise !== null) {
          await cleanupPromise.catch(() => undefined);
        }
        await insertRunner.release();
        await observer.destroy();
        await query('DROP TABLE IF EXISTS `e2e_s4_concurrent_ref`');
        const modelRow = rowsOf([modelId])[0];
        if (modelRow !== undefined && (await rowExists(modelRow))) {
          await cleanup([modelId]);
        }
      }
    });

    it('真实固定 ID 碰撞：拒绝创建并保留原数据', async () => {
      const modelId = 9905006;
      await query(
        `INSERT INTO equipment_model (id, model_code, model_name, enabled)
         VALUES (${modelId}, 'P4-COLLISION', 'P4 碰撞机型', 1)`,
      );
      register('equipment_model', modelId, {
        model_code: 'P4-COLLISION',
        model_name: 'P4 碰撞机型',
        enabled: 1,
      });
      await expect(
        assertFixtureIdsAvailable(dataSource, 'equipment_model', [modelId], ROUND_TAG),
      ).rejects.toThrow(/固定 ID 已被占用/);
      expect(await query('SELECT id FROM equipment_model WHERE id = ?', [modelId])).toHaveLength(1);
      await cleanup([modelId]);
    });
  });

  describe('范围锁行窄范围收尾（SQL 替身）', () => {
    useFakeAllowedDatabase();

    const LOCK_INSTALLATION = '5e9fb387-f37f-11f1-bba7-eeee73efc98d';
    const LOCK_ORG_ID = 9904950;
    const LOCK_ROW_ID = '7';
    const LOCK_SCOPE = { installationId: LOCK_INSTALLATION, organizationId: LOCK_ORG_ID };

    const orgRow = (): OwnedFixtureRow =>
      singleRow('organization', LOCK_ORG_ID, { organization_code: 'P4-LOCK-ORG', kind: 'CLIENT' });

    const lockHarness = (
      overrides: Partial<FakeConfig> & { lockRowId?: string } = {},
    ): FakeHarness =>
      createFakeDataSource({
        configuredDatabase: 'lithography_e2e',
        actualDatabase: 'lithography_e2e',
        rows: [
          {
            table: 'organization',
            values: { id: LOCK_ORG_ID, organization_code: 'P4-LOCK-ORG', kind: 'CLIENT' },
          },
          {
            table: 'local_write_scope_lock',
            values: {
              id: overrides.lockRowId ?? LOCK_ROW_ID,
              installation_id: LOCK_INSTALLATION,
              organization_id: LOCK_ORG_ID,
              created_at: '2026-12-09 13:00:00.000',
            },
          },
        ],
        ...overrides,
      });

    const cleanupWithLock = (harness: FakeHarness): Promise<FixtureCleanupResult> =>
      runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: [orgRow()],
        scopeLock: {
          scope: LOCK_SCOPE,
          creation: recordScopeLockCreationFact({ affectedRows: 1, insertId: LOCK_ROW_ID }),
        },
      });

    it('预检全部通过：锁行是第一条 DELETE，随后夹具行删除并提交', async () => {
      const harness = lockHarness();
      const result = await cleanupWithLock(harness);

      expect(result.performed).toBe(true);
      expect(harness.deleteCalls).toHaveLength(2);
      expect(harness.deleteCalls[0].sql).toContain('`local_write_scope_lock`');
      expect(harness.deleteCalls[0].sql).toContain('`id` = ?');
      expect(harness.deleteCalls[0].sql).toContain('`installation_id` = ?');
      expect(harness.deleteCalls[0].sql).toContain('`organization_id` = ?');
      expect(harness.deleteCalls[0].params).toEqual([LOCK_ROW_ID, LOCK_INSTALLATION, LOCK_ORG_ID]);
      expect(harness.deleteCalls[1].sql).toContain('`organization`');
      expect(harness.calls).toEqual(expect.arrayContaining(['COMMIT']));
      expect(harness.calls).not.toEqual(expect.arrayContaining(['ROLLBACK']));
    });

    it('锁行 ID 与本轮插入不一致（外部写入者）：零 UPDATE、零 DELETE、不提交', async () => {
      const harness = lockHarness({ lockRowId: '9' });
      await expect(cleanupWithLock(harness)).rejects.toThrow(/范围行 ID 与本轮插入不一致/);

      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
      expect(harness.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('夹具存在账本外入向引用：锁行与夹具全部零写入', async () => {
      const harness = lockHarness({
        rows: [
          {
            table: 'organization',
            values: { id: LOCK_ORG_ID, organization_code: 'P4-LOCK-ORG', kind: 'CLIENT' },
          },
          {
            table: 'local_write_scope_lock',
            values: {
              id: LOCK_ROW_ID,
              installation_id: LOCK_INSTALLATION,
              organization_id: LOCK_ORG_ID,
              created_at: '2026-12-09 13:00:00.000',
            },
          },
          {
            table: 'organization_membership',
            values: { id: 1, organization_id: LOCK_ORG_ID, account_id: 2, member_role: 'ENGINEER' },
          },
        ],
        inboundForeignKeys: [
          {
            constraintName: 'fk_test_membership_organization',
            childTable: 'organization_membership',
            childColumns: ['organization_id'],
            parentTable: 'organization',
            parentColumns: ['id'],
          },
        ],
      });
      await expect(cleanupWithLock(harness)).rejects.toThrow(/账本外记录/);

      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('真实外键形态：锁行是公司唯一入向引用，计划豁免后锁行先删、夹具删除并提交', async () => {
      const harness = lockHarness({
        inboundForeignKeys: [
          {
            constraintName: 'fk_local_write_scope_lock_organization',
            childTable: 'local_write_scope_lock',
            childColumns: ['organization_id'],
            parentTable: 'organization',
            parentColumns: ['id'],
          },
        ],
      });
      const result = await cleanupWithLock(harness);

      expect(result.performed).toBe(true);
      expect(harness.deleteCalls.map((call) => call.sql)).toEqual([
        expect.stringContaining('`local_write_scope_lock`'),
        expect.stringContaining('`organization`'),
      ]);
      expect(harness.calls).toEqual(expect.arrayContaining(['COMMIT']));
      expect(harness.calls).not.toEqual(expect.arrayContaining(['ROLLBACK']));
    });

    it('其他安装身份的锁行引用同一公司：仍按账本外引用拒绝（零写）', async () => {
      const harness = lockHarness({
        rows: [
          {
            table: 'organization',
            values: { id: LOCK_ORG_ID, organization_code: 'P4-LOCK-ORG', kind: 'CLIENT' },
          },
          {
            table: 'local_write_scope_lock',
            values: {
              id: LOCK_ROW_ID,
              installation_id: LOCK_INSTALLATION,
              organization_id: LOCK_ORG_ID,
              created_at: '2026-12-09 13:00:00.000',
            },
          },
          {
            table: 'local_write_scope_lock',
            values: {
              id: '8',
              installation_id: '99999999-ffff-11f1-bba7-eeee73efc98d',
              organization_id: LOCK_ORG_ID,
              created_at: '2026-12-09 13:00:00.000',
            },
          },
        ],
        inboundForeignKeys: [
          {
            constraintName: 'fk_local_write_scope_lock_organization',
            childTable: 'local_write_scope_lock',
            childColumns: ['organization_id'],
            parentTable: 'organization',
            parentColumns: ['id'],
          },
        ],
      });
      await expect(cleanupWithLock(harness)).rejects.toThrow(/账本外记录/);

      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('入向外键元数据不可见：全批零写入', async () => {
      const harness = lockHarness({ failInboundMetadata: true });
      await expect(cleanupWithLock(harness)).rejects.toThrow(/入向外键元数据读取失败/);

      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('锁行删除后夹具删除失败：回滚、不提交，原错误可见', async () => {
      const harness = lockHarness({ failDeleteTable: 'organization' });
      await expect(cleanupWithLock(harness)).rejects.toThrow(/注入故障：删除 organization 失败/);

      expect(harness.deleteCalls.map((call) => call.sql)).toEqual([
        expect.stringContaining('`local_write_scope_lock`'),
      ]);
      expect(harness.calls).toEqual(expect.arrayContaining(['ROLLBACK']));
      expect(harness.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('未传入 scopeLock：不发出范围锁语句，既有保护不变', async () => {
      const harness = lockHarness();
      await runOwnedFixtureCleanup({ dataSource: harness.dataSource, rows: [orgRow()] });

      expect(harness.calls.some((sql) => sql.includes('local_write_scope_lock'))).toBe(false);
      expect(harness.deleteCalls).toHaveLength(1);
      expect(harness.calls).toEqual(expect.arrayContaining(['COMMIT']));
    });
  });

  describe('stored_file 纳入受控删除顺序（SQL 替身）', () => {
    useFakeAllowedDatabase();

    const STORED_FILE_ID = '055a9ce2-7c02-4f2a-bd9c-083f59ae3b8c';
    const SELF_ORG_ID = 9904951;
    const ATTACHMENT_ID = 9904425;

    const selfOrgRow = (): OwnedFixtureRow =>
      singleRow('organization', SELF_ORG_ID, { organization_code: 'P4-SELF-ORG', kind: 'CLIENT' });
    const attachmentRow = (): OwnedFixtureRow => ({
      table: 'maintenance_report_attachment',
      key: { id: ATTACHMENT_ID },
      expected: {
        id: ATTACHMENT_ID,
        report_id: 9904416,
        uploaded_by_account_id: 9904402,
        storage_reference: 's5mr/known.txt',
        original_filename: 's5mr-known.txt',
      },
    });
    const storedFileRow = (): OwnedFixtureRow => ({
      table: 'stored_file',
      key: { file_id: STORED_FILE_ID },
      expected: {
        file_id: STORED_FILE_ID,
        uploaded_by_account_id: 9904402,
        owner_organization_id: SELF_ORG_ID,
        storage_reference: 's5mr/known.txt',
      },
    });

    const selfHarness = (storageReference: string = 's5mr/known.txt'): FakeHarness =>
      createFakeDataSource({
        configuredDatabase: 'lithography_e2e',
        actualDatabase: 'lithography_e2e',
        rows: [
          {
            table: 'organization',
            values: { id: SELF_ORG_ID, organization_code: 'P4-SELF-ORG', kind: 'CLIENT' },
          },
          {
            table: 'maintenance_report_attachment',
            values: {
              id: ATTACHMENT_ID,
              report_id: 9904416,
              uploaded_by_account_id: 9904402,
              storage_reference: 's5mr/known.txt',
              original_filename: 's5mr-known.txt',
              file_id: STORED_FILE_ID,
            },
          },
          {
            table: 'stored_file',
            values: {
              file_id: STORED_FILE_ID,
              uploaded_by_account_id: 9904402,
              owner_organization_id: SELF_ORG_ID,
              storage_reference: storageReference,
            },
          },
        ],
        inboundForeignKeys: [
          {
            constraintName: 'fk_attachment_stored_file',
            childTable: 'maintenance_report_attachment',
            childColumns: ['file_id'],
            parentTable: 'stored_file',
            parentColumns: ['file_id'],
          },
          {
            constraintName: 'fk_stored_file_owner_organization',
            childTable: 'stored_file',
            childColumns: ['owner_organization_id'],
            parentTable: 'organization',
            parentColumns: ['id'],
          },
        ],
      });

    it('附件行先删、stored_file 次之、公司最后：全部预检通过并提交', async () => {
      const harness = selfHarness();
      const result = await runOwnedFixtureCleanup({
        dataSource: harness.dataSource,
        rows: [attachmentRow(), storedFileRow(), selfOrgRow()],
      });

      expect(result.performed).toBe(true);
      expect(harness.deleteCalls.map((call) => call.sql)).toEqual([
        expect.stringContaining('`maintenance_report_attachment`'),
        expect.stringContaining('`stored_file`'),
        expect.stringContaining('`organization`'),
      ]);
      expect(harness.calls).toEqual(expect.arrayContaining(['COMMIT']));
      expect(harness.calls).not.toEqual(expect.arrayContaining(['ROLLBACK']));
    });

    it('字符串主键边界：空白、超长、带首尾空白的 file_id 一律登记失败', () => {
      for (const badFileId of ['', '   ', 'a'.repeat(65), ' padded-id ']) {
        const ledger = new OwnedFixtureLedger('S5P2-KEY-BOUNDARY');
        expect(() =>
          ledger.registerCreated(
            'stored_file',
            { file_id: badFileId },
            {
              uploaded_by_account_id: 9904402,
              owner_organization_id: SELF_ORG_ID,
              storage_reference: 's5mr/known.txt',
            },
          ),
        ).toThrow(/主键列/);
      }
    });

    it('归属漂移：stored_file 登记事实与实际行不符 → 整批拒绝且零删除', async () => {
      const drifted = selfHarness('s5c/OTHER.txt');
      await expect(
        runOwnedFixtureCleanup({
          dataSource: drifted.dataSource,
          rows: [attachmentRow(), storedFileRow(), selfOrgRow()],
        }),
      ).rejects.toThrow(/登记资源字段不符/);

      expect(drifted.deleteCalls).toHaveLength(0);
      expect(drifted.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('清理失败诊断：字符串字段不符必须展示两侧真实值（不得误报 unhandled:string）', async () => {
      // 2026-12-09 round6 实库 afterAll 误报根因：比较逻辑（normalizeValue）对字符串
      // 正确判不符，但错误展示把预期 'DRAFT' 与实际 'PENDING_REVIEW' 都渲染成
      // unhandled:string，掩盖了真实差异。回归钉住展示与比较同源。
      const drifted = selfHarness('s5c/OTHER.txt');
      const error: unknown = await runOwnedFixtureCleanup({
        dataSource: drifted.dataSource,
        rows: [attachmentRow(), storedFileRow(), selfOrgRow()],
      }).then(
        () => null,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('登记资源字段不符');
      expect(message).toContain('预期=s5mr/known.txt');
      expect(message).toContain('实际=s5c/OTHER.txt');
      expect(message).not.toContain('unhandled:');

      expect(drifted.deleteCalls).toHaveLength(0);
      expect(drifted.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });

    it('外部引用：未登记附件引用 stored_file → 首条 DELETE 前整批拒绝（零写）', async () => {
      const harness = createFakeDataSource({
        configuredDatabase: 'lithography_e2e',
        actualDatabase: 'lithography_e2e',
        rows: [
          {
            table: 'organization',
            values: { id: SELF_ORG_ID, organization_code: 'P4-SELF-ORG', kind: 'CLIENT' },
          },
          {
            table: 'stored_file',
            values: {
              file_id: STORED_FILE_ID,
              uploaded_by_account_id: 9904402,
              owner_organization_id: SELF_ORG_ID,
              storage_reference: 's5mr/known.txt',
            },
          },
          {
            table: 'maintenance_report_attachment',
            values: {
              id: 9904430,
              report_id: 9904416,
              uploaded_by_account_id: 9904402,
              storage_reference: 's5mr/known.txt',
              original_filename: 's5mr-known.txt',
              file_id: STORED_FILE_ID,
            },
          },
        ],
        inboundForeignKeys: [
          {
            constraintName: 'fk_attachment_stored_file',
            childTable: 'maintenance_report_attachment',
            childColumns: ['file_id'],
            parentTable: 'stored_file',
            parentColumns: ['file_id'],
          },
        ],
      });
      await expect(
        runOwnedFixtureCleanup({
          dataSource: harness.dataSource,
          rows: [storedFileRow(), selfOrgRow()],
        }),
      ).rejects.toThrow(/账本外记录/);

      expect(harness.deleteCalls).toHaveLength(0);
      expect(harness.calls).not.toEqual(expect.arrayContaining(['COMMIT']));
    });
  });
});

// ---------------------------------------------------------------------------
// 离线目标校验回归（无需数据库 / 不依赖 E2E_OWNED_FIXTURE_SPECS）
// ---------------------------------------------------------------------------

describe('自有夹具实库目标参数校验（离线）', () => {
  const baseEnv = (): NodeJS.ProcessEnv => ({
    E2E_OWNED_FIXTURE_SPECS: '1',
    E2E_OWNED_FIXTURE_CONFIG_FILE: '/secure/deploy/e2e-owned.env',
    E2E_OWNED_FIXTURE_TARGET_DB: 'lithography_v13_delivery_dev43',
    E2E_OWNED_FIXTURE_EXPECTED_SERVER_UUID: '909f9587-9fce-11f1-a353-00e0709ef3a9',
    E2E_ALLOWED_DB_NAMES: 'lithography_v13_delivery_dev43',
    E2E_ALLOW_PHYSICAL_CLEANUP: '1',
  });

  it('合法显式配置解析为单一目标', () => {
    expect(resolveOwnedFixtureTarget(baseEnv())).toEqual({
      configFile: '/secure/deploy/e2e-owned.env',
      database: 'lithography_v13_delivery_dev43',
      serverUuid: '909f9587-9fce-11f1-a353-00e0709ef3a9',
    });
  });

  it('缺少显式许可、配置文件、目标库、白名单、实例 UUID 或清理许可时拒绝', () => {
    const cases: Array<[keyof NodeJS.ProcessEnv, RegExp]> = [
      ['E2E_OWNED_FIXTURE_SPECS', /缺少 E2E_OWNED_FIXTURE_SPECS=1/],
      ['E2E_OWNED_FIXTURE_CONFIG_FILE', /缺少 E2E_OWNED_FIXTURE_CONFIG_FILE/],
      ['E2E_OWNED_FIXTURE_TARGET_DB', /缺少 E2E_OWNED_FIXTURE_TARGET_DB/],
      ['E2E_ALLOWED_DB_NAMES', /缺少 E2E_ALLOWED_DB_NAMES/],
      ['E2E_OWNED_FIXTURE_EXPECTED_SERVER_UUID', /缺少 E2E_OWNED_FIXTURE_EXPECTED_SERVER_UUID/],
      ['E2E_ALLOW_PHYSICAL_CLEANUP', /缺少 E2E_ALLOW_PHYSICAL_CLEANUP=1/],
    ];
    for (const [key, message] of cases) {
      const env = baseEnv();
      delete env[key];
      expect(() => resolveOwnedFixtureTarget(env)).toThrow(message);
    }
  });

  it('多目标白名单或目标与白名单不一致时拒绝', () => {
    const multi = baseEnv();
    multi.E2E_ALLOWED_DB_NAMES = 'lithography_v13_delivery_dev43,lithography_e2e';
    expect(() => resolveOwnedFixtureTarget(multi)).toThrow(/单一目标库/);

    const mismatch = baseEnv();
    mismatch.E2E_ALLOWED_DB_NAMES = 'lithography_e2e';
    expect(() => resolveOwnedFixtureTarget(mismatch)).toThrow(/不一致/);
  });

  it('实际 DATABASE() 或实例 UUID 不一致时拒绝，一致时通过', () => {
    const target = resolveOwnedFixtureTarget(baseEnv());
    expect(() =>
      assertOwnedFixtureActualTarget(target, {
        database: 'lithography_e2e',
        serverUuid: target.serverUuid,
      }),
    ).toThrow(/实际 DATABASE\(\)/);
    expect(() =>
      assertOwnedFixtureActualTarget(target, {
        database: target.database,
        serverUuid: '00000000-0000-0000-0000-000000000000',
      }),
    ).toThrow(/实际 server_uuid/);
    expect(() =>
      assertOwnedFixtureActualTarget(target, {
        database: target.database.toUpperCase(),
        serverUuid: target.serverUuid,
      }),
    ).not.toThrow();
  });
});
