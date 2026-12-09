// test/utils/e2e-scope-lock-ownership.ts

/**
 * `local_write_scope_lock` 收尾的**只读**归属预检（Issue #11 S2 补充）。
 *
 * 定位：生产写入路径会为「本机安装标识 × 公司数据区」在业务事务内建立一行范围锁载体。
 * 该行以 `ON DELETE RESTRICT` 指向公司，共享清理器又不把它列为可删除表 ⇒ 夹具公司在
 * 收尾时被入向引用挡住。本模块只回答"这一行能否被本轮认领"，不提供任何执行能力：
 *
 * - 全模块只有固定语句的读取与 `SELECT … FOR UPDATE`（锁定读不是写入）；
 * - **没有** `UPDATE` / `DELETE`，不接受任意 SQL 回调，也不扩大共享清理器的可删除表；
 * - 只有拿到「本轮亲自插入且驱动回报 1 行」的创建事实才可能返回计划；
 * - 计划对象 `status: 'PLANNED_ONLY'`，执行需在下一轮另行授权后接入。
 *
 * 归属证据口径：
 * - 造数前不存在只能证明一个时间点的事实，**不能**排除之后的并发写入者 ⇒ 不能单独认领；
 * - `INSERT IGNORE` 的 `affectedRows=0` 只表示"本次未插入"（重复键被忽略），
 *   不能自动当成"本轮插入成功"；生产服务也不回传该结果，测试不得据此认领；
 * - 收尾时回读到的行只用于**比对**，不能反过来作为归属证据；
 * - 唯一键 `(installation_id, organization_id)` 保证同一范围至多一行 ⇒
 *   "本轮普通 INSERT 成功"即"该键上的行由本轮建立"，其余写入者只可能使用它。
 */

export const SCOPE_LOCK_TABLE = 'local_write_scope_lock';
export const SCOPE_LOCK_UNIQUE_KEY = 'uk_local_write_scope_lock_scope';
export const SCOPE_LOCK_PRIMARY_KEY = 'PRIMARY';

/** 固定列集合；多一列或少一列都按结构漂移拒绝（失败关闭） */
const SCOPE_LOCK_COLUMNS = ['id', 'installation_id', 'organization_id', 'created_at'] as const;

export type ScopeLockQuery = (sql: string, parameters?: unknown[]) => Promise<unknown>;

export interface ScopeLockScope {
  readonly installationId: string;
  readonly organizationId: number;
}

/**
 * 本轮创建事实：唯一可接受的形态是**普通 INSERT** 且驱动明确回报插入 1 行。
 * `rowId` 来自驱动 `insertId`，不作为回读值使用。
 */
export interface ScopeLockCreationFact {
  readonly source: 'ROUND_PLAIN_INSERT';
  readonly rowId: string;
  readonly affectedRows: 1;
}

/** 待确认的删除计划：只描述目标与顺序，不携带可执行语句 */
export interface ScopeLockCleanupPlan {
  readonly status: 'PLANNED_ONLY';
  readonly table: typeof SCOPE_LOCK_TABLE;
  /** 精确删除的唯一键 + 本轮插入 ID */
  readonly where: Readonly<{
    id: string;
    installation_id: string;
    organization_id: number;
  }>;
  readonly expected: Readonly<{ installation_id: string; organization_id: number }>;
  /** 必须先于夹具行与公司删除（外键 ON DELETE RESTRICT） */
  readonly order: 'BEFORE_FIXTURE_ROWS_AND_ORGANIZATION';
}

const failure = (stage: string, detail: string): Error =>
  new Error(`[scope-lock] 阶段=${stage} 拒绝：${detail}`);

const asRecordRows = (value: unknown, stage: string): Array<Record<string, unknown>> => {
  if (!Array.isArray(value)) {
    throw failure(stage, `驱动未返回行数组（实际 ${typeof value}）`);
  }
  return value as Array<Record<string, unknown>>;
};

const textOf = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
};

