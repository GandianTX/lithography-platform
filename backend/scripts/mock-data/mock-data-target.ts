// scripts/mock-data/mock-data-target.ts
//
// 装载目标守卫：错库 / 同名错实例 / 迁移前置 / 确认语义，全部在首条写入前拒绝。
// 通过 MockDataExecutor 抽象查询，离线测试可用 SQL 替身，无需真实 MySQL。

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** SQL 执行抽象：query 只读；execute 用于 INSERT/UPDATE（带受影响行数/插入 ID）。 */
export interface MockDataExecuteResult {
  readonly affectedRows: number;
  readonly insertId: number | null;
}

export interface MockDataExecutor {
  query(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<MockDataExecuteResult>;
}

/** 写入确认值：CLI `--confirm` 必须精确等于此值才允许写入。 */
export const MOCK_DATA_CONFIRM_VALUE = 'APPLY-MOCK-DATA';

const SERVER_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 目标库名安全标记：与 dev-account-bootstrap.assertDevAccountTargetDatabase 同口径。 */
const SAFE_NAME_MARKERS = ['test', 'dev', 'drill', 'local'] as const;
const EXPLICIT_FORBIDDEN_NAMES = new Set(['lithography_drill', 'lithography_e2e']);

export function assertSafeMockDatabaseName(database: string): void {
  const lower = database.toLowerCase();
  if (EXPLICIT_FORBIDDEN_NAMES.has(lower) || lower.endsWith('_drill') || lower.endsWith('_e2e')) {
    throw new Error(`目标库 ${database} 是共享演练/E2E 库，Mock Data 禁止使用`);
  }
  const looksSafe = SAFE_NAME_MARKERS.some((marker) => lower.includes(marker));
  if (!looksSafe) {
    throw new Error(
      `目标库 ${database} 不含 test/dev/drill/local 标记；Mock Data 仅允许隔离开发或验收库`,
    );
  }
}

export interface MockMigrationEntry {
  readonly name: string;
  readonly timestamp: number;
}

export interface MockDataTargetInput {
  /** 进程 NODE_ENV；production 一律拒绝。 */
  readonly nodeEnv: string | null;
  /** CLI/环境声明的目标库，必须与实际 DATABASE() 完全一致。 */
  readonly expectedDatabase: string;
  /** CLI/环境声明的实例 UUID，必须与实际 @@server_uuid 完全一致。 */
  readonly expectedServerUuid: string;
  /** 'precheck' 只读；'write' 要求 --confirm 精确等于确认值。 */
  readonly mode: 'precheck' | 'write';
  /** 确认参数值；预检必须为 null（悬空确认即拒绝）。 */
  readonly confirm: string | null;
  /** 仓库迁移期望清单（timestamp 升序）。 */
  readonly expectedMigrations: readonly MockMigrationEntry[];
}

export interface MockDataTargetFacts {
  readonly database: string;
  readonly serverUuid: string;
  readonly serverVersion: string;
  readonly executedMigrationCount: number;
  readonly migrationFingerprint: string;
}

function readRowString(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
    if (typeof value === 'number') {
      return String(value);
    }
  }
  return null;
}

