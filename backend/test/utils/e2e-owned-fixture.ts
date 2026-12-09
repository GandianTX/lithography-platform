import type { DataSource, EntityManager, QueryRunner } from 'typeorm';
import {
  assertAllowedE2eDatabase,
  assertDataSourceOnAllowedE2eDatabase,
  assertManagerOnExpectedE2eDatabase,
  assertPhysicalCleanupConsent,
  resolveAllowedE2eDatabases,
  resolveExpectedE2eDatabase,
} from './e2e-db-guard';
import {
  deleteScopeLockRowByPlan,
  planScopeLockCleanup,
  SCOPE_LOCK_TABLE,
  type ScopeLockCreationFact,
  type ScopeLockQuery,
  type ScopeLockScope,
} from './e2e-scope-lock-ownership';

/**
 * 受控夹具清理机制（测试基础设施）。
 *
 * 设计约束：
 * - 删除语句只能由「已登记、已核验」的表名与主键生成，调用方不能传入任意删除目标；
 * - 表名与主键结构来自下方受控定义，未受控表一律拒绝；
 * - 清理在单连接单事务内完成：先锁定并逐字段核验，再核验引用闭包，最后按子表→父表逐行精确删除；
 * - 任一失败立即回滚整批，不继续逐条删除；
 * - 清理入口自行校验显式许可、库名白名单与实际库，不依赖调用方是否已检查。
 */

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]*$/;

const quoteIdentifier = (name: string): string => {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new Error(`非法标识符：${name}`);
  }
  return `\`${name}\``;
};

/**
 * 受控表定义：表名 → 主键列。
 * `engineer_response` 仅作为引用来源参与闭包核验，不允许登记为可删除夹具。
 */
export const FIXTURE_TABLE_PRIMARY_KEYS = {
  organization: ['id'],
  base_user_account: ['id'],
  equipment_model: ['id'],
  organization_membership: ['id'],
  repair_request: ['id'],
  repair_request_intake: ['id'],
  maintenance_report: ['id'],
  maintenance_report_alarm: ['id'],
  maintenance_report_step: ['id'],
  maintenance_report_version: ['id'],
  maintenance_report_review: ['id'],
  maintenance_report_attachment: ['id'],
  maintenance_report_version_attachment: ['version_id', 'attachment_id'],
  stored_file: ['file_id'],
  local_upload_task: ['id'],
  engineer_response: ['id'],
} as const satisfies Record<string, readonly string[]>;

export type ControlledFixtureTable = keyof typeof FIXTURE_TABLE_PRIMARY_KEYS;

/**
 * 受控删除顺序：子表在前，父表在后。
 * 只包含允许登记为夹具的受控表；引用来源表不在其中。
 * `stored_file`（任务 11 暂存原件，字符串主键）位于附件行之后、公司行之前：
 * 附件行以 RESTRICT 外键引用它，它又以 RESTRICT 外键指向公司行。
 * `repair_request_intake` 位于 `repair_request` 之后：intake 以 RESTRICT 外键
 * 指向工单（`converted_request_id`），工单也以 RESTRICT 外键指向 intake
 * （`intake_id`）形成双向引用环；受控解环（见 `RING_UNBIND_COLUMNS`）把
 * `converted_request_id` 置 NULL 后，剩余引用方向要求工单先于 intake 删除。
 */
export const FIXTURE_TABLE_DELETE_ORDER = [
  'maintenance_report_version_attachment',
  'maintenance_report_review',
  'maintenance_report_version',
  'maintenance_report_attachment',
  'stored_file',
  'maintenance_report_alarm',
  'maintenance_report_step',
  'maintenance_report',
  'local_upload_task',
  'repair_request',
  'repair_request_intake',
  'equipment_model',
  'organization_membership',
  'base_user_account',
  'organization',
] as const satisfies readonly ControlledFixtureTable[];

export type DeletableFixtureTable = (typeof FIXTURE_TABLE_DELETE_ORDER)[number];

/**
 * 每张可删除表的最小归属事实。
 *
 * - `required` 列必须由创建输入或成功写入结果显式提供：缺字段、undefined 一律拒绝；
 * - `nullable` 里的列允许显式 null（仅限表结构与创建场景本身允许为空的列）；
 * - 这些列是归属锚点，`applyExpectedChange` 不得记录其变化。
 *
 * 只登记主键、或额外携带任意一个业务字段，都不构成归属证明；调用方也不得用清理时
 * 的回读值补填。事实无法确定时应在登记阶段失败，而不是让清理阶段猜测。
 */
export const FIXTURE_TABLE_OWNERSHIP_FACTS = {
  organization: { required: ['organization_code', 'kind'] },
  base_user_account: { required: ['login_name'] },
  equipment_model: { required: ['model_code'] },
  organization_membership: { required: ['organization_id', 'account_id', 'member_role'] },
  repair_request: {
    required: ['request_no', 'customer_account_id', 'equipment_model_id', 'owner_organization_id'],
    nullable: ['owner_organization_id'],
  },
  /**
   * `repair_request_intake`（报修原始输入）：归属锚点为创建输入的全部非空业务列。
   * `converted_request_id` 是**待解环引用列**（见 `RING_UNBIND_COLUMNS`），不是
   * 归属锚点——它指向的工单行由解环计划单独核验，登记事实中仍可携带并按
   * 字段核验比对（创建时即指向哪条工单是创建输入的一部分）。
   */
  repair_request_intake: {
    required: [
      'record_uuid',
      'customer_account_id',
      'customer_organization_id',
      'service_organization_id',
      'equipment_model_id',
      'analysis_status',
    ],
  },
  maintenance_report: {
    required: [
      'owner_organization_id',
      'source_type',
      'repair_request_id',
      'created_by_account_id',
      'maintenance_engineer_account_id',
    ],
    /**
     * `HISTORICAL_CASE` 报告的 `repair_request_id` 按库约束必须为 NULL
     * （`chk_maintenance_report_request_source`）；字段仍必须显式登记为 null，
     * 不能省略，也不代表归属可以缺失。
     */
    nullable: ['repair_request_id'],
  },
  maintenance_report_alarm: { required: ['report_id', 'alarm_index'] },
  maintenance_report_step: { required: ['report_id', 'step_no'] },
  maintenance_report_version: {
    required: ['report_id', 'version_no', 'submitted_by_account_id', 'change_kind'],
  },
  maintenance_report_review: {
    required: ['report_id', 'version_id', 'reviewed_by_account_id', 'decision'],
  },
  maintenance_report_attachment: {
    required: ['report_id', 'uploaded_by_account_id', 'storage_reference', 'original_filename'],
  },
  maintenance_report_version_attachment: { required: ['report_id', 'sort_order'] },
  stored_file: {
    required: ['uploaded_by_account_id', 'owner_organization_id', 'storage_reference'],
  },
  local_upload_task: {
    required: [
      'installation_id',
      'entity_type',
      'entity_local_id',
      'entity_version',
      'idempotency_key',
    ],
  },
} as const satisfies Record<
  DeletableFixtureTable,
  { readonly required: readonly string[]; readonly nullable?: readonly string[] }
>;

/**
 * 数据库维护的时间列：核验时要求行存在并逐字段比较其余列，
 * 这些列不参与严格比较（需要时可经 applyExpectedChange 的受限读取登记）。
 */
const VOLATILE_COLUMNS = new Set(['updated_at']);

/** 所有权/身份列不允许通过预期变更改写 */
const PROTECTED_COLUMNS = new Set([
  'created_at',
  'created_by_account_id',
  'owner_organization_id',
  'organization_id',
  'customer_account_id',
  'account_id',
  'installation_id',
]);

const primaryKeyOf = (table: string): readonly string[] => {
  const definition = (FIXTURE_TABLE_PRIMARY_KEYS as Record<string, readonly string[]>)[table];
  if (!definition) {
    throw new Error(`拒绝使用未受控的夹具表：${table}`);
  }
  return definition;
};

const isDeletableTable = (table: string): table is DeletableFixtureTable =>
  (FIXTURE_TABLE_DELETE_ORDER as readonly string[]).includes(table);

/** 主键值：数值型 id 或受控字符串主键（如 stored_file.file_id 的 UUID） */
export type OwnedFixtureKeyValue = number | string;
export type OwnedFixtureKey = Readonly<Record<string, OwnedFixtureKeyValue>>;

export interface OwnedFixtureRow {
  readonly table: ControlledFixtureTable;
  readonly key: OwnedFixtureKey;
  readonly expected: Readonly<Record<string, unknown>>;
}

/** 事务内已锁定并逐字段核验的登记行：引用预检只用这些已核实的事实 */
interface LockedFixtureRow {
  readonly row: OwnedFixtureRow;
  readonly values: Record<string, unknown>;
}

/** 待核验记录的自然键：数据库生成主键尚未取得前，用创建输入中的明确业务键表达归属 */
export type PendingFixtureKey = Readonly<Record<string, string | number | null>>;

export interface PendingFixtureRow {
  readonly table: ControlledFixtureTable;
  readonly naturalKey: PendingFixtureKey;
  readonly expected: Readonly<Record<string, unknown>>;
}

