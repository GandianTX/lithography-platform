import { FindOperator } from 'typeorm';

import { BACKUP_RESTORE_TABLE_ORDER } from '@core/local-runtime/policy/protected-backup.policy';
import { createTypeOrmPersistenceTransactionContext } from '@src/infrastructure/database/transaction/typeorm-persistence-transaction-context';
import { LocalRestoreRecordWriterService } from '@src/modules/lithography/local-restore-record.writer';

import { asPinoLogger, createTestPinoLogger } from './test-pino-logger';

type RepoStub = {
  /** 实体类型标识：写入实现用它向**事务 manager** 取仓储（注入仓储只是兜底） */
  target: string;
  createQueryBuilder: jest.Mock;
  find: jest.Mock;
  insert: jest.Mock;
  update: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
};

function repoStub(target = 'entity'): RepoStub {
  return {
    target,
    find: jest.fn().mockResolvedValue([]),
    createQueryBuilder: jest.fn((): Record<string, unknown> => {
      const builder: Record<string, unknown> = {
        withDeleted: jest.fn(() => builder),
        setLock: jest.fn(() => builder),
        whereInIds: jest.fn(() => builder),
        where: jest.fn(() => builder),
        orderBy: jest.fn(() => builder),
        limit: jest.fn(() => builder),
        getCount: jest.fn().mockResolvedValue(0),
        getRawOne: jest.fn().mockResolvedValue(null),
        getMany: jest.fn().mockResolvedValue([]),
        getRawMany: jest.fn().mockResolvedValue([]),
        select: jest.fn(() => builder),
        addSelect: jest.fn(() => builder),
        delete: jest.fn(() => ({
          whereInIds: () => ({ execute: jest.fn().mockResolvedValue({ affected: 0 }) }),
        })),
        // 打断循环外键用的 UPDATE 链（update → set → where → execute）
        update: jest.fn(() => builder),
        set: jest.fn(() => builder),
        execute: jest.fn().mockResolvedValue({ affected: 0 }),
      };
      return builder;
    }),
    insert: jest.fn().mockResolvedValue({ identifiers: [] }),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockResolvedValue({}),
    create: jest.fn((row: Record<string, unknown>) => row),
  };
}

/**
 * 恢复写入覆盖的表（按外键顺序，与 core 的 `BACKUP_RESTORE_TABLE_ORDER` 同源）。
 *
 * 2026-11-23 新计划第 03 项：外键闭包补齐 12 张表（G21）
 * ——缺任何一张，清空父行时都会被范围外的残留子行挡住（真实库外键失败）。
 */
const TABLE_NAMES = [
  'stored_file',
  'repair_request_intake',
  'repair_request',
  'repair_request_revision',
  'intake_analysis_attempt',
  'maintenance_report',
  'maintenance_report_version',
  'maintenance_report_attachment',
  'maintenance_report_version_attachment',
  'maintenance_report_alarm',
  'maintenance_report_step',
  'maintenance_report_fault',
  'maintenance_report_review',
  'reference_document',
  'reference_document_revision',
  'reference_document_case_detail',
  'ai_conversation',
  'ai_message',
  'ai_message_analysis',
  'ai_report',
  'engineer_response',
  'repair_process_entry',
  'repair_request_diagnostic_step',
  'repair_request_fault_panel',
  'local_upload_task',
] as const;

function buildRepositories() {
  const repos = Object.fromEntries(TABLE_NAMES.map((table) => [table, repoStub(table)])) as Record<
    (typeof TABLE_NAMES)[number],
    RepoStub
  >;
  return repos;
}