export function computeMigrationFingerprint(entries: readonly MockMigrationEntry[]): string {
  const canonical = entries.map((entry) => `${entry.timestamp}:${entry.name}`).join('\n');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

interface ExecutedMigrationRow {
  readonly id: number;
  readonly timestamp: string;
  readonly name: string;
}

function isExecutedRow(
  row: Record<string, unknown>,
): row is Record<string, unknown> & ExecutedMigrationRow {
  return row['id'] !== undefined && row['timestamp'] !== undefined && row['name'] !== undefined;
}

/**
 * 目标守卫：任何一项不匹配都在首条写入前抛错。
 * 顺序：环境 → 确认语义 → 库名白名单 → 实际库 → 实例 UUID → 迁移历史。
 */
export async function assertMockDataTarget(
  executor: MockDataExecutor,
  input: MockDataTargetInput,
): Promise<MockDataTargetFacts> {
  if (input.nodeEnv === 'production') {
    throw new Error('Mock Data 禁止在 production 环境执行');
  }
  if (input.mode === 'precheck') {
    if (input.confirm !== null) {
      // 预检不接受任何确认值（防悬空确认）。
      throw new Error('预检模式不接受 --confirm；确认值只在写入模式有意义');
    }
  } else if (input.confirm !== MOCK_DATA_CONFIRM_VALUE) {
    throw new Error(`写入模式缺少或 --confirm 值不正确；确认值必须为 ${MOCK_DATA_CONFIRM_VALUE}`);
  }

  assertSafeMockDatabaseName(input.expectedDatabase);

  const targetRows = await executor.query(
    'SELECT DATABASE() AS current_database, VERSION() AS server_version',
  );
  const targetRow = targetRows[0];
  if (!targetRow) {
    throw new Error('无法读取实际连接数据库，查询结果为空');
  }
  const currentDatabase = readRowString(targetRow, ['current_database', 'CURRENT_DATABASE']);
  if (currentDatabase !== input.expectedDatabase) {
    throw new Error(
      `实际连接库与声明不一致：实际 ${currentDatabase ?? '<空>'}，声明 ${input.expectedDatabase}；已在首条写入前停止`,
    );
  }
  const serverVersion = readRowString(targetRow, ['server_version', 'SERVER_VERSION']) ?? '未知';

  const uuidRows = await executor.query('SELECT @@server_uuid AS server_uuid');
  const serverUuid = readRowString(uuidRows[0] ?? {}, ['server_uuid', 'SERVER_UUID']);
  if (!serverUuid || !SERVER_UUID_PATTERN.test(serverUuid)) {
    throw new Error('无法读取实例 @@server_uuid 或格式异常；已在首条写入前停止');
  }
  if (serverUuid !== input.expectedServerUuid) {
    throw new Error(
      `实例 UUID 与声明不一致：实际 ${serverUuid}，声明 ${input.expectedServerUuid}（同名库不在目标实例上）；已连接，并在首条写入前停止`,
    );
  }

  const migrationTableRows = await executor.query(
    "SELECT COUNT(*) AS total_count FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'migrations'",
  );
  const migrationTableCount = Number(migrationTableRows[0]?.['total_count'] ?? 0);
  if (migrationTableCount !== 1) {
    throw new Error('目标库缺少 migrations 表：迁移历史未初始化，拒绝装载');
  }

  const historyRows = await executor.query(
    'SELECT id, timestamp, name FROM migrations ORDER BY id ASC',
  );
  const executed: ExecutedMigrationRow[] = historyRows.filter(isExecutedRow).map((row) => ({
    id: Number(row['id']),
    timestamp: String(row['timestamp']),
    name: String(row['name']),
  }));

  if (executed.length !== input.expectedMigrations.length) {
    throw new Error(
      `迁移历史与仓库不一致：实际已执行 ${executed.length} 条，仓库期望 ${input.expectedMigrations.length} 条；已在首条写入前停止`,
    );
  }
  for (let index = 0; index < executed.length; index += 1) {
    const actual = executed[index];
    const expected = input.expectedMigrations[index];
    if (actual.name !== expected.name) {
      throw new Error(
        `迁移历史顺序不一致：第 ${index + 1} 条实际 ${actual.name}，仓库期望 ${expected.name}；已在首条写入前停止`,
      );
    }
    if (actual.timestamp !== String(expected.timestamp)) {
      throw new Error(
        `迁移时间戳不一致：${actual.name} 实际 ${actual.timestamp}，仓库期望 ${expected.timestamp}；已在首条写入前停止`,
      );
    }
  }

  return {
    database: currentDatabase,
    serverUuid,
    serverVersion,
    executedMigrationCount: executed.length,
    migrationFingerprint: computeMigrationFingerprint(input.expectedMigrations),
  };
}

/**
 * 代码侧迁移文件指纹：路径 + 文件内容哈希（与「数据库已执行历史指纹」分离）。
 * 文件名/时间戳不变而内容被改动时，本指纹必须变化。
 */
export function computeMigrationFileFingerprint(migrationsDir: string): {
  readonly fingerprint: string;
  readonly fileCount: number;
} {
  if (!fs.existsSync(migrationsDir) || !fs.statSync(migrationsDir).isDirectory()) {
    throw new Error(`迁移目录不存在或不是目录：${migrationsDir}`);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => /\.migration\.(ts|js)$/.test(name))
    .sort();
  if (files.length === 0) {
    throw new Error(`迁移目录中没有任何迁移文件：${migrationsDir}`);
  }
  const hash = createHash('sha256');
  for (const file of files) {
    const content = fs.readFileSync(path.join(migrationsDir, file));
    hash.update(`${file}:${createHash('sha256').update(content).digest('hex')}\n`);
  }
  return { fingerprint: hash.digest('hex'), fileCount: files.length };
}

const TIMEZONE_OFFSET_PATTERN = /^[+-]\d{2}:\d{2}$/;

export interface TimezoneFacts {
  readonly configured: string;
  readonly session: string | null;
  readonly global: string | null;
  readonly system: string | null;
  readonly consistency: 'CONSISTENT';
}

function normalizeTimezoneValue(value: string): string {
  return value.trim();
}

function isConcreteOffset(value: string): boolean {
  return TIMEZONE_OFFSET_PATTERN.test(value);
}

function offsetMinutes(value: string): number {
  const sign = value.startsWith('-') ? -1 : 1;
  const digits = value.replace(/^[+-]/, '').split(':');
  return sign * (Number(digits[0]) * 60 + Number(digits[1] ?? '0'));
}

/**
 * 可强制执行的时区同源核对：配置口径与服务器会话/系统口径无法证明一致即停止。
 * 只有完全相等的字符串或数值相等的显式偏移量被视为一致；
 * SYSTEM 与命名时区因语义不可静态判定，一律要求改为两端显式一致后再装载。
 */
export async function assertTimezoneConsistency(
  executor: MockDataExecutor,
  configuredTimezone: string,
): Promise<TimezoneFacts> {
  const configured = normalizeTimezoneValue(configuredTimezone);
  if (!configured) {
    throw new Error('时区同源核对失败：配置文件缺少 DB_TIMEZONE（已要求显式指定）');
  }
  const rows = await executor.query(
    'SELECT @@session.time_zone AS session_tz, @@global.time_zone AS global_tz, @@system_time_zone AS system_tz',
  );
  const session = readRowString(rows[0] ?? {}, ['session_tz', 'SESSION_TZ']);
  const global = readRowString(rows[0] ?? {}, ['global_tz', 'GLOBAL_TZ']);
  const system = readRowString(rows[0] ?? {}, ['system_tz', 'SYSTEM_TZ']);
  const candidates: ReadonlyArray<{ readonly label: string; readonly value: string | null }> = [
    { label: '会话时区 @@session.time_zone', value: session },
    { label: '全局时区 @@global.time_zone', value: global },
  ];
  for (const candidate of candidates) {
    if (candidate.value === null) {
      throw new Error(`时区同源核对失败：无法读取${candidate.label}`);
    }
    if (candidate.value === configured) {
      continue;
    }
    if (isConcreteOffset(candidate.value) && isConcreteOffset(configured)) {
      if (offsetMinutes(candidate.value) !== offsetMinutes(configured)) {
        throw new Error(
          `时区不一致，已停止装载：配置 ${configured} ≠ ${candidate.label} ${candidate.value}；请在配置文件与服务器两端显式对齐后再执行`,
        );
      }
      continue;
    }
    throw new Error(
      `时区口径无法证明一致，已停止装载：配置 ${configured}，${candidate.label} 为 ${candidate.value}；SYSTEM 与命名时区不支持自动判定，请在两端使用显式一致口径（如同为 '+08:00'）`,
    );
  }
  return { configured, session, global, system, consistency: 'CONSISTENT' };
}