const normalizeKey = (table: string, keyOrId: number | OwnedFixtureKey): OwnedFixtureKey => {
  const columns = primaryKeyOf(table);
  if (typeof keyOrId === 'number') {
    if (columns.length !== 1) {
      throw new Error(`复合主键表 ${table} 必须显式提供各键列：${columns.join(', ')}`);
    }
    const key: Record<string, number> = {};
    key[columns[0]] = keyOrId;
    return key;
  }
  const provided = Object.keys(keyOrId);
  if (columns.length !== provided.length || !columns.every((column) => provided.includes(column))) {
    throw new Error(
      `主键结构不匹配：${table} 需要 ${columns.join(', ')}，实际 ${provided.join(', ')}`,
    );
  }
  const key: Record<string, number | string> = {};
  for (const column of columns) {
    const value = keyOrId[column];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0 || trimmed.length > 64 || trimmed !== value) {
        throw new Error(
          `主键列 ${table}.${column} 必须为非空白且不超过 64 字符的原文，实际 ${String(value)}`,
        );
      }
      key[column] = value;
      continue;
    }
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`主键列 ${table}.${column} 必须为正整数或非空字符串，实际 ${String(value)}`);
    }
    key[column] = value;
  }
  return key;
};

const keyOf = (table: string, key: OwnedFixtureKey): string => {
  const columns = primaryKeyOf(table);
  return `${table}#${columns.map((column) => String(key[column])).join('/')}`;
};

const displayOf = (table: string, key: OwnedFixtureKey): string => {
  const columns = primaryKeyOf(table);
  return `${table}(${columns.map((column) => `${column}=${String(key[column])}`).join(', ')})`;
};

const requiredOwnershipColumns = (table: DeletableFixtureTable): readonly string[] =>
  FIXTURE_TABLE_OWNERSHIP_FACTS[table].required;

const nullableOwnershipColumns = (table: DeletableFixtureTable): readonly string[] => {
  const spec = FIXTURE_TABLE_OWNERSHIP_FACTS[table] as {
    readonly nullable?: readonly string[];
  };
  return spec.nullable ?? [];
};

/**
 * 校验登记/删除目标是否带足最小归属事实。
 *
 * 只检查「事实是否被显式登记」，不替代清理时的逐字段比对；undefined 与缺字段都拒绝，
 * 显式 null 仅对表结构允许为空的归属列有效。
 */
export const assertFixtureOwnershipEvidence = (
  table: DeletableFixtureTable,
  key: OwnedFixtureKey,
  expected: Readonly<Record<string, unknown>>,
): void => {
  const display = displayOf(table, key);
  for (const column of Object.keys(expected)) {
    if (expected[column] === undefined) {
      throw new Error(`登记 ${display} 的字段 ${column} 为 undefined：拒绝以未知值登记归属`);
    }
  }
  const nullable = nullableOwnershipColumns(table);
  for (const column of requiredOwnershipColumns(table)) {
    if (!Object.prototype.hasOwnProperty.call(expected, column)) {
      throw new Error(
        `登记 ${display} 缺少归属字段 ${column}：只登记主键或任意业务字段不构成归属证明`,
      );
    }
    const value = expected[column];
    if (value === null) {
      if (!nullable.includes(column)) {
        throw new Error(`登记 ${display} 的归属字段 ${column} 不得为空`);
      }
      continue;
    }
    if (typeof value === 'string' && value.trim().length === 0) {
      throw new Error(`登记 ${display} 的归属字段 ${column} 不能为空白`);
    }
  }
};

const sameExpectedFacts = (
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): boolean => {
  const leftColumns = Object.keys(left).sort();
  const rightColumns = Object.keys(right).sort();
  if (leftColumns.length !== rightColumns.length) return false;
  if (!leftColumns.every((column, index) => column === rightColumns[index])) return false;
  return leftColumns.every((column) => nullSafeEqual(left[column], right[column]));
};

const pendingKeyOf = (table: string, naturalKey: PendingFixtureKey): string => {
  const columns = Object.keys(naturalKey);
  return `${table}?${columns.map((column) => `${column}=${String(naturalKey[column])}`).join('&')}`;
};

const displayPendingOf = (table: string, naturalKey: PendingFixtureKey): string => {
  const columns = Object.keys(naturalKey);
  return `${table}(${columns.map((column) => `${column}=${String(naturalKey[column])}`).join(', ')})`;
};

export const describeOwnedFixtureRows = (rows: readonly OwnedFixtureRow[]): string =>
  rows.map((row) => displayOf(row.table, row.key)).join('；');

const detailOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
};

/**
 * 本轮夹具登记账本。
 * 首次登记只使用创建输入或返回结果中的已知事实；回读仅用于比对，不重新认领整行。
 * 数据库生成主键尚未取得时，先按自然键登记为待核验记录，解析成功后才转为可删除行。
 */
export class OwnedFixtureLedger {
  private readonly rows = new Map<string, OwnedFixtureRow>();
  private readonly pending = new Map<string, PendingFixtureRow>();

  constructor(readonly roundTag: string) {}

  get size(): number {
    return this.rows.size;
  }

  isEmpty(): boolean {
    return this.rows.size === 0;
  }

  list(): OwnedFixtureRow[] {
    return [...this.rows.values()];
  }

  has(table: string, keyOrId: number | OwnedFixtureKey): boolean {
    const key = normalizeKey(table, keyOrId);
    return this.rows.has(keyOf(table, key));
  }

  register(row: OwnedFixtureRow): void {
    const key = normalizeKey(row.table, row.key);
    if (!isDeletableTable(row.table)) {
      throw new Error(`受控表 ${String(row.table)} 不允许登记为可删除夹具`);
    }
    const expected = { ...row.expected };
    if (Object.keys(expected).length === 0) {
      throw new Error(`登记 ${displayOf(row.table, key)} 缺少预期字段`);
    }
    for (const column of primaryKeyOf(row.table)) {
      if (expected[column] !== key[column]) {
        throw new Error(`登记 ${displayOf(row.table, key)} 的预期主键与键结构不一致`);
      }
    }
    assertFixtureOwnershipEvidence(row.table, key, expected);
    const mapKey = keyOf(row.table, key);
    const existing = this.rows.get(mapKey);
    if (existing) {
      // 同键相同事实保持幂等；不同事实拒绝覆盖，原登记保持不变
      if (!sameExpectedFacts(existing.expected, expected)) {
        throw new Error(
          `登记冲突：${displayOf(row.table, key)} 已登记事实与本次不一致，拒绝覆盖原登记`,
        );
      }
      return;
    }
    this.rows.set(mapKey, { table: row.table, key, expected });
  }

  /**
   * 创建/提交成功后的首次登记：只接受调用方从**写入输入或返回结果**得到的已知事实。
   *
   * 这里刻意不做 SELECT：若成功写入后回读失败，资源仍必须留在账本中，否则清理与残留
   * 核对会漏掉已提交的行。无法从创建结果确定的字段不得用猜测值补齐，调用方应调整创建
   * 契约（例如使用驱动返回的 insertId）或只登记已知字段，待清理前由核验暴露差异。
   *
   * 每张表还要求最小归属事实（见 `FIXTURE_TABLE_OWNERSHIP_FACTS`）；事实不足或同键事实
   * 冲突时立即失败，不会获得删除资格。
   */
  registerCreated(
    table: ControlledFixtureTable,
    keyOrId: number | OwnedFixtureKey,
    expected: Readonly<Record<string, unknown>>,
  ): void {
    const key = normalizeKey(table, keyOrId);
    this.register({ table, key, expected: { ...key, ...expected } });
  }

  /**
   * 数据库生成主键尚未取得时，先按创建输入中明确的自然键登记。
   * 这些记录不属于可删除行，也不允许被清理与残留核对忽略：解析成功前必须保持可见。
   */
  registerPending(
    table: ControlledFixtureTable,
    naturalKey: PendingFixtureKey,
    expected: Readonly<Record<string, unknown>>,
  ): void {
    const columns = primaryKeyOf(table);
    if (columns.length !== 1 || columns[0] !== 'id') {
      throw new Error(`${table} 不是单列 id 主键，不能按自然键登记待核验记录`);
    }
    if (!isDeletableTable(table)) {
      throw new Error(`受控表 ${String(table)} 不允许登记为待核验夹具`);
    }
    const keys = Object.keys(naturalKey);
    if (keys.length === 0) {
      throw new Error(`待核验记录 ${String(table)} 缺少自然键`);
    }
    for (const column of keys) {
      if (!IDENTIFIER_PATTERN.test(column)) {
        throw new Error(`非法自然键字段名：${table}.${column}`);
      }
      if (column === 'id') {
        throw new Error(`自然键不能包含主键列 ${table}.id`);
      }
    }
    if (Object.keys(expected).length === 0) {
      throw new Error(`待核验记录 ${displayPendingOf(table, naturalKey)} 缺少预期字段`);
    }
    this.pending.set(pendingKeyOf(table, naturalKey), {
      table,
      naturalKey: { ...naturalKey },
      expected: { ...expected },
    });
  }

  pendingRows(): PendingFixtureRow[] {
    return [...this.pending.values()];
  }

  /**
   * 把待核验记录解析为实际主键：只按登记时的自然键查询，不扫描同一报告的其它子记录。
   * 未唯一命中（零行或多行）或查询失败时抛出，待核验记录保留在账本中，清理与残留核对始终可见。
   */
  async resolvePending(
    query: (sql: string, parameters?: unknown[]) => Promise<unknown>,
    table: ControlledFixtureTable,
    naturalKey: PendingFixtureKey,
  ): Promise<void> {
    const mapKey = pendingKeyOf(table, naturalKey);
    const entry = this.pending.get(mapKey);
    if (!entry) {
      throw new Error(`拒绝解析未登记的待核验记录：${displayPendingOf(table, naturalKey)}`);
    }
    const columns = Object.keys(naturalKey);
    const conditions = columns.map((column) => `${quoteIdentifier(column)} <=> ?`).join(' AND ');
    const parameters = columns.map((column) => naturalKey[column]);
    // 取两行即可区分「唯一命中」与「自然键歧义」；命中多行时不得任选其一认领
    const rows: Array<{ id: number | string }> = await (query(
      `SELECT id FROM ${quoteIdentifier(table)} WHERE ${conditions} LIMIT 2`,
      parameters,
    ) as Promise<Array<{ id: number | string }>>);
    if (rows.length === 0) {
      throw new Error(
        `待核验记录解析失败，未唯一命中（零行）：${displayPendingOf(table, naturalKey)}`,
      );
    }
    if (rows.length !== 1) {
      throw new Error(
        `待核验记录解析失败，未唯一命中（自然键命中多行）：${displayPendingOf(table, naturalKey)}`,
      );
    }
    const id = Number(rows[0].id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(
        `待核验记录解析结果非法：${displayPendingOf(table, naturalKey)} id=${String(rows[0].id)}`,
      );
    }
    this.register({ table, key: { id }, expected: { ...entry.expected, id } });
    this.pending.delete(mapKey);
  }