export function buildWriter(
  options: {
    repositories?: ReturnType<typeof buildRepositories>;
    transactionRunner?: unknown;
    fileStorage?: unknown;
  } = {},
) {
  const repositories = options.repositories ?? buildRepositories();
  // 事务上下文必须绑定到**真实可解析的 manager**：写入实现按上下文取事务内仓储，
  // 这里用假 manager 把实体标识映射回同一批仓储桩（并记录取用次数，供断言"同一 manager"）。
  const repositoryByTarget = new Map<string, RepoStub>(
    Object.values(repositories).map((repo) => [repo.target, repo]),
  );
  const manager = {
    connection: {
      entityMetadatas: [
        ['repair_request', 'intakeId', 'repair_request_intake', 'id'],
        ['repair_request_intake', 'convertedRequestId', 'repair_request', 'id'],
        ['repair_request_intake', 'fileId', 'stored_file', 'fileId'],
        ['repair_request', 'maintenanceAttachmentFileId', 'stored_file', 'fileId'],
        ['repair_process_entry', 'fileId', 'stored_file', 'fileId'],
        ['repair_process_entry', 'requestId', 'repair_request', 'id'],
        ['intake_analysis_attempt', 'intakeId', 'repair_request_intake', 'id'],
      ].map(([tableName, key, parent, reference]) => ({
        tableName,
        target: tableName,
        foreignKeys: [
          {
            columns: [{ propertyName: key }],
            referencedColumns: [{ propertyName: reference }],
            referencedEntityMetadata: { tableName: parent },
          },
        ],
      })),
    },
    getRepository: jest.fn((target: unknown) => repositoryByTarget.get(String(target))),
  };
  // `null` 是"端口缺席"的显式取值（不可用 `??`：null 会被当成未提供）
  const transactionRunner =
    options.transactionRunner === undefined
      ? ({
          run: jest.fn((fn: (ctx: unknown) => Promise<unknown>) =>
            fn(createTypeOrmPersistenceTransactionContext(manager as never)),
          ),
        } as never)
      : options.transactionRunner;
  const fileStorage: unknown = options.fileStorage ?? {
    save: jest.fn().mockResolvedValue('new-ref.bin'),
    open: jest.fn(() => {
      throw new Error('本机没有该引用');
    }),
    delete: jest.fn().mockResolvedValue(undefined),
    verifyIntegrity: jest.fn().mockResolvedValue(false),
  };

  const service = new LocalRestoreRecordWriterService(
    repositories.repair_request as never,
    repositories.repair_request_revision as never,
    repositories.maintenance_report as never,
    repositories.maintenance_report_version as never,
    repositories.maintenance_report_attachment as never,
    repositories.maintenance_report_version_attachment as never,
    repositories.maintenance_report_alarm as never,
    repositories.maintenance_report_step as never,
    repositories.maintenance_report_fault as never,
    repositories.reference_document as never,
    repositories.reference_document_revision as never,
    repositories.stored_file as never,
    repositories.local_upload_task as never,
    repositories.repair_request_intake as never,
    repositories.intake_analysis_attempt as never,
    repositories.repair_process_entry as never,
    repositories.repair_request_diagnostic_step as never,
    repositories.repair_request_fault_panel as never,
    repositories.maintenance_report_review as never,
    repositories.reference_document_case_detail as never,
    repositories.ai_conversation as never,
    repositories.ai_message as never,
    repositories.ai_message_analysis as never,
    repositories.ai_report as never,
    repositories.engineer_response as never,
    fileStorage as never,
    transactionRunner as never,
    asPinoLogger(createTestPinoLogger()),
  );
  return {
    service,
    repositories,
    transactionRunner: transactionRunner as { run: jest.Mock },
    fileStorage,
    manager,
  };
}

/** In-memory repository boundary for Issue #58. Predicates run on live rows, not canned results. */
type ScopeTable =
  | 'repair_request'
  | 'repair_request_intake'
  | 'intake_analysis_attempt'
  | 'stored_file'
  | 'repair_process_entry';
type Row = Record<string, unknown>;
type ScopeRows = Partial<Record<ScopeTable, Row[]>>;

const scopeTables = [
  'repair_request',
  'repair_request_intake',
  'intake_analysis_attempt',
  'stored_file',
  'repair_process_entry',
] as const;
const isScopeTable = (value: string): value is ScopeTable =>
  scopeTables.some((table) => table === value);
