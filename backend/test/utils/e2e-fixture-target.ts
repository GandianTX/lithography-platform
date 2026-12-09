// test/utils/e2e-fixture-target.ts

/**
 * 实库夹具目标的隔离校验收口。
 *
 * 共享入口 `prepareFixtureSetup` 只核对清理许可、库名白名单与 `SELECT DATABASE()`，
 * 无法证明连接的是本轮获准的独立实例：同名库可能存在于另一台 MySQL。
 * 本模块在测试侧补充三件事，不改生产代码，也不绕过既有门禁：
 * 1. 显式环境文件入口 `E2E_FIXTURE_ENV_FILE`：未设置时仍用 `env/.env.e2e`；
 *    设置为空白、带首尾空白或含控制字符时直接拒绝，不静默回退共享配置。
 * 2. 实例绑定：配置文件必须声明 `E2E_FIXTURE_EXPECTED_SERVER_UUID`，
 *    连接后同时核对实际 `DATABASE()` 与 `@@server_uuid`，任一不符即失败关闭。
 * 3. 入口统一启动门禁 `runEntryFixtureTargetGate`：各实库入口 beforeAll 与
 *    离线回归共用同一段序列（见函数注释），保证「每条连接写前核验」。
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parse as parseEnvFile } from 'dotenv';
import type { MigrationDbConfig } from '@src/infrastructure/database/incremental-migration';
import type { DataSource } from 'typeorm';

import { prepareFixtureSetup } from './e2e-owned-fixture';

export const FIXTURE_ENV_FILE_ENV = 'E2E_FIXTURE_ENV_FILE';
export const DEFAULT_FIXTURE_ENV_FILE = 'env/.env.e2e';
export const FIXTURE_EXPECTED_SERVER_UUID_ENV = 'E2E_FIXTURE_EXPECTED_SERVER_UUID';
export const ALLOWED_DATABASES_ENV = 'E2E_ALLOWED_DB_NAMES';

const SERVER_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 控制字符不允许出现在路径里；逐字符判断，避免正则的 control-character 规则。 */
const hasControlCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
};

export interface FixtureTargetInstance {
  /** 实际读取的配置文件绝对路径，用于报告定位 */
  readonly envFile: string;
  readonly expectedDatabase: string;
  readonly expectedServerUuid: string;
}

export interface FixtureTargetFacts {
  readonly database: string;
  readonly serverUuid: string;
}

/**
 * 解析环境文件路径；显式设置时必须是明确的文件路径。
 * 空白值、首尾空白、控制字符与目录结尾都视为非法，不回退默认文件。
 */
export const resolveFixtureEnvFile = (env: NodeJS.ProcessEnv = process.env): string => {
  const raw = env[FIXTURE_ENV_FILE_ENV];
  if (raw === undefined) {
    return DEFAULT_FIXTURE_ENV_FILE;
  }
  if (raw.trim().length === 0) {
    throw new Error(`${FIXTURE_ENV_FILE_ENV} 已设置但为空，拒绝回退 ${DEFAULT_FIXTURE_ENV_FILE}`);
  }
  if (raw !== raw.trim()) {
    throw new Error(`${FIXTURE_ENV_FILE_ENV} 首尾存在空白，拒绝使用不明确的路径`);
  }
  if (hasControlCharacter(raw)) {
    throw new Error(`${FIXTURE_ENV_FILE_ENV} 含控制字符，拒绝使用该路径`);
  }
  if (raw.endsWith('/') || raw.endsWith('\\')) {
    throw new Error(`${FIXTURE_ENV_FILE_ENV} 必须是文件路径而不是目录：${raw}`);
  }
  return raw;
};

/**
 * 从显式配置读取目标库名与实例 UUID；缺库名、缺 UUID 或 UUID 形态不合法都失败关闭。
 * 不回落到共享配置，也不以「库名相同」替代实例核对。
 */
export const readFixtureTargetInstance = (
  envFile: string,
  cwd: string = process.cwd(),
): FixtureTargetInstance => {
  const resolvedPath = isAbsolute(envFile) ? envFile : resolve(cwd, envFile);
  if (!existsSync(resolvedPath)) {
    throw new Error(`夹具目标配置不存在：${resolvedPath}`);
  }
  const parsed = parseEnvFile(readFileSync(resolvedPath, 'utf8'));
  const expectedDatabase = (parsed.DB_NAME ?? '').trim().toLowerCase();
  if (expectedDatabase.length === 0) {
    throw new Error(`夹具目标配置 ${resolvedPath} 缺少 DB_NAME`);
  }
  const rawUuid = (parsed[FIXTURE_EXPECTED_SERVER_UUID_ENV] ?? '').trim().toLowerCase();
  if (rawUuid.length === 0) {
    throw new Error(
      `夹具目标配置 ${resolvedPath} 缺少 ${FIXTURE_EXPECTED_SERVER_UUID_ENV}；` +
        '无法核对实例 UUID 时拒绝创建夹具',
    );
  }
  if (!SERVER_UUID_PATTERN.test(rawUuid)) {
    throw new Error(
      `夹具目标配置 ${resolvedPath} 的 ${FIXTURE_EXPECTED_SERVER_UUID_ENV} 不是合法 UUID：${rawUuid}`,
    );
  }
  return { envFile: resolvedPath, expectedDatabase, expectedServerUuid: rawUuid };
};