  /**
   * 回读只用于比对：不新增、不覆盖账本预期，也不把查询到的整行认领为本轮资源。
   * 行缺失或已登记字段漂移时抛出，原始预期保持不变。
   */
  async verifyRegistered(
    query: (sql: string, parameters?: unknown[]) => Promise<unknown>,
    table: ControlledFixtureTable,
    keyOrId: number | OwnedFixtureKey,
  ): Promise<void> {
    const key = normalizeKey(table, keyOrId);
    const entry = this.rows.get(keyOf(table, key));
    if (!entry) {
      throw new Error(`拒绝核验未登记资源：${displayOf(table, key)}`);
    }
    const conditions = primaryKeyOf(table)
      .map((column) => `${quoteIdentifier(column)} = ?`)
      .join(' AND ');
    const parameters = primaryKeyOf(table).map((column) => key[column]);
    const rows: Array<Record<string, unknown>> = await (query(
      `SELECT * FROM ${quoteIdentifier(table)} WHERE ${conditions} LIMIT 1`,
      parameters,
    ) as Promise<Array<Record<string, unknown>>>);
    const actual = rows[0];
    if (!actual) {
      throw new Error(`回读核验失败，未找到 ${displayOf(table, key)}`);
    }
    for (const [column, expected] of Object.entries(entry.expected)) {
      if (VOLATILE_COLUMNS.has(column)) continue;
      if (!nullSafeEqual(actual[column], expected)) {
        throw new Error(
          `登记资源字段不符：${displayOf(table, key)}.${column} ` +
            `预期=${formatValue(expected)} 实际=${formatValue(actual[column])}`,
        );
      }
    }
  }

  idsOf(table: ControlledFixtureTable): number[] {
    const columns = primaryKeyOf(table);
    if (columns.length !== 1 || columns[0] !== 'id') {
      throw new Error(`${table} 不是单列 id 主键，不能按 id 集合使用`);
    }
    return this.list()
      .filter((row) => row.table === table)
      .map((row) => {
        const value = row.key.id;
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
          throw new Error(`${table} 的登记主键不是正整数：${String(value)}`);
        }
        return value;
      });
  }

  /**
   * 合法业务字段变化的显式预期变更。
   * 只允许改动登记行中已存在的非主键、非所有权列；数据库生成值可在受限列读取后登记。
   */
  async applyExpectedChange(
    query: (sql: string, parameters?: unknown[]) => Promise<unknown>,
    table: ControlledFixtureTable,
    keyOrId: number | OwnedFixtureKey,
    patch: Readonly<Record<string, unknown>>,
    rereadColumns: readonly string[] = [],
  ): Promise<void> {
    const key = normalizeKey(table, keyOrId);
    const mapKey = keyOf(table, key);
    const entry = this.rows.get(mapKey);
    if (!entry) {
      throw new Error(`拒绝更新未登记资源：${displayOf(table, key)}`);
    }
    const primaryKey = primaryKeyOf(table);
    const knownColumns = new Set(Object.keys(entry.expected));
    const ownershipColumns = isDeletableTable(table) ? requiredOwnershipColumns(table) : [];
    const declared = [...Object.keys(patch), ...rereadColumns];
    for (const column of declared) {
      if (!IDENTIFIER_PATTERN.test(column)) {
        throw new Error(`非法字段名：${table}.${column}`);
      }
      if (!knownColumns.has(column) && !VOLATILE_COLUMNS.has(column)) {
        throw new Error(`字段 ${table}.${column} 不在登记预期内，拒绝接受整行变化`);
      }
      if (ownershipColumns.includes(column)) {
        throw new Error(`归属字段 ${table}.${column} 必须保持创建登记值，拒绝通过预期变更改写`);
      }
      if (primaryKey.includes(column)) {
        throw new Error(`主键列 ${table}.${column} 不可通过预期变更改写`);
      }
      if (PROTECTED_COLUMNS.has(column)) {
        throw new Error(`所有权字段 ${table}.${column} 必须保持原始预期`);
      }
    }

    let reread: Record<string, unknown> = {};
    if (rereadColumns.length > 0) {
      const conditions = primaryKey.map((column) => `${quoteIdentifier(column)} = ?`).join(' AND ');
      const parameters = primaryKey.map((column) => key[column]);
      const select = rereadColumns.map((column) => quoteIdentifier(column)).join(', ');
      const rows: Array<Record<string, unknown>> = await (query(
        `SELECT ${select} FROM ${quoteIdentifier(table)} WHERE ${conditions} LIMIT 1`,
        parameters,
      ) as Promise<Array<Record<string, unknown>>>);
      const actual = rows[0];
      if (!actual) {
        throw new Error(`受限字段读取失败：${displayOf(table, key)} 已不存在`);
      }
      reread = actual;
    }

    this.rows.set(mapKey, {
      table,
      key,
      expected: { ...entry.expected, ...patch, ...reread },
    });
  }
}

export interface FixtureSetupGate {
  readonly allowed: boolean;
  readonly database: string;
}

/**
 * setup 前置检查：显式许可、声明库白名单、实际连接库与预期一致；
 * 全部通过后才返回允许创建的状态，失败时不留下“已创建”的假状态。
 */
export const prepareFixtureSetup = async (
  dataSource: DataSource,
  roundTag: string,
  declaredDatabase?: string,
): Promise<FixtureSetupGate> => {
  assertPhysicalCleanupConsent();
  const declared = declaredDatabase ?? resolveAllowedE2eDatabases()[0] ?? '';
  if (!declared.trim()) {
    throw new Error(`缺少声明数据库名，拒绝为 ${roundTag} 创建夹具`);
  }
  assertAllowedE2eDatabase(declared);
  const expected = resolveExpectedE2eDatabase(dataSource, declaredDatabase);
  const database = await assertDataSourceOnAllowedE2eDatabase(dataSource, expected);
  return { allowed: true, database };
};

/** 固定 ID 创建前查重：已占用立即失败并保留原数据 */
export const assertFixtureIdsAvailable = async (
  source: DataSource | ((sql: string, parameters?: unknown[]) => Promise<unknown>),
  table: ControlledFixtureTable,
  ids: readonly number[],
  roundTag = '',
): Promise<void> => {
  const normalized = ids.filter((id) => Number.isInteger(id) && id > 0);
  if (normalized.length === 0) return;
  const columns = primaryKeyOf(table);
  if (columns.length !== 1 || columns[0] !== 'id') {
    throw new Error(`${table} 不支持按 id 集合查重`);
  }
  const query: (sql: string, parameters?: unknown[]) => Promise<unknown> =
    typeof source === 'function' ? source : (sql, parameters) => source.query(sql, parameters);
  const rows: Array<{ id: number }> = await (query(
    `SELECT id FROM ${quoteIdentifier(table)} WHERE id IN (${normalized.map(() => '?').join(', ')})`,
    [...normalized],
  ) as Promise<Array<{ id: number }>>);
  if (rows.length > 0) {
    throw new Error(
      `固定 ID 已被占用（${roundTag ? `${roundTag} ` : ''}${table}：` +
        `${rows.map((row) => row.id).join(', ')}），拒绝创建并保留原数据。`,
    );
  }
};

/** 引用闭包：引用行必须是本账本已登记行，账本外任何引用都拒绝清理 */
export interface ReferenceGuard {
  readonly table: string;
  readonly column: string;
  readonly ids: readonly number[];
  readonly label?: string;
}

const buildKeyConditions = (table: string): string =>
  primaryKeyOf(table)
    .map((column) => `${quoteIdentifier(column)} = ?`)
    .join(' AND ');

const countReferences = async (
  manager: EntityManager,
  guard: ReferenceGuard,
  rows: readonly OwnedFixtureRow[],
): Promise<number> => {
  if (guard.ids.length === 0) return 0;
  primaryKeyOf(guard.table);
  const owned = rows.filter((row) => row.table === guard.table);
  const parameters: unknown[] = [...guard.ids];
  let sql =
    `SELECT COUNT(*) AS total FROM ${quoteIdentifier(guard.table)} ` +
    `WHERE ${quoteIdentifier(guard.column)} IN (${guard.ids.map(() => '?').join(', ')})`;
  if (owned.length > 0) {
    const exclusions = owned.map(() => `(${buildKeyConditions(guard.table)})`);
    sql += ` AND NOT (${exclusions.join(' OR ')})`;
    for (const row of owned) {
      for (const column of primaryKeyOf(guard.table)) {
        parameters.push(row.key[column]);
      }
    }
  }
  const result: Array<{ total: number | string }> = await manager.query(sql, parameters);
  return Number(result[0]?.total ?? 0);
};