const physicalColumns: Record<string, string> = {
  id: 'id',
  owner_organization_id: 'ownerOrganizationId',
  service_organization_id: 'serviceOrganizationId',
  converted_request_id: 'convertedRequestId',
  intake_id: 'intakeId',
  request_id: 'requestId',
  file_id: 'fileId',
};

export const S1_A = 4;
export const S1_B = 9;

export function s1CrossCompanyRows(): ScopeRows {
  return {
    repair_request: [
      {
        id: 101,
        intakeId: 201,
        ownerOrganizationId: S1_A,
        customerOrganizationId: S1_A,
        serviceOrganizationId: S1_B,
      },
    ],
    repair_request_intake: [
      {
        id: 201,
        convertedRequestId: 101,
        serviceOrganizationId: S1_B,
        customerOrganizationId: S1_A,
      },
    ],
    intake_analysis_attempt: [{ id: 301, intakeId: 201 }],
  };
}

export function s1Payload(rows: ScopeRows) {
  return Object.fromEntries(
    BACKUP_RESTORE_TABLE_ORDER.map((table) => [
      table,
      isScopeTable(table) ? (rows[table] ?? []) : [],
    ]),
  );
}

export function s1ScopeStore(initial: ScopeRows) {
  const rows = structuredClone(initial);
  const writes: { operation: string; table: string; ids: unknown[] }[] = [];
  const key = (table: ScopeTable, row: Row) => row[table === 'stored_file' ? 'fileId' : 'id'];
  const values = (table: ScopeTable) => (rows[table] ??= []);
  const value = (row: Row, column: string) => {
    const property = physicalColumns[column];
    if (property === undefined) {
      throw new Error('Unsupported test column: ' + column);
    }
    return row[property];
  };

  // The small SQL subset emitted by the current production predicate and unlink update.
  // Refuse unknown predicates instead of making the regression pass by guessing.
  function matches(row: Row, predicate: string, organizationId: number): boolean {
    if (predicate.includes('SELECT 1 FROM repair_request rr')) {
      const orders = values('repair_request');
      const forward = orders.find((order) => order.intakeId === row.id);
      const reverse = orders.find((order) => order.id === row.convertedRequestId);
      const mutual =
        forward !== undefined &&
        forward.id === row.convertedRequestId &&
        forward.ownerOrganizationId != null;
      if (predicate.startsWith('(t.service_organization_id')) {
        return (
          (row.serviceOrganizationId === organizationId ||
            forward?.ownerOrganizationId === organizationId ||
            reverse?.ownerOrganizationId === organizationId) &&
          !(
            mutual ||
            (forward === undefined &&
              row.convertedRequestId == null &&
              row.serviceOrganizationId != null)
          )
        );
      }
      if (predicate.startsWith('(EXISTS')) {
        return mutual
          ? forward.ownerOrganizationId === organizationId
          : forward === undefined &&
              row.convertedRequestId == null &&
              row.serviceOrganizationId === organizationId;
      }
    }
    const eq = /^(?:\w+\.)?(\w+) = :organizationId$/.exec(predicate);
    if (eq?.[1] !== undefined) {
      return value(row, eq[1]) === organizationId;
    }
    const parent = /^(?:\w+\.)?(\w+) IN \(SELECT p\.id FROM (\w+) p WHERE (.*)\)$/.exec(predicate);
    if (parent?.[1] !== undefined && parent[2] !== undefined && parent[3] !== undefined) {
      const [, column, table, childPredicate] = parent;
      if (
        typeof column === 'string' &&
        typeof table === 'string' &&
        isScopeTable(table) &&
        typeof childPredicate === 'string'
      ) {
        const reference = value(row, column);
        return (
          reference != null &&
          values(table).some(
            (candidate) =>
              candidate.id === reference && matches(candidate, childPredicate, organizationId),
          )
        );
      }
    }
    throw new Error('Unsupported test predicate: ' + predicate);
  }

  const repositories = buildRepositories();
  for (const table of Object.keys(repositories) as (keyof typeof repositories)[]) {
    const repo = repositories[table];
    if (!isScopeTable(table)) {
      const create = repo.createQueryBuilder.getMockImplementation();
      repo.createQueryBuilder.mockImplementation(() => {
        const builder = create?.() as { delete: jest.Mock };
        builder.delete.mockReturnValue({
          execute: jest.fn(() => {
            writes.push({ operation: 'delete', table, ids: [] });
            return Promise.resolve({ affected: 0 });
          }),
        });
        return builder;
      });
      continue;
    }
    repo.find.mockImplementation(({ where }: { where: Row | Row[] }) => {
      const tests = Array.isArray(where) ? where : [where];
      return Promise.resolve(
        structuredClone(
          values(table).filter((row) =>
            tests.some((test) =>
              Object.entries(test).every(([property, condition]) =>
                condition instanceof FindOperator && condition.type === 'in'
                  ? (condition.value as unknown[]).includes(row[property])
                  : row[property] === condition,
              ),
            ),
          ),
        ),
      );
    });
    repo.createQueryBuilder.mockImplementation(() => {
      let predicate = '';
      let organizationId = 0;
      let changes: Row = {};
      let fixedKeys: Row[] | null = null;
      const selected = () =>
        values(table).filter((row) =>
          fixedKeys === null
            ? matches(row, predicate, organizationId)
            : fixedKeys.some((key) =>
                Object.entries(key).every(([field, id]) => row[field] === id),
              ),
        );
      const query = {
        withDeleted: () => query,
        setLock: () => query,
        whereInIds: (keys: Row[]) => {
          fixedKeys = keys;
          return query;
        },
        where: (condition: string, params: { organizationId: number }) => {
          predicate = condition;
          organizationId = params.organizationId;
          return query;
        },
        orderBy: () => query,
        limit: () => query,
        getCount: () => Promise.resolve(selected().length),
        getMany: () => Promise.resolve(structuredClone(selected())),
        getRawOne: () => Promise.resolve(null),
        update: () => query,
        set: (fields: Row) => {
          changes = fields;
          return query;
        },
        execute: async () => {
          const selectedRows = selected();
          writes.push({
            operation: 'unlink',
            table,
            ids: selectedRows.map((row) => key(table, row)),
          });
          selectedRows.forEach((row) => Object.assign(row, changes));
          return await Promise.resolve({ affected: selectedRows.length });
        },
        delete: () => ({
          whereInIds: (keys: Row[]) => {
            fixedKeys = keys;
            return {
              execute: async () => {
                const selectedRows = selected();
                const ids = selectedRows.map((row) => key(table, row));
                writes.push({ operation: 'delete', table, ids });
                if (
                  table === 'repair_request_intake' &&
                  values('repair_request').some((row) => ids.includes(row.intakeId))
                ) {
                  throw new Error('fixture FK: work order still references intake');
                }
                if (
                  table === 'repair_request' &&
                  values('repair_request_intake').some((row) =>
                    ids.includes(row.convertedRequestId),
                  )
                ) {
                  throw new Error('fixture FK: intake still references work order');
                }
                rows[table] = values(table).filter((row) => !ids.includes(key(table, row)));
                return await Promise.resolve({ affected: ids.length });
              },
            };
          },
        }),
      };
      return query;
    });
    repo.insert.mockImplementation(async (incoming: Row[]) => {
      const ids = incoming.map((row) => key(table, row));
      writes.push({ operation: 'insert', table, ids });
      if (values(table).some((row) => ids.includes(key(table, row)))) {
        throw new Error('fixture duplicate primary key after clear');
      }
      values(table).push(...structuredClone(incoming));
      return await Promise.resolve({ identifiers: [] });
    });
    repo.update.mockImplementation((criteria: Row, changes: Row) => {
      const ids = [key(table, criteria)];
      writes.push({ operation: 'update', table, ids });
      const found = values(table).find((row) => ids.includes(key(table, row)));
      if (found !== undefined) {
        Object.assign(found, changes);
      }
      return Promise.resolve({ affected: found === undefined ? 0 : 1 });
    });
  }
  return { repositories, writes, rowsOf: (table: ScopeTable) => structuredClone(values(table)) };
}