/** 安装标识是 char(36)：去空白后必须非空且不超长，避免用空白值匹配到别的范围 */
const requireInstallationId = (value: string, stage: string): string => {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 36) {
    throw failure(stage, `installation_id 非法（长度 ${trimmed.length}）`);
  }
  return trimmed;
};

const requireOrganizationId = (value: number, stage: string): number => {
  if (!Number.isInteger(value) || value <= 0) {
    throw failure(stage, `organization_id 非法：${String(value)}`);
  }
  return value;
};

/** 从驱动返回的 insertId 生成创建事实：只接受正整数或纯数字字符串 */
const requireRowId = (value: unknown, stage: string): string => {
  const text = textOf(value);
  if (text === null || !/^[1-9][0-9]*$/.test(text)) {
    throw failure(stage, `insertId 非法：${String(value)}`);
  }
  return text;
};

/**
 * 造数前只读预检：目标范围行必须不存在。
 *
 * 命中即拒绝，且拒绝早于任何夹具写入。注意：通过**不等于**获得了归属证明，
 * 这只是"某一时刻不存在"，不能取代 `recordScopeLockCreationFact`。
 */
export const assertScopeLockAbsent = async (
  query: ScopeLockQuery,
  scope: ScopeLockScope,
): Promise<void> => {
  const installationId = requireInstallationId(scope.installationId, '造数前预检');
  const organizationId = requireOrganizationId(scope.organizationId, '造数前预检');
  const rows = asRecordRows(
    await query(
      `SELECT id FROM \`${SCOPE_LOCK_TABLE}\`
        WHERE \`installation_id\` = ? AND \`organization_id\` = ?
        LIMIT 2`,
      [installationId, organizationId],
    ),
    '造数前预检',
  );
  if (rows.length > 0) {
    throw failure(
      '造数前预检',
      `范围行先于本轮存在：${rows.map((row) => `id=${String(row.id)}`).join(', ')}` +
        `（installation_id=${installationId}，organization_id=${organizationId}）`,
    );
  }
};

/**
 * 由**普通 INSERT** 的驱动结果建立创建事实。
 *
 * - `affectedRows` 必须恰为 1：0 表示本次没有插入（重复键被忽略或语句被忽略），
 *   不能当成"本轮插入成功"；缺字段同样拒绝；
 * - `insertId` 必须是正整数：用于后续按 `id` 精确比对，替代"清理时回读认领"。
 */
export const recordScopeLockCreationFact = (result: {
  readonly affectedRows?: unknown;
  readonly insertId?: unknown;
}): ScopeLockCreationFact => {
  if (Number(result.affectedRows) !== 1) {
    throw failure(
      '创建事实',
      `未证明本轮插入成功：affectedRows=${String(result.affectedRows)}` +
        '（INSERT IGNORE 的 0 行只表示本次未插入，不能作为归属证据）',
    );
  }
  return {
    source: 'ROUND_PLAIN_INSERT',
    rowId: requireRowId(result.insertId, '创建事实'),
    affectedRows: 1,
  };
};

const readColumnFacts = async (query: ScopeLockQuery): Promise<string[]> => {
  const rows = asRecordRows(
    await query(
      `SELECT COLUMN_NAME AS column_name
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${SCOPE_LOCK_TABLE}'
        ORDER BY ORDINAL_POSITION`,
    ),
    '结构预检',
  );
  return rows.map((row) => textOf(row.column_name) ?? '');
};

interface IndexFact {
  readonly indexName: string;
  readonly nonUnique: number;
  readonly columns: string[];
}