const verifyRegisteredRows = async (
  manager: EntityManager,
  rows: readonly OwnedFixtureRow[],
): Promise<LockedFixtureRow[]> => {
  const locked: LockedFixtureRow[] = [];
  for (const row of rows) {
    const conditions = buildKeyConditions(row.table);
    const parameters = primaryKeyOf(row.table).map((column) => row.key[column]);
    const actualRows: Array<Record<string, unknown>> = await manager.query(
      `SELECT * FROM ${quoteIdentifier(row.table)} WHERE ${conditions} FOR UPDATE`,
      parameters,
    );
    const actual = actualRows[0];
    if (!actual) {
      throw new Error(`登记资源已不存在：${displayOf(row.table, row.key)}`);
    }
    for (const [column, expected] of Object.entries(row.expected)) {
      if (VOLATILE_COLUMNS.has(column)) continue;
      if (!nullSafeEqual(actual[column], expected)) {
        throw new Error(
          `登记资源字段不符：${displayOf(row.table, row.key)}.${column} ` +
            `预期=${formatValue(expected)} 实际=${formatValue(actual[column])}`,
        );
      }
    }
    locked.push({ row, values: actual });
  }
  return locked;
};

const deleteRegisteredRows = async (
  manager: EntityManager,
  rows: readonly OwnedFixtureRow[],
): Promise<number> => {
  const ordered: OwnedFixtureRow[] = [];
  for (const table of FIXTURE_TABLE_DELETE_ORDER) {
    for (const row of rows) {
      if (row.table === table) ordered.push(row);
    }
  }
  if (ordered.length !== rows.length) {
    throw new Error('存在未受控的删除目标，拒绝清理');
  }
  let deleted = 0;
  for (const row of ordered) {
    const conditions = buildKeyConditions(row.table);
    const parameters = primaryKeyOf(row.table).map((column) => row.key[column]);
    const result: { affectedRows?: number } = await manager.query(
      `DELETE FROM ${quoteIdentifier(row.table)} WHERE ${conditions}`,
      parameters,
    );
    const affected = Number(result?.affectedRows ?? 0);
    if (affected !== 1) {
      throw new Error(
        `精确删除未命中唯一登记行：${displayOf(row.table, row.key)}，实际影响 ${affected} 行`,
      );
    }
    deleted += affected;
  }
  if (deleted !== rows.length) {
    throw new Error(`删除数量与核验目标不一致：核验 ${rows.length} 行，删除 ${deleted} 行`);
  }
  return deleted;
};

/* -------------------------------------------------------------------------- */
/* 入向引用预检                                                                */
/* -------------------------------------------------------------------------- */

const SUPPORTED_INBOUND_DELETE_RULES = new Set(['RESTRICT', 'NO ACTION']);

interface InboundForeignKey {
  readonly constraintName: string;
  /** 引用方（子表）所在 schema；必须来自元数据，缺失即失败关闭 */
  readonly childSchema: string;
  readonly childTable: string;
  readonly childColumns: readonly string[];
  readonly parentTable: string;
  readonly parentColumns: readonly string[];
  readonly deleteRule: string;
}

interface InboundForeignKeyPart {
  readonly ordinal: number;
  readonly childColumn: string;
  readonly parentColumn: string;
}

interface InboundForeignKeyGroup {
  readonly constraintName: string;
  readonly childSchema: string;
  readonly childTable: string;
  readonly parentTable: string;
  readonly deleteRule: string;
  readonly parts: InboundForeignKeyPart[];
}

const metadataText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`入向外键元数据不完整：${label}`);
  }
  return value.trim();
};

/**
 * 以目标库实际外键为底线读取入向关系（子表 → 被引用表）。
 *
 * 只读元数据、不信任调用方清单；复合外键按 `ORDINAL_POSITION` 还原整组列序。
 * 引用方 schema 必须随关系保留：`REFERENCED_TABLE_SCHEMA` 只限定被引用表在当前库，
 * 子表可能位于其他 schema，不能过滤掉，也不能把表名当成唯一身份。
 * 元数据缺失、列序不连续或同一约束的前后信息冲突，一律失败关闭。
 */