/**
 * 删除白名单必须是单一目标且与配置库名一致。
 * 与 `e2e-db-guard` 的 `resolveAllowedE2eDatabases` 读取同一环境变量；
 * 这里要求显式声明，拒绝依赖默认白名单，也拒绝为跑通而加入第二个库。
 */
export const assertSingleTargetAllowedDatabases = (
  rawWhitelist: string | undefined,
  database: string,
): string => {
  const normalized = database.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error('缺少声明目标库，无法核对删除白名单');
  }
  const raw = (rawWhitelist ?? '').trim();
  if (raw.length === 0) {
    throw new Error(`缺少 ${ALLOWED_DATABASES_ENV}，拒绝依赖默认白名单执行夹具写入`);
  }
  const allowed = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  if (allowed.length !== 1) {
    throw new Error(
      `${ALLOWED_DATABASES_ENV} 必须只允许一个目标库，实际为 [${allowed.join(', ')}]`,
    );
  }
  if (allowed[0] !== normalized) {
    throw new Error(`删除白名单 ${allowed[0]} 与目标库 ${normalized} 不一致`);
  }
  return normalized;
};

type QueryExecutor = (sql: string) => Promise<unknown>;

const toQueryExecutor = (source: Pick<DataSource, 'query'> | QueryExecutor): QueryExecutor =>
  typeof source === 'function' ? source : (sql) => source.query(sql);

/**
 * 连接后核对实际目标：`DATABASE()` 与 `@@server_uuid` 必须与配置完全一致。
 * 调用方应在任何夹具写入之前执行，失败即不产生任何写操作。
 */
export const assertFixtureTargetInstance = async (
  source: Pick<DataSource, 'query'> | QueryExecutor,
  target: FixtureTargetInstance,
): Promise<FixtureTargetFacts> => {
  const query = toQueryExecutor(source);
  const rows: unknown = await query(
    'SELECT DATABASE() AS databaseName, @@server_uuid AS serverUuid',
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('实例核验失败：无法读取 DATABASE() 与 @@server_uuid');
  }
  const first: unknown = rows[0];
  if (typeof first !== 'object' || first === null) {
    throw new Error('实例核验失败：DATABASE() 与 @@server_uuid 返回结构不正确');
  }
  const row = first as Record<string, unknown>;
  const database =
    typeof row.databaseName === 'string' ? row.databaseName.trim().toLowerCase() : '';
  const serverUuid = typeof row.serverUuid === 'string' ? row.serverUuid.trim().toLowerCase() : '';
  if (database.length === 0) {
    throw new Error('实例核验失败：当前连接没有选中数据库（DATABASE() 为空）');
  }
  if (serverUuid.length === 0) {
    throw new Error('实例核验失败：无法读取 @@server_uuid');
  }
  if (database !== target.expectedDatabase) {
    throw new Error(
      `实例核验失败：实际 DATABASE()=${database}，配置期望 ${target.expectedDatabase}`,
    );
  }
  if (serverUuid !== target.expectedServerUuid) {
    throw new Error(
      `实例核验失败：实际 @@server_uuid=${serverUuid}，` +
        `配置期望 ${target.expectedServerUuid}（${target.envFile}）`,
    );
  }
  return { database, serverUuid };
};

/** 入口门禁中一条待核验连接（业务连接或独立观察连接）。 */
export interface EntryFixtureGateConnection {
  readonly label: string;
  readonly source: Pick<DataSource, 'query'>;
}

/** 入口固定的目标绑定信息（round tag、声明库、环境文件与配置解析）。 */
export interface EntryFixtureGateBinding {
  readonly roundTag: string;
  readonly declaredDatabase: string;
  readonly resolveEnvFile: () => string;
  readonly loadConfig: (envFile: string, declaredDatabase: string) => MigrationDbConfig;
}