const readIndexFacts = async (query: ScopeLockQuery): Promise<IndexFact[]> => {
  const rows = asRecordRows(
    await query(
      `SELECT INDEX_NAME AS index_name, NON_UNIQUE AS non_unique,
              SEQ_IN_INDEX AS seq_in_index, COLUMN_NAME AS column_name
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${SCOPE_LOCK_TABLE}'
        ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    ),
    '结构预检',
  );
  const byName = new Map<string, { nonUnique: number; columns: string[] }>();
  for (const row of rows) {
    const indexName = textOf(row.index_name);
    const column = textOf(row.column_name);
    if (indexName === null || column === null) {
      throw failure('结构预检', '索引元数据不完整');
    }
    const group = byName.get(indexName) ?? { nonUnique: Number(row.non_unique), columns: [] };
    group.columns.push(column);
    byName.set(indexName, group);
  }
  return [...byName.entries()].map(([indexName, fact]) => ({ indexName, ...fact }));
};

const assertScopeLockStructure = async (query: ScopeLockQuery): Promise<void> => {
  const columns = await readColumnFacts(query);
  const expected = [...SCOPE_LOCK_COLUMNS].sort();
  const actual = [...columns].sort();
  if (
    actual.length !== expected.length ||
    !expected.every((column, index) => column === actual[index])
  ) {
    throw failure(
      '结构预检',
      `列集合与预期不一致：预期 ${expected.join(', ')}，实际 ${actual.join(', ')}`,
    );
  }

  const indexes = await readIndexFacts(query);
  const primary = indexes.find((index) => index.indexName === SCOPE_LOCK_PRIMARY_KEY);
  if (!primary || primary.columns.length !== 1 || primary.columns[0] !== 'id') {
    throw failure(
      '结构预检',
      `主键结构不符：预期 (id)，实际 ${primary ? `(${primary.columns.join(', ')})` : '(缺失)'}`,
    );
  }
  const scopeKey = indexes.find((index) => index.indexName === SCOPE_LOCK_UNIQUE_KEY);
  if (
    !scopeKey ||
    scopeKey.nonUnique !== 0 ||
    scopeKey.columns.length !== 2 ||
    scopeKey.columns[0] !== 'installation_id' ||
    scopeKey.columns[1] !== 'organization_id'
  ) {
    throw failure(
      '结构预检',
      `唯一键 ${SCOPE_LOCK_UNIQUE_KEY} 不符：预期 (installation_id, organization_id) 唯一，` +
        `实际 ${
          scopeKey ? `(${scopeKey.columns.join(', ')}，nonUnique=${scopeKey.nonUnique})` : '(缺失)'
        }`,
    );
  }
  const unexpectedUnique = indexes.filter(
    (index) =>
      index.indexName !== SCOPE_LOCK_PRIMARY_KEY &&
      index.indexName !== SCOPE_LOCK_UNIQUE_KEY &&
      index.nonUnique === 0 &&
      index.columns.some((column) => column === 'installation_id' || column === 'organization_id'),
  );
  if (unexpectedUnique.length > 0) {
    throw failure(
      '结构预检',
      `出现台账外的唯一键：${unexpectedUnique
        .map((index) => `${index.indexName}(${index.columns.join(', ')})`)
        .join('、')}（会改变"同一范围至多一行"的前提）`,
    );
  }
};

interface InboundRelation {
  readonly constraintName: string;
  readonly childSchema: string;
  readonly childTable: string;
  readonly childColumn: string;
  readonly parentColumn: string;
}

/**
 * 入向引用：以目标库实际外键为底线，核对"有没有别的表引用这行"。
 *
 * 当前迁移里没有任何表引用 `local_write_scope_lock`；一旦出现（无论同库还是跨 schema），
 * 都说明删除资格建立在未知关系上 ⇒ 保留现场并拒绝。
 */
const readInboundRelations = async (query: ScopeLockQuery): Promise<InboundRelation[]> => {
  const rows = asRecordRows(
    await query(
      `SELECT CONSTRAINT_NAME AS constraint_name, TABLE_SCHEMA AS child_schema,
              TABLE_NAME AS child_table, COLUMN_NAME AS child_column,
              REFERENCED_COLUMN_NAME AS parent_column
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE REFERENCED_TABLE_SCHEMA = DATABASE()
          AND REFERENCED_TABLE_NAME = '${SCOPE_LOCK_TABLE}'
        ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
    ),
    '入向引用预检',
  );
  return rows.map((row) => {
    const constraintName = textOf(row.constraint_name);
    const childSchema = textOf(row.child_schema);
    const childTable = textOf(row.child_table);
    const childColumn = textOf(row.child_column);
    const parentColumn = textOf(row.parent_column);
    if (
      constraintName === null ||
      childSchema === null ||
      childTable === null ||
      childColumn === null ||
      parentColumn === null
    ) {
      throw failure('入向引用预检', '入向外键元数据不完整');
    }
    return { constraintName, childSchema, childTable, childColumn, parentColumn };
  });
};