const readInboundForeignKeys = async (manager: EntityManager): Promise<InboundForeignKey[]> => {
  const metadata: Array<Record<string, unknown>> = await manager.query(
    `SELECT kcu.CONSTRAINT_NAME AS constraint_name,
            kcu.TABLE_SCHEMA AS child_schema,
            kcu.TABLE_NAME AS child_table,
            kcu.COLUMN_NAME AS child_column,
            kcu.REFERENCED_TABLE_NAME AS parent_table,
            kcu.REFERENCED_COLUMN_NAME AS parent_column,
            kcu.ORDINAL_POSITION AS ordinal_position,
            rc.DELETE_RULE AS delete_rule
       FROM information_schema.KEY_COLUMN_USAGE kcu
       JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
         ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
        AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
        AND rc.TABLE_NAME = kcu.TABLE_NAME
      WHERE kcu.REFERENCED_TABLE_SCHEMA = DATABASE()
        AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY kcu.TABLE_SCHEMA, kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
  );

  const groups = new Map<string, InboundForeignKeyGroup>();
  for (const item of metadata) {
    const constraintName = metadataText(item.constraint_name, 'CONSTRAINT_NAME');
    const childSchema = metadataText(item.child_schema, 'TABLE_SCHEMA');
    const childTable = metadataText(item.child_table, 'TABLE_NAME');
    const parentTable = metadataText(item.parent_table, 'REFERENCED_TABLE_NAME');
    const deleteRule = metadataText(item.delete_rule, 'DELETE_RULE').toUpperCase();
    const ordinal = Number(item.ordinal_position);
    if (!Number.isInteger(ordinal) || ordinal <= 0) {
      throw new Error(`入向外键元数据不完整：${constraintName} 的 ORDINAL_POSITION 非法`);
    }
    // 约束名只在 schema 内唯一：同一张表名在不同 schema 下的同名约束不能合并
    const groupKey = `${childSchema}::${childTable}::${constraintName}`;
    const group = groups.get(groupKey) ?? {
      constraintName,
      childSchema,
      childTable,
      parentTable,
      deleteRule,
      parts: [],
    };
    if (
      group.childSchema !== childSchema ||
      group.parentTable !== parentTable ||
      group.deleteRule !== deleteRule
    ) {
      throw new Error(
        `入向外键元数据冲突：${constraintName} 的引用方 schema、被引用表或删除规则前后不一致`,
      );
    }
    group.parts.push({
      ordinal,
      childColumn: metadataText(item.child_column, 'COLUMN_NAME'),
      parentColumn: metadataText(item.parent_column, 'REFERENCED_COLUMN_NAME'),
    });
    groups.set(groupKey, group);
  }

  const relations: InboundForeignKey[] = [];
  for (const group of groups.values()) {
    group.parts.sort((left, right) => left.ordinal - right.ordinal);
    if (group.parts.some((part, index) => part.ordinal !== index + 1)) {
      throw new Error(`入向外键元数据不完整：${group.constraintName} 的列序不连续`);
    }
    relations.push({
      constraintName: group.constraintName,
      childSchema: group.childSchema,
      childTable: group.childTable,
      childColumns: group.parts.map((part) => part.childColumn),
      parentTable: group.parentTable,
      parentColumns: group.parts.map((part) => part.parentColumn),
      deleteRule: group.deleteRule,
    });
  }
  return relations;
};

/** 数据库标识的统一文本形式：只接受原始标量，避免对象被隐式转换为 `[object Object]` */
const identifierText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
};

const sameIdentifierValue = (left: unknown, right: unknown): boolean => {
  if (left === null || left === undefined || right === null || right === undefined) {
    return left === right;
  }
  return identifierText(left) === identifierText(right);
};

const ledgerRowForChild = (
  rows: readonly OwnedFixtureRow[],
  childTable: string,
  childValues: Record<string, unknown>,
): OwnedFixtureRow | undefined => {
  const columns = (FIXTURE_TABLE_PRIMARY_KEYS as Record<string, readonly string[]>)[childTable];
  if (!columns) return undefined;
  return rows.find(
    (row) =>
      row.table === childTable &&
      columns.every((column) => sameIdentifierValue(row.key[column], childValues[column])),
  );
};

const describeChildRow = (table: string, values: Record<string, unknown>): string => {
  const columns = (FIXTURE_TABLE_PRIMARY_KEYS as Record<string, readonly string[]>)[table];
  if (columns) {
    return `${table}(${columns
      .map((column) => `${column}=${identifierText(values[column])}`)
      .join(', ')})`;
  }
  return `${table}(id=${identifierText(values.id) || 'unknown'})`;
};

/** 已登记子行必须按固定顺序先于父行删除；自引用只允许目标行自身 */
const assertDeleteOrder = (
  relation: InboundForeignKey,
  childRow: OwnedFixtureRow,
  parentRow: OwnedFixtureRow,
): void => {
  if (childRow.table === parentRow.table) {
    const sameRow = primaryKeyOf(childRow.table).every((column) =>
      sameIdentifierValue(childRow.key[column], parentRow.key[column]),
    );
    if (sameRow) return;
    throw new Error(
      `删除顺序不成立：自引用外键 ${relation.constraintName} 的其它行必须先于目标删除`,
    );
  }
  const childIndex = (FIXTURE_TABLE_DELETE_ORDER as readonly string[]).indexOf(childRow.table);
  const parentIndex = (FIXTURE_TABLE_DELETE_ORDER as readonly string[]).indexOf(parentRow.table);
  if (childIndex < 0 || parentIndex < 0 || childIndex >= parentIndex) {
    throw new Error(
      `删除顺序不成立：${relation.constraintName} 要求 ${childRow.table} 先于 ${parentRow.table} 删除`,
    );
  }
};

/**
 * 解环豁免的精确边匹配：只有同时满足以下全部条件的账本内子行才豁免顺序检查——
 * 1. 关系的引用方表/列与某计划的受控白名单目标（表 + 单列）完全一致；
 * 2. 子行主键与计划目标行主键完全一致（同表其他行绝不豁免）；
 * 3. 当前 parent 行主键与计划被引用行主键完全一致（对其它 parent 不豁免）；
 * 4. 子行当前引用值精确等于计划声明的被引用行主键（其他引用值绝不豁免）。
 * 账本外子行、其他列、其他行一律不豁免，仍按原逻辑拒绝。
 */
const isRingUnbindExempted = (
  relation: InboundForeignKey,
  parentRow: OwnedFixtureRow,
  childRow: OwnedFixtureRow,
  childValues: Record<string, unknown>,
  plans: readonly FixtureRingUnbindPlan[],
): boolean => {
  for (const plan of plans) {
    if (relation.childTable !== plan.table) continue;
    if (relation.childColumns.length !== 1 || relation.childColumns[0] !== plan.column) continue;
    const childPrimaryKey = primaryKeyOf(plan.table);
    if (
      !childPrimaryKey.every((column) =>
        sameIdentifierValue(childRow.key[column], plan.key[column]),
      )
    ) {
      continue;
    }
    const parentPrimaryKey = primaryKeyOf(relation.parentTable);
    if (
      !parentPrimaryKey.every((column) =>
        sameIdentifierValue(parentRow.key[column], plan.referencedRow.key[column]),
      )
    ) {
      continue;
    }
    const referencedPrimaryKeyColumn = primaryKeyOf(plan.referencedRow.table)[0];
    if (
      !sameIdentifierValue(
        childValues[plan.column],
        plan.referencedRow.key[referencedPrimaryKeyColumn],
      )
    ) {
      continue;
    }
    return true;
  }
  return false;
};

/**
 * 在首条 `DELETE` 前核对入向引用：账本外子行存在即整批拒绝；
 * 账本内子行必须能按固定删除顺序先删除。复合外键按整组列匹配，不拆成单列。
 *
 * `scopeLockExemption`（可选）：调用方提供范围锁收尾计划时，与本轮范围
 * （installation_id + organization_id 完全一致）唯一匹配的那行
 * `local_write_scope_lock` 不算账本外引用——该行将在同一事务内由专用步骤
 * 先于夹具行删除（真实库中它以 RESTRICT 外键指向公司行，锁行先删即满足顺序）。
 * 任何其他安装身份或范围上的锁行仍按账本外引用拒绝。
 *
 * `ringUnbindPlans`（可选）：受控解环计划。只对「精确匹配计划的边」豁免顺序
 * 检查（该边将由预检通过后的解环 UPDATE 消除）；豁免匹配条件见
 * `isRingUnbindExempted`——同表其他行、其他列、其他引用与账本外引用一律照常检查。
 *
 * 引用方 schema 必须与当前已核对的清理库一致。其他 schema 的子表无法在本事务内
 * 核对或删除，遇到即整批拒绝，绝不用当前库的同名表代替实际引用方。
 */
const assertNoInboundReferences = async (
  manager: EntityManager,
  rows: readonly OwnedFixtureRow[],
  lockedRows: readonly LockedFixtureRow[],
  relations: readonly InboundForeignKey[],
  database: string,
  scopeLockExemption?: Readonly<{ installationId: string; organizationId: number }>,
  ringUnbindPlans: readonly FixtureRingUnbindPlan[] = [],
): Promise<void> => {
  const targetTables = new Set<string>(rows.map((row) => row.table));
  const currentSchema = database.trim().toLowerCase();
  for (const relation of relations) {
    if (!targetTables.has(relation.parentTable)) continue;
    if (relation.childSchema.trim().toLowerCase() !== currentSchema) {
      throw new Error(
        `入向外键引用方在其他 schema：${relation.constraintName}（` +
          `${relation.childSchema}.${relation.childTable} → ${relation.parentTable}），` +
          `无法在目标库 ${currentSchema} 内核对引用闭包，拒绝清理`,
      );
    }
    if (!SUPPORTED_INBOUND_DELETE_RULES.has(relation.deleteRule)) {
      throw new Error(
        `不支持的入向外键删除规则：${relation.constraintName}（${relation.childTable} → ` +
          `${relation.parentTable}，DELETE_RULE=${relation.deleteRule}），拒绝清理`,
      );
    }
    for (const target of lockedRows) {
      if (target.row.table !== relation.parentTable) continue;
      const parentValues: unknown[] = [];
      for (const column of relation.parentColumns) {
        if (!(column in target.values)) {
          throw new Error(
            `无法评估入向外键 ${relation.constraintName}：已锁定行 ` +
              `${displayOf(target.row.table, target.row.key)} 缺少列 ${column}`,
          );
        }
        parentValues.push(target.values[column]);
      }
      const conditions = relation.childColumns
        .map((column) => `${quoteIdentifier(column)} <=> ?`)
        .join(' AND ');
      const children: Array<Record<string, unknown>> = await manager.query(
        `SELECT * FROM ${quoteIdentifier(relation.childTable)} WHERE ${conditions}`,
        parentValues,
      );

      const external: string[] = [];
      for (const child of children) {
        if (
          scopeLockExemption !== undefined &&
          relation.childTable === SCOPE_LOCK_TABLE &&
          typeof child.installation_id === 'string' &&
          child.installation_id === scopeLockExemption.installationId &&
          Number(child.organization_id) === scopeLockExemption.organizationId
        ) {
          // 与本轮范围锁计划完全一致的行：将由专用步骤在同一事务内先行删除
          continue;
        }
        const owned = ledgerRowForChild(rows, relation.childTable, child);
        if (!owned) {
          external.push(describeChildRow(relation.childTable, child));
          continue;
        }
        // 受控解环的精确边豁免：只放行计划声明的引用，其余照常按顺序预检拒绝
        if (isRingUnbindExempted(relation, target.row, owned, child, ringUnbindPlans)) {
          continue;
        }
        assertDeleteOrder(relation, owned, target.row);
      }
      if (external.length > 0) {
        throw new Error(
          `入向引用存在账本外记录：${relation.constraintName}（${relation.childTable} 引用 ` +
            `${displayOf(target.row.table, target.row.key)}）：${external.join('、')}`,
        );
      }
    }
  }
};

interface BusinessReferenceRule {
  readonly sourceTable: string;
  readonly discriminatorColumn: string;
  readonly idColumn: string;
  readonly parentTable: DeletableFixtureTable;
  readonly discriminator: string;
}

/**
 * 没有外键的多态业务引用：只登记语义明确、目标表在当前可删范围内的映射。
 *
 * `stored_file.business_id` 与 `local_upload_task.entity_local_id` 无法仅凭记录号
 * 判定是否属于本轮闭包（前者字符串主键且被附件外键反向引用，后者是本地语义 ID），
 * 仍由调用方 `referenceGuards` 显式登记；不在本函数里猜测或放行。
 */
const BUSINESS_REFERENCE_RULES: readonly BusinessReferenceRule[] = [
  {
    sourceTable: 'management_audit_event',
    discriminatorColumn: 'target_type',
    idColumn: 'target_id',
    parentTable: 'base_user_account',
    discriminator: 'ACCOUNT',
  },
];

const assertNoBusinessReferences = async (
  manager: EntityManager,
  lockedRows: readonly LockedFixtureRow[],
): Promise<void> => {
  for (const rule of BUSINESS_REFERENCE_RULES) {
    for (const target of lockedRows) {
      if (target.row.table !== rule.parentTable) continue;
      const identifier = target.values.id ?? target.row.key.id;
      const references: Array<Record<string, unknown>> = await manager.query(
        `SELECT * FROM ${quoteIdentifier(rule.sourceTable)} WHERE ` +
          `${quoteIdentifier(rule.discriminatorColumn)} <=> ? AND ${quoteIdentifier(rule.idColumn)} <=> ?`,
        [rule.discriminator, identifierText(identifier)],
      );
      if (references.length > 0) {
        throw new Error(
          `账本外多态引用：${rule.sourceTable}.${rule.idColumn}=${identifierText(identifier)} ` +
            `（${rule.discriminator}）仍引用 ${displayOf(target.row.table, target.row.key)}`,
        );
      }
    }
  }
};

/**
 * 受控解环列白名单：唯一允许被解环 UPDATE 置 NULL 的「表.列」。
 *
 * 背景：`repair_request.intake_id` 与 `repair_request_intake.converted_request_id`
 * 互相以 RESTRICT 外键指向对方（迁移 1775501200000 两步建立），构成真实数据库层
 * 双向引用环；两个删除顺序要求互相矛盾，任何一行都不可能在另一行之前删除。
 * 业务写入流程在同一事务内完成 insertIntake → insertRequest(intake_id) →
 * markConverted（create-repair-request.usecase），「工单引用 intake 而 intake 未
 * 回填工单」的持久化状态业务上不可达——解环只开放 intake 侧的转换回填列，
 * 工单侧的 `intake_id` 不在白名单内。
 */
const RING_UNBIND_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['repair_request_intake', new Set(['converted_request_id'])],
]);

/**
 * 受控引用环解除计划：把账本内某登记行的白名单引用列置 NULL。
 *
 * 全部前置条件在解环 UPDATE 之前核验，任一不符即失败关闭（零 UPDATE 零 DELETE）：
 * - 引用列必须在 `RING_UNBIND_COLUMNS` 白名单内，不接受任意表/列/SQL/回调；
 * - 目标行与被引用行都必须已在本轮账本登记（创建事实与归属锚点已核验）；
 * - 行在 `verifyRegisteredRows` 中已按全部登记事实 FOR UPDATE 锁定并比对；
 * - 当前引用值必须精确指向计划声明的被引用行主键（漂移即拒绝）。
 */
export interface FixtureRingUnbindPlan {
  readonly table: ControlledFixtureTable;
  readonly key: OwnedFixtureKey;
  /** 白名单内的引用列 */
  readonly column: string;
  /** 该引用列当前必须指向的账本内登记行 */
  readonly referencedRow: {
    readonly table: ControlledFixtureTable;
    readonly key: OwnedFixtureKey;
  };
}

const matchLedgerRow = (
  rows: readonly OwnedFixtureRow[],
  table: ControlledFixtureTable,
  key: OwnedFixtureKey,
): OwnedFixtureRow | undefined =>
  rows.find(
    (row) =>
      row.table === table &&
      primaryKeyOf(table).every((column) => sameIdentifierValue(row.key[column], key[column])),
  );

/**
 * 事务内解环：先于入向引用预检执行（解环后剩余引用方向与受控删除顺序一致），
 * 与后续 DELETE 处于同一事务，任一失败整批回滚，原引用与原数据保持不变。
 * 全条件 WHERE（主键 + 当前引用值）+ affectedRows 必须为 1，行数不符即失败关闭。
 */
/** 预检通过的解环目标：行已锁定、引用值已与计划精确比对。 */
interface ResolvedRingUnbind {
  readonly plan: FixtureRingUnbindPlan;
  readonly target: OwnedFixtureRow;
  readonly current: unknown;
}

/**
 * 解环计划静态预检（纯只读，零写入）：必须在任何 UPDATE/DELETE 之前失败关闭。
 *
 * 核验内容：
 * - 同一目标行 + 同一引用列只允许一个计划：完全相同视为重复，指向不同被引用行
 *   视为冲突，均拒绝；
 * - 引用列必须在 `RING_UNBIND_COLUMNS` 白名单内，不接受任意表/列/SQL/回调；
 * - 目标行与被引用行都必须已在本轮账本登记（创建事实与归属锚点已核验）；
 * - 目标行已在 `verifyRegisteredRows` 中按全部登记事实 FOR UPDATE 锁定并比对；
 * - 锁定行当前引用值必须精确指向计划声明的被引用行主键（漂移即拒绝）。
 */
const resolveRingUnbindTargets = (
  rows: readonly OwnedFixtureRow[],
  lockedRows: readonly LockedFixtureRow[],
  plans: readonly FixtureRingUnbindPlan[],
): ResolvedRingUnbind[] => {
  const seen = new Map<string, FixtureRingUnbindPlan>();
  for (const plan of plans) {
    const planKey = `${plan.table}::${keyOf(plan.table, plan.key)}::${plan.column}`;
    const existing = seen.get(planKey);
    if (existing) {
      const sameReferencedRow =
        existing.referencedRow.table === plan.referencedRow.table &&
        primaryKeyOf(plan.referencedRow.table).every((column) =>
          sameIdentifierValue(existing.referencedRow.key[column], plan.referencedRow.key[column]),
        );
      throw new Error(
        sameReferencedRow
          ? `解环计划重复：${plan.table}.${plan.column} 目标行 ${displayOf(plan.table, plan.key)} 已声明同一计划`
          : `解环计划冲突：${plan.table}.${plan.column} 目标行 ${displayOf(plan.table, plan.key)} ` +
              `已指向 ${displayOf(existing.referencedRow.table, existing.referencedRow.key)}` +
              `，又声明指向 ${displayOf(plan.referencedRow.table, plan.referencedRow.key)}`,
      );
    }
    seen.set(planKey, plan);
  }

  return plans.map((plan) => {
    const allowedColumns = RING_UNBIND_COLUMNS.get(plan.table);
    if (allowedColumns === undefined || !allowedColumns.has(plan.column)) {
      throw new Error(`解环列不在受控白名单：${plan.table}.${plan.column}，拒绝执行解环 UPDATE`);
    }
    const referencedPrimaryKey = primaryKeyOf(plan.referencedRow.table);
    if (referencedPrimaryKey.length !== 1) {
      throw new Error(
        `解环被引用表必须单列主键：${plan.referencedRow.table}（${referencedPrimaryKey.join(', ')}）`,
      );
    }
    const target = matchLedgerRow(rows, plan.table, plan.key);
    if (!target) {
      throw new Error(`解环目标行未在账本登记：${displayOf(plan.table, plan.key)}`);
    }
    const referenced = matchLedgerRow(rows, plan.referencedRow.table, plan.referencedRow.key);
    if (!referenced) {
      throw new Error(
        `解环被引用行未在账本登记：${displayOf(plan.referencedRow.table, plan.referencedRow.key)}`,
      );
    }
    const locked = lockedRows.find((item) => item.row === target);
    if (!locked) {
      throw new Error(
        `解环目标行未完成锁定核验：${displayOf(plan.table, plan.key)}，拒绝执行解环 UPDATE`,
      );
    }
    const current = locked.values[plan.column];
    const expectedCurrent = plan.referencedRow.key[referencedPrimaryKey[0]];
    if (!sameIdentifierValue(current, expectedCurrent)) {
      throw new Error(
        `解环前置事实不符：${displayOf(plan.table, target.key)}.${plan.column} ` +
          `实际=${formatValue(current)}，计划声明指向 ` +
          `${displayOf(plan.referencedRow.table, plan.referencedRow.key)}（${formatValue(expectedCurrent)}）`,
      );
    }
    return { plan, target, current };
  });
};

/**
 * 事务内执行解环 UPDATE：调用时机必须在全部预检（入向引用、业务引用、调用方守卫、
 * scopeLock 计划）通过之后、夹具 DELETE 之前，与 DELETE 处于同一事务。
 * 全条件 WHERE（主键 + 当前引用值）+ affectedRows 必须为 1，行数不符即失败关闭。
 */
const executeRingUnbinds = async (
  manager: EntityManager,
  targets: readonly ResolvedRingUnbind[],
): Promise<void> => {
  for (const { plan, target, current } of targets) {
    const targetPrimaryKey = primaryKeyOf(plan.table);
    const conditions = targetPrimaryKey
      .map((column) => `${quoteIdentifier(column)} = ?`)
      .join(' AND ');
    const result: { affectedRows?: number } = await manager.query(
      `UPDATE ${quoteIdentifier(plan.table)} SET ${quoteIdentifier(plan.column)} = NULL ` +
        `WHERE ${conditions} AND ${quoteIdentifier(plan.column)} <=> ?`,
      [...targetPrimaryKey.map((column) => target.key[column]), current],
    );
    const affected = Number(result?.affectedRows ?? 0);
    if (affected !== 1) {
      throw new Error(
        `解环 UPDATE 未命中唯一登记行：${displayOf(plan.table, target.key)}.${plan.column}，` +
          `实际影响 ${affected} 行`,
      );
    }
  }
};

/**
 * 调用方自管行的入向引用豁免：该行**不在主账本内**（如字符串主键的
 * `stored_file`），由调用方在主账本清理之后的专用步骤里按归属事实精确删除。
 * 豁免只按**完整主键事实**匹配（表名 + 全部键列），任何多出的列值或行都不放行；
 * 调用方的专用清理失败时 afterAll 仍整体失败，不存在静默残留。
 */
export interface FixtureCleanupRequest {
  readonly dataSource: DataSource;
  readonly expectedDatabase?: string;
  readonly rows: readonly OwnedFixtureRow[];
  readonly referenceGuards?: readonly ReferenceGuard[];
  /**
   * 本轮以普通 INSERT 显式建立的范围锁行收尾参数（Issue #11 S2 补充）。
   *
   * 只在调用方持有「本轮普通 INSERT 成功」的创建事实时提供；不提供时本入口的行为
   * 与既有完全一致，不会发出任何范围锁语句。提供时在全部夹具预检通过后、首条
   * 夹具 DELETE 之前，按已核验的完整条件精确删除该行（同一事务，任一步失败整批回滚）。
   */
  readonly scopeLock?: {
    readonly scope: ScopeLockScope;
    readonly creation: ScopeLockCreationFact;
  };
  /**
   * 受控引用环解除计划（Issue #11：工单/intake 双向 RESTRICT 外键）。
   *
   * 只在调用方持有「本轮创建、创建事实与归属锚点均已核验」的双方登记行时提供；
   * 不提供时本入口的行为与既有完全一致，不会发出任何 UPDATE 语句（含双向环场景：
   * 删除顺序预检照常失败关闭）。时序保证「预检先于写入」：
   * - 预检阶段（任何写入前）：`resolveRingUnbindTargets` 只读核验白名单、双方账本
   *   登记、锁定行引用值与计划精确匹配，并拒绝重复/冲突计划；入向引用预检只对
   *   「精确匹配计划的边」豁免顺序检查（账本外引用、同表其他行与其他列照常拒绝）；
   * - 写入阶段（全部预检通过后）：`executeRingUnbinds` 对白名单引用列执行全条件
   *   精确 UPDATE（同一事务，affectedRows≠1 或后续任一步失败整批回滚）。
   */
  readonly ringUnbinds?: readonly FixtureRingUnbindPlan[];
}

export interface FixtureCleanupResult {
  readonly performed: boolean;
  readonly deletedRows: number;
}

export class OwnedFixtureCleanupError extends Error {
  constructor(readonly details: readonly string[]) {
    super(details.join('；'));
    this.name = 'OwnedFixtureCleanupError';
  }
}

/**
 * 清理目标归一化：只接受受控可删表，逐行核验最小归属事实，并在同键事实冲突时拒绝。
 *
 * 这一步发生在连接与事务之前：证据不足或冲突时，整批零 `UPDATE`、零 `DELETE`。
 * 直接传 `rows` 的调用方与账本路径使用同一套核验。
 */
const dedupeRows = (rows: readonly OwnedFixtureRow[]): OwnedFixtureRow[] => {
  const unique = new Map<string, OwnedFixtureRow>();
  for (const row of rows) {
    if (!isDeletableTable(row.table)) {
      throw new Error(`受控表 ${String(row.table)} 不允许登记为可删除夹具`);
    }
    const key = normalizeKey(row.table, row.key);
    const expected = { ...row.expected };
    for (const column of primaryKeyOf(row.table)) {
      if (expected[column] !== key[column]) {
        throw new Error(`清理目标 ${displayOf(row.table, key)} 的预期主键与键结构不一致`);
      }
    }
    assertFixtureOwnershipEvidence(row.table, key, expected);
    const mapKey = keyOf(row.table, key);
    const existing = unique.get(mapKey);
    if (existing) {
      if (!sameExpectedFacts(existing.expected, expected)) {
        throw new Error(
          `清理目标登记冲突：${displayOf(row.table, key)} 存在不同预期事实，拒绝整批清理`,
        );
      }
      continue;
    }
    unique.set(mapKey, { table: row.table, key, expected });
  }
  return [...unique.values()];
};

interface ExclusiveConnectionDestroyResult {
  readonly destroyed: boolean;
  readonly reason?: string;
}

/**
 * 销毁本轮独占连接（不回池）。
 *
 * 只允许销毁 `MysqlQueryRunner.databaseConnection` 这类单连接；检测到共享连接池特征
 * （`getConnection`）一律拒绝。驱动未暴露连接或实现不了安全销毁时返回明确原因，
 * 由调用方报告，绝不退化成普通 `release()`。
 */
export const destroyExclusiveQueryRunner = async (
  queryRunner: QueryRunner,
): Promise<ExclusiveConnectionDestroyResult> => {
  const connection = (
    queryRunner as unknown as {
      databaseConnection?: { destroy?: () => Promise<void>; getConnection?: unknown };
    }
  ).databaseConnection;

  if (connection === undefined || connection === null) {
    return {
      destroyed: false,
      reason: '驱动未暴露可销毁的独占连接，拒绝将活动事务连接回池',
    };
  }
  if (typeof connection.getConnection === 'function') {
    return { destroyed: false, reason: '拒绝销毁共享连接池：只允许销毁本轮独占连接' };
  }
  if (typeof connection.destroy !== 'function') {
    return { destroyed: false, reason: '当前驱动不支持 destroy，无法安全关闭本轮连接' };
  }
  try {
    await connection.destroy();
    return { destroyed: true };
  } catch (destroyError) {
    return { destroyed: false, reason: `销毁独占连接失败：${detailOf(destroyError)}` };
  }
};

/**
 * 受保护的单事务清理。
 * 空账本且无范围锁参数 → 零条 DELETE；否则先核验、再引用闭包、最后逐行删除，任一失败整批回滚。
 *
 * 引用闭包 = 调用方 `referenceGuards` 补充 + 目标库实际入向外键 + 已登记的多态业务引用。
 * 外键按整组列匹配并保留引用方 schema；账本外子行、引用方在其他 schema、不支持的删除
 * 规则或无法固定的删除顺序都在首条 `DELETE` 之前拒绝。
 *
 * `scopeLock`（可选）：只在调用方持有「本轮普通 INSERT 成功」的创建事实时提供。
 * `scopeLock`（可选）：只在调用方持有「本轮普通 INSERT 成功」的创建事实时提供。
 * 提供时在全部预检通过后、首条夹具 DELETE 之前，由专用代码按已核验的完整条件
 * 精确删除范围锁行（`deletedRows` 计数不含该行）；未提供时不发出任何范围锁语句。
 * 入向引用预检会豁免与本轮范围完全一致的那一行锁行（真实外键以 RESTRICT 指向
 * 公司行，专用步骤先删即满足顺序）；范围之外的锁行仍是账本外引用。
 *
 * 收尾规则：
 * - 连接、启动事务、库名核验、行核验、引用闭包、删除、提交与关闭统一在保护范围内；
 * - 回滚依据驱动实际 `isTransactionActive`，不依赖 `startTransaction()` 是否成功返回；
 * - 回滚失败或事务仍活动时销毁本轮独占连接，禁止把活动事务以普通 `release()` 回池；
 * - 主错误、回滚、销毁与释放错误分别保留，提交成功但释放失败仍明确失败。
 */
export const runOwnedFixtureCleanup = async (
  request: FixtureCleanupRequest,
): Promise<FixtureCleanupResult> => {
  const rows = dedupeRows(request.rows);
  if (rows.length === 0 && !request.scopeLock) {
    return { performed: false, deletedRows: 0 };
  }

  const errors: string[] = [];
  assertPhysicalCleanupConsent();
  const expectedDatabase = request.expectedDatabase ?? resolveAllowedE2eDatabases()[0] ?? '';
  const normalizedExpectedDatabase = expectedDatabase.trim();
  if (!normalizedExpectedDatabase) {
    throw new OwnedFixtureCleanupError(['缺少预期数据库名，拒绝执行清理']);
  }

  const poolQuery: QueryRunner = request.dataSource.createQueryRunner();
  let deletedRows = 0;
  let destroyAttempted = false;
  let connectionDestroyed = false;

  const destroyOnce = async (stage: string): Promise<void> => {
    if (destroyAttempted) return;
    destroyAttempted = true;
    const outcome = await destroyExclusiveQueryRunner(poolQuery);
    connectionDestroyed = outcome.destroyed;
    if (!connectionDestroyed) {
      errors.push(`${stage}销毁独占连接未完成：${outcome.reason ?? '未知原因'}`);
    }
  };

  try {
    await poolQuery.connect();
    await poolQuery.startTransaction();
    const actualDatabase = await assertManagerOnExpectedE2eDatabase(
      poolQuery.manager,
      normalizedExpectedDatabase,
    );
    // 先锁定并核验全部登记目标；随后是纯只读的解环计划静态预检（零写入）
    const lockedRows = await verifyRegisteredRows(poolQuery.manager, rows);
    const ringUnbindTargets = resolveRingUnbindTargets(rows, lockedRows, request.ringUnbinds ?? []);
    const inboundRelations = await readInboundForeignKeys(poolQuery.manager);
    await assertNoInboundReferences(
      poolQuery.manager,
      rows,
      lockedRows,
      inboundRelations,
      actualDatabase,
      request.scopeLock
        ? {
            installationId: request.scopeLock.scope.installationId,
            organizationId: request.scopeLock.scope.organizationId,
          }
        : undefined,
      // 只放行计划声明的精确边；账本外引用、同表其他行与其他列照常拒绝
      request.ringUnbinds ?? [],
    );
    await assertNoBusinessReferences(poolQuery.manager, lockedRows);
    for (const guard of request.referenceGuards ?? []) {
      const count = await countReferences(poolQuery.manager, guard, rows);
      if (count > 0) {
        throw new Error(
          `引用闭包存在账本外记录：${guard.label ?? `${guard.table}.${guard.column}`} 计数 ${count}`,
        );
      }
    }
    // 范围锁行：全部预检通过后才由专用代码按计划精确删除（先于夹具行与公司）。
    // 删除必须以本轮创建事实 + 唯一键/主键/入向引用预检为前提；未命中即整批回滚。
    if (request.scopeLock) {
      const managerQuery: ScopeLockQuery = (sql, parameters) =>
        poolQuery.manager.query(sql, parameters);
      const scopeLockPlan = await planScopeLockCleanup({
        query: managerQuery,
        scope: request.scopeLock.scope,
        creation: request.scopeLock.creation,
      });
      await deleteScopeLockRowByPlan(managerQuery, scopeLockPlan);
    }
    // 全部预检（行核验、解环静态预检、入向引用、业务引用、调用方守卫、scopeLock
    // 计划）通过后，才发出第一条解环 UPDATE；与后续 DELETE 同一事务，
    // affectedRows 不符合预期或后续任一步失败均整批回滚。
    await executeRingUnbinds(poolQuery.manager, ringUnbindTargets);
    deletedRows = await deleteRegisteredRows(poolQuery.manager, rows);
    await poolQuery.commitTransaction();
  } catch (error) {
    errors.push(`清理失败：${detailOf(error)}`);

    let rollbackFailed = false;
    if (poolQuery.isTransactionActive) {
      try {
        await poolQuery.rollbackTransaction();
      } catch (rollbackError) {
        rollbackFailed = true;
        errors.push(`回滚失败：${detailOf(rollbackError)}`);
      }
    }

    // 真实回滚失败与注入失败走同一路径：只要事务仍活动或回滚未成功，就销毁独占连接
    if (rollbackFailed || poolQuery.isTransactionActive) {
      await destroyOnce('回滚后');
    }
  } finally {
    if (!connectionDestroyed && !destroyAttempted) {
      if (poolQuery.isTransactionActive) {
        await destroyOnce('收尾时');
      } else {
        try {
          await poolQuery.release();
        } catch (closeError) {
          errors.push(`关闭清理连接失败：${detailOf(closeError)}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new OwnedFixtureCleanupError(errors);
  }
  return { performed: true, deletedRows };
};