/** 入口可注入的阶段端口：真实入口在 beforeAll 传入真实实现，离线回归传 SQL 替身。 */
export interface EntryFixtureGatePorts {
  readonly env: NodeJS.ProcessEnv;
  readonly prepareConnections: (
    config: MigrationDbConfig,
  ) => Promise<readonly EntryFixtureGateConnection[]>;
  /** 锁观察能力门禁（有锁观察需求的入口才提供）；作用于第一条（业务）连接 */
  readonly assertObservationCapability?: (
    businessSource: Pick<DataSource, 'query'>,
  ) => Promise<void>;
  /** 门禁全部通过、夹具初始化之前的回调（真实入口在此置 setupAllowed=true） */
  readonly onGatePassed?: () => void;
  /** 全部核验通过后的夹具初始化：入口唯一的写入阶段 */
  readonly initializeFixtures: () => Promise<void>;
}

export interface EntryFixtureGateResult {
  readonly config: MigrationDbConfig;
  readonly connections: readonly EntryFixtureGateConnection[];
  /** 既有 prepareFixtureSetup 核验通过后的实际库名 */
  readonly database: string;
}

/**
 * 实库入口统一的启动门禁序列；各入口 beforeAll 与离线回归共用同一段代码。
 *
 * 顺序（任一步失败即原样抛出原始错误，后续阶段零执行）：
 * 1. 显式环境文件 + 预期实例 UUID：缺失、格式不合法在建立任何连接前失败关闭；
 * 2. 显式连接配置（loadConfig）；
 * 3. 删除白名单必须单一且等于目标库（连接建立前失败关闭，不放宽既有白名单）；
 * 4. 建立模块与全部连接（此时零写入）；
 * 5. 每条连接独立核验实际 `DATABASE()` 与 `@@server_uuid`——不得用一个连接的
 *    检查结果代替另一个连接；
 * 6. 既有 prepareFixtureSetup 门禁：物理清理许可、库名白名单、实际 DATABASE()
 *    （实例绑定是额外保护，不替代这些门禁）；
 * 7. 锁观察能力门禁（如有）；
 * 8. onGatePassed（真实入口置 setupAllowed=true）；
 * 9. initializeFixtures：唯一的写入阶段。
 *
 * 本函数自身没有任何清理写入端口：校验失败时 setupAllowed 保持未置位，
 * 入口 afterAll 的清理步骤按各自 setupAllowed 门禁跳过，连接由入口既有
 * 关闭步骤安全收尾；初始化失败的原始错误原样透出，不被吞掉。
 * 离线替身只用于验证调用顺序与零写入语义，不表述为真实 MySQL 验证。
 */
export const runEntryFixtureTargetGate = async (
  binding: EntryFixtureGateBinding,
  ports: EntryFixtureGatePorts,
): Promise<EntryFixtureGateResult> => {
  const envFile = binding.resolveEnvFile();
  // 1. 预期实例 UUID 缺失或非法：在建立任何连接之前失败关闭
  const target = readFixtureTargetInstance(envFile);
  // 2. 显式连接配置
  const config = binding.loadConfig(envFile, binding.declaredDatabase);
  // 3. 删除白名单单一目标核验（连接建立前失败关闭）
  assertSingleTargetAllowedDatabases(ports.env[ALLOWED_DATABASES_ENV], config.database);

  // 4. 建立模块与全部连接（此时零写入）
  const connections = await ports.prepareConnections(config);
  if (!connections || connections.length === 0) {
    throw new Error(`入口 ${binding.roundTag} 未提供任何待核验连接，拒绝继续`);
  }

  // 5. 每条连接独立核验实际 DATABASE() 与 @@server_uuid
  for (const connection of connections) {
    try {
      await assertFixtureTargetInstance(connection.source, target);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`实例核验失败（${connection.label}）：${detail}`, { cause: error });
    }
  }

  // 6. 既有门禁：物理清理许可、库名白名单、实际 DATABASE()。
  //    显式声明库名时 prepareFixtureSetup 只使用 query（e2e-db-guard N04 契约：
  //    resolveExpectedE2eDatabase 直接返回显式预期，assertDataSourceOnAllowedE2eDatabase
  //    只调用 ds.query），类型收窄仅为复用同一函数签名。
  const business = connections[0];
  const gate = await prepareFixtureSetup(
    business.source as unknown as DataSource,
    binding.roundTag,
    config.database,
  );

  // 7. 锁观察能力门禁仍先于任何夹具写入
  await ports.assertObservationCapability?.(business.source);

  // 8. 门禁全部通过：允许进入夹具初始化（真实入口在此置 setupAllowed=true）
  ports.onGatePassed?.();

  // 9. 夹具初始化：唯一的写入阶段
  await ports.initializeFixtures();

  return { config, connections, database: gate.database };
};