/**
 * 收尾前只读预检，返回待确认的删除计划。
 *
 * 执行顺序（全部只读，`FOR UPDATE` 为锁定读）：
 * 1. 创建事实必须存在：缺失即视为"无法排除之后的外部写入者"，直接拒绝；
 * 2. 结构与唯一键：列集合、主键、范围唯一键必须与预期一致；
 * 3. 按唯一键 `SELECT … FOR UPDATE`：必须恰好 1 行，`id` 与本轮插入 ID 一致，
 *    两列归属事实与登记一致；
 * 4. 入向引用：出现任何引用关系即拒绝（本表预期没有入边）。
 *
 * 任一步不通过都会在**任何**破坏性语句之前抛错；本函数不写库。
 */
export const planScopeLockCleanup = async (params: {
  readonly query: ScopeLockQuery;
  readonly scope: ScopeLockScope;
  readonly creation: ScopeLockCreationFact | null | undefined;
}): Promise<ScopeLockCleanupPlan> => {
  const installationId = requireInstallationId(params.scope.installationId, '归属预检');
  const organizationId = requireOrganizationId(params.scope.organizationId, '归属预检');
  const creation = params.creation;
  if (!creation) {
    throw failure(
      '归属预检',
      '无法证明本轮唯一写入者：缺少"本轮普通 INSERT 成功"的创建事实；' +
        '造数前不存在与收尾时回读结果都不能排除之后的外部写入',
    );
  }
  if (creation.affectedRows !== 1 || creation.source !== 'ROUND_PLAIN_INSERT') {
    throw failure('归属预检', '创建事实形态非法：只接受本轮普通 INSERT 且回报 1 行');
  }

  await assertScopeLockStructure(params.query);

  const locked = asRecordRows(
    await params.query(
      `SELECT id, installation_id, organization_id, created_at
         FROM \`${SCOPE_LOCK_TABLE}\`
        WHERE \`installation_id\` = ? AND \`organization_id\` = ?
        FOR UPDATE`,
      [installationId, organizationId],
    ),
    '行核验',
  );
  if (locked.length !== 1) {
    throw failure('行核验', `按唯一键命中 ${locked.length} 行（期望恰好 1 行）`);
  }
  const row = locked[0];
  const rowId = textOf(row.id);
  if (rowId === null || rowId !== creation.rowId) {
    throw failure(
      '行核验',
      `范围行 ID 与本轮插入不一致：登记=${creation.rowId}，实际=${String(row.id)}`,
    );
  }
  if (textOf(row.installation_id) !== installationId) {
    throw failure(
      '行核验',
      `installation_id 漂移：预期=${installationId}，实际=${String(row.installation_id)}`,
    );
  }
  if (Number(row.organization_id) !== organizationId) {
    throw failure(
      '行核验',
      `organization_id 漂移：预期=${organizationId}，实际=${String(row.organization_id)}`,
    );
  }
  if (row.created_at === null || row.created_at === undefined) {
    throw failure('行核验', 'created_at 为空：无法确认该行由本轮写入建立');
  }

  const inbound = await readInboundRelations(params.query);
  if (inbound.length > 0) {
    throw failure(
      '入向引用预检',
      `存在台账外引用：${inbound
        .map(
          (relation) =>
            `${relation.constraintName}（${relation.childSchema}.${relation.childTable}.` +
            `${relation.childColumn} → ${relation.parentColumn}）`,
        )
        .join('、')}`,
    );
  }

  return {
    status: 'PLANNED_ONLY',
    table: SCOPE_LOCK_TABLE,
    where: {
      id: creation.rowId,
      installation_id: installationId,
      organization_id: organizationId,
    },
    expected: { installation_id: installationId, organization_id: organizationId },
    order: 'BEFORE_FIXTURE_ROWS_AND_ORGANIZATION',
  };
};