export interface GuardedTransactionResult {
  readonly errors: readonly string[];
  /** 事务是否已成功提交；提交后的释放失败只让 errors 非空，不改变该事实 */
  readonly committed: boolean;
  /** 事务是否已实际回滚（仅 outcome=rollback 时有意义） */
  readonly rolledBack: boolean;
  /**
   * 是否仍可能留下未回滚的写入。
   *
   * 只在事务状态无法确认已结束、或独占连接销毁失败时为 true；
   * 回滚失败但独占连接已销毁时，服务端会终止该连接的事务，不视为可能残留。
   */
  readonly residualPossible: boolean;
}

/**
 * 受保护的独占连接收尾（事务回滚/销毁/释放共用同一实现）。
 *
 * - 依据驱动实际 `isTransactionActive` 决定是否回滚，而非调用方自报；
 * - 回滚失败或事务仍活动时销毁本轮独占连接，禁止把活动事务以普通 `release()` 回池；
 * - 不销毁共享连接池；回滚、销毁与释放错误分别保留。
 */
export interface ExclusiveRunnerSettlement {
  readonly errors: ReadonlyArray<string>;
  readonly rolledBack: boolean;
  readonly destroyAttempted: boolean;
  readonly connectionDestroyed: boolean;
}

export const settleExclusiveQueryRunner = async (params: {
  readonly runner: QueryRunner;
  readonly label: string;
  /** 是否在活动事务时先回滚；默认 true。 */
  readonly rollback?: boolean;
}): Promise<ExclusiveRunnerSettlement> => {
  const { runner, label, rollback = true } = params;
  const errors: string[] = [];
  let rolledBack = false;
  let rollbackFailed = false;
  let rollbackAttempted = false;
  let destroyAttempted = false;
  let connectionDestroyed = false;

  const destroyOnce = async (stage: string): Promise<void> => {
    if (destroyAttempted) return;
    destroyAttempted = true;
    const outcome = await destroyExclusiveQueryRunner(runner);
    connectionDestroyed = outcome.destroyed;
    if (!connectionDestroyed) {
      errors.push(`${stage}销毁独占连接未完成：${outcome.reason ?? '未知原因'}`);
    }
  };

  if (rollback && runner.isTransactionActive) {
    rollbackAttempted = true;
    try {
      await runner.rollbackTransaction();
      rolledBack = true;
    } catch (rollbackError) {
      rollbackFailed = true;
      errors.push(`${label}回滚失败：${detailOf(rollbackError)}`);
    }
    if (rollbackFailed || runner.isTransactionActive) {
      await destroyOnce(`${label}回滚后`);
    }
  }

  if (!connectionDestroyed && !destroyAttempted) {
    if (runner.isTransactionActive) {
      await destroyOnce(`${label}${rollbackAttempted ? '回滚后' : '收尾时'}`);
    } else {
      try {
        await runner.release();
      } catch (releaseError) {
        errors.push(`${label}释放失败：${detailOf(releaseError)}`);
      }
    }
  }

  return { errors, rolledBack, destroyAttempted, connectionDestroyed };
};