/**
 * 读取本机安装标识：`local_installation` 是单行表（`chk_local_installation_singleton`）。
 * 没有落库安装身份时返回 null：此时生产写入侧不建立范围行，本轮无需认领。
 */
export const readScopeLockInstallationId = async (
  query: ScopeLockQuery,
): Promise<string | null> => {
  const rows = asRecordRows(
    await query('SELECT installation_id FROM local_installation WHERE id = 1'),
    '安装标识读取',
  );
  if (rows.length === 0) return null;
  if (rows.length !== 1) {
    throw failure('安装标识读取', `local_installation(id=1) 命中 ${rows.length} 行`);
  }
  const installationId = textOf(rows[0].installation_id);
  if (installationId === null) {
    throw failure('安装标识读取', 'installation_id 不是标量文本');
  }
  return requireInstallationId(installationId, '安装标识读取');
};

/** 事务上下文的最小形态：只需要 `query`；方法调用形式保留驱动 `this` 绑定 */
export interface ScopeLockManager {
  readonly query: (sql: string, parameters?: unknown[]) => Promise<unknown>;
}

/**
 * 专用精确删除：**只接受** `planScopeLockCleanup` 产出的计划，按完整已核验条件
 * （`id` + `installation_id` + `organization_id`）删除，并断言 `affectedRows = 1`。
 *
 * 这是本模块唯一的写语句入口：不接受任意 SQL，不接受表名/条件替换；
 * 计划状态或目标表不符时在**任何语句之前**拒绝。调用方必须在同一事务内执行，
 * 由事务保证后续失败时本删除随之回滚。
 */
export const deleteScopeLockRowByPlan = async (
  query: ScopeLockQuery,
  plan: ScopeLockCleanupPlan,
): Promise<void> => {
  if (plan.status !== 'PLANNED_ONLY') {
    throw failure(
      '计划状态',
      `计划状态非法：${String(plan.status)}，只允许 PLANNED_ONLY 计划进入删除`,
    );
  }
  if (plan.table !== SCOPE_LOCK_TABLE) {
    throw failure('计划目标表', `计划目标表非法：${String(plan.table)}，拒绝按其它表执行删除`);
  }
  const result = (await query(
    `DELETE FROM \`${SCOPE_LOCK_TABLE}\`
      WHERE \`id\` = ? AND \`installation_id\` = ? AND \`organization_id\` = ?`,
    [plan.where.id, plan.where.installation_id, plan.where.organization_id],
  )) as { affectedRows?: number } | undefined;
  if (Number(result?.affectedRows ?? 0) !== 1) {
    throw failure(
      '精确删除',
      `范围锁行删除未命中（affectedRows=${String(result?.affectedRows ?? 0)}），` +
        '保留现场并交由事务回滚',
    );
  }
};

/**
 * 窄范围收尾步骤（供共享清理事务在**全部夹具预检通过后、首条 DELETE 前**调用）：
 * 先做只读预检生成计划，再按计划精确删除本行。
 *
 * 预检失败 ⇒ 零 UPDATE、零 DELETE；删除未命中 ⇒ 抛错交由调用方事务整体回滚。
 * 本函数不开启事务、不提交，事务边界归调用方所有。
 */
export const runScopeLockCleanupStep = async (params: {
  readonly manager: ScopeLockManager;
  readonly scope: ScopeLockScope;
  readonly creation: ScopeLockCreationFact | null | undefined;
}): Promise<void> => {
  const plan = await planScopeLockCleanup({
    query: (sql, parameters) => params.manager.query(sql, parameters),
    scope: params.scope,
    creation: params.creation,
  });
  await deleteScopeLockRowByPlan((sql, parameters) => params.manager.query(sql, parameters), plan);
};