/**
 * 受保护的独占连接事务收尾（恢复写入等单事务场景复用）。
 *
 * - 连接、启动事务、业务写入、提交与关闭都在同一保护范围内；
 * - 回滚依据驱动实际 `isTransactionActive`，不依赖 `startTransaction()` 是否成功返回；
 * - 回滚失败或事务仍活动时销毁本轮独占连接，禁止把活动事务以普通 `release()` 回池；
 * - 不销毁共享连接池；主错误、回滚、销毁与释放错误分别保留；
 * - 提交成功但释放失败仍返回非空 errors，调用方不得据此宣称资源已释放。
 */
export const runGuardedQueryRunnerTransaction = async (params: {
  readonly createRunner: () => QueryRunner;
  readonly label: string;
  readonly work: (runner: QueryRunner) => Promise<void>;
  /** 成功路径的收尾方式；默认提交。rollback 用于“事务内验证、结束即回滚”的专项。 */
  readonly outcome?: 'commit' | 'rollback';
}): Promise<GuardedTransactionResult> => {
  const { createRunner, label, work, outcome = 'commit' } = params;
  const errors: string[] = [];
  const runner = createRunner();
  let committed = false;

  let primaryError: unknown;

  try {
    await runner.connect();
    await runner.startTransaction();
    await work(runner);
  } catch (error) {
    primaryError = error;
    errors.push(`${label}失败：${detailOf(error)}`);
  }

  if (primaryError === undefined && outcome === 'commit') {
    try {
      await runner.commitTransaction();
      committed = true;
    } catch (commitError) {
      primaryError = commitError;
      errors.push(`${label}提交失败：${detailOf(commitError)}`);
    }
  }

  const settlement = await settleExclusiveQueryRunner({
    runner,
    label,
    rollback: outcome === 'rollback' || primaryError !== undefined || !committed,
  });
  errors.push(...settlement.errors);

  const residualPossible =
    runner.isTransactionActive || (settlement.destroyAttempted && !settlement.connectionDestroyed);
  return {
    errors,
    committed,
    rolledBack: settlement.rolledBack,
    residualPossible,
  };
};

/**
 * 只读残留核对：本轮登记行与待核验记录是否仍存在。
 * 待核验记录即使解析失败也参与核对，避免已提交资源因回读失败从结果中消失。
 */
export const assertRegisteredRowsAbsent = async (
  dataSource: DataSource,
  rows: readonly OwnedFixtureRow[],
  pending: readonly PendingFixtureRow[] = [],
): Promise<string[]> => {
  const residue: string[] = [];
  for (const row of rows) {
    const conditions = buildKeyConditions(row.table);
    const parameters = primaryKeyOf(row.table).map((column) => row.key[column]);
    const result: Array<{ total: number | string }> = await dataSource.query(
      `SELECT COUNT(*) AS total FROM ${quoteIdentifier(row.table)} WHERE ${conditions}`,
      parameters,
    );
    if (Number(result[0]?.total ?? 0) > 0) {
      residue.push(displayOf(row.table, row.key));
    }
  }
  for (const row of pending) {
    const columns = Object.keys(row.naturalKey);
    const conditions = columns.map((column) => `${quoteIdentifier(column)} <=> ?`).join(' AND ');
    const parameters = columns.map((column) => row.naturalKey[column]);
    const result: Array<{ total: number | string }> = await dataSource.query(
      `SELECT COUNT(*) AS total FROM ${quoteIdentifier(row.table)} WHERE ${conditions}`,
      parameters,
    );
    if (Number(result[0]?.total ?? 0) > 0) {
      residue.push(`待核验 ${displayPendingOf(row.table, row.naturalKey)}`);
    }
  }
  return residue;
};

/* -------------------------------------------------------------------------- */
/* 统一收尾                                                                    */
/* -------------------------------------------------------------------------- */

export interface TeardownStep {
  readonly label: string;
  readonly run: () => unknown;
}

/**
 * 顺序执行全部收尾步骤，任一失败不阻断后续步骤。
 * 用于保证清理、残留查询、资源关闭分别执行且错误全部保留。
 */
export const runTeardownSteps = async (steps: readonly TeardownStep[]): Promise<string[]> => {
  const errors: string[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      errors.push(`${step.label}失败：${detailOf(error)}`);
    }
  }
  return errors;
};

export interface TeardownFailureReport {
  readonly primaryError?: unknown;
  readonly teardownErrors: readonly string[];
}

export const describeTeardownFailure = (report: TeardownFailureReport): string | null => {
  const parts: string[] = [];
  if (report.primaryError !== undefined && report.primaryError !== null) {
    parts.push(`主流程失败：${detailOf(report.primaryError)}`);
  }
  if (report.teardownErrors.length > 0) {
    parts.push(`此外清理失败——${report.teardownErrors.join('；')}`);
  }
  return parts.length > 0 ? parts.join('；') : null;
};

/**
 * 执行统一收尾并聚合错误：主流程错误与全部收尾错误同时保留，不相互覆盖。
 */
export const finalizeFixtureTeardown = async (request: {
  readonly primaryError?: unknown;
  readonly steps: readonly TeardownStep[];
}): Promise<void> => {
  const teardownErrors = await runTeardownSteps(request.steps);
  const message = describeTeardownFailure({
    primaryError: request.primaryError,
    teardownErrors,
  });
  if (message) {
    throw new Error(message);
  }
};

/* -------------------------------------------------------------------------- */
/* 内部比较工具                                                                 */
/* -------------------------------------------------------------------------- */

const normalizeValue = (value: unknown): string => {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (Buffer.isBuffer(value)) return `buffer:${value.toString('hex')}`;
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (typeof value === 'string') return `string:${value}`;
  if (typeof value === 'number' || typeof value === 'boolean')
    return `${typeof value}:${String(value)}`;
  if (Array.isArray(value)) return `array:${value.map((item) => normalizeValue(item)).join(',')}`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted = Object.keys(record)
      .sort()
      .map((key) => `${key}=${normalizeValue(record[key])}`)
      .join(',');
    return `object:${sorted}`;
  }
  if (typeof value === 'symbol') return `symbol:${value.toString()}`;
  return `unhandled:${typeof value}`;
};

function nullSafeEqual(actual: unknown, expected: unknown): boolean {
  return normalizeValue(actual) === normalizeValue(expected);
}

const formatValue = (value: unknown): string => {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<buffer:${value.length}>`;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'symbol') return value.toString();
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'function'
  ) {
    // 与 normalizeValue 的类型覆盖保持一致：基本类型直接展示真实值，
    // 否则两个不同字符串会被误报成相同的 unhandled:string，掩盖差异
    return String(value);
  }
  return `unhandled:${typeof value}`;
};
