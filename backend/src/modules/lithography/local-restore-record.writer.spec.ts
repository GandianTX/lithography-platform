// src/modules/lithography/local-restore-record.writer.spec.ts

/**
 * 恢复写入实现的定向测试（任务 09 S2-2／S2-3）。
 *
 * 守住四条：
 * 1. **整体替换**：目标公司数据区被替换为备份载荷内容，清空按逆外键顺序、
 *    写回按正外键顺序；
 * 2. **失败关闭**：载荷缺子表、含不支持的表、事务端口不可得 ⇒ 不写任何业务行；
 * 3. **原件还原**：按包内相对路径读文件并核对字节数与 SHA-256；本机同引用
 *    字节**不一致**时必须重写（不得留下"登记摘要与实际字节不符"的错配）；
 * 4. **范围口径**：根表按公司列，子表按**父表**的公司归属圈定。
 */

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { LocalReferenceDocumentStorage } from '@src/infrastructure/file-storage/local-reference-document-storage';
import { LocalStoredFileStorage } from '@src/infrastructure/file-storage/local-stored-file-storage';

import { BACKUP_RESTORE_TABLE_ORDER } from '@core/local-runtime/policy/protected-backup.policy';

import {
  buildWriter,
  S1_A,
  S1_B,
  s1CrossCompanyRows,
  s1Payload,
  s1ScopeStore,
} from '../../../test/utils/issue58-restore.fixture';

const INSTALLATION_ID = 'f5e4007d-e354-11f1-897b-345a604caa06';

/** 一份"父表齐全、子表齐全"的最小载荷（外键闭包全覆盖） */
function fullPayloadTables() {
  return [
    { table: 'stored_file' as const, rows: [{ fileId: 'f-1', ownerOrganizationId: 4 }] },
    {
      table: 'repair_request_intake' as const,
      rows: [{ id: 50, serviceOrganizationId: 4, convertedRequestId: null }],
    },
    { table: 'repair_request' as const, rows: [{ id: 1, ownerOrganizationId: 4, intakeId: null }] },
    { table: 'repair_request_revision' as const, rows: [{ id: 10, requestId: 1 }] },
    { table: 'intake_analysis_attempt' as const, rows: [{ id: 51, intakeId: 50 }] },
    { table: 'maintenance_report' as const, rows: [{ id: 2, ownerOrganizationId: 4 }] },
    { table: 'maintenance_report_alarm' as const, rows: [{ id: 20, reportId: 2 }] },
    { table: 'maintenance_report_step' as const, rows: [{ id: 21, reportId: 2 }] },
    { table: 'maintenance_report_fault' as const, rows: [{ id: 22, reportId: 2 }] },
    { table: 'maintenance_report_version' as const, rows: [{ id: 23, reportId: 2 }] },
    { table: 'maintenance_report_attachment' as const, rows: [{ id: 24, reportId: 2 }] },
    {
      table: 'maintenance_report_version_attachment' as const,
      rows: [{ versionId: 23, attachmentId: 24, reportId: 2 }],
    },
    { table: 'maintenance_report_review' as const, rows: [{ id: 25, versionId: 23 }] },
    { table: 'reference_document' as const, rows: [{ id: 3, ownerOrganizationId: 4 }] },
    { table: 'reference_document_revision' as const, rows: [{ id: 30, documentId: 3 }] },
    { table: 'reference_document_case_detail' as const, rows: [{ documentId: 3 }] },
    { table: 'ai_conversation' as const, rows: [{ id: 60, requestId: 1 }] },
    { table: 'ai_message' as const, rows: [{ id: 61, conversationId: 60 }] },
    { table: 'ai_message_analysis' as const, rows: [{ questionUuid: 'q-1', conversationId: 60 }] },
    { table: 'ai_report' as const, rows: [{ id: 62, requestId: 1, conversationId: 60 }] },
    { table: 'engineer_response' as const, rows: [{ id: 63, requestId: 1 }] },
    { table: 'repair_process_entry' as const, rows: [{ id: 64, requestId: 1 }] },
    { table: 'repair_request_diagnostic_step' as const, rows: [{ id: 65, requestId: 1 }] },
    { table: 'repair_request_fault_panel' as const, rows: [{ id: 66, requestId: 1 }] },
    {
      table: 'local_upload_task' as const,
      rows: [{ id: 40, organizationId: 4, installationId: INSTALLATION_ID }],
    },
  ];
}

describe('恢复写入的事务边界（P1-1）', () => {
  it('清空／写回／回填全部走**同一个事务 manager**（不再走注入仓储）', async () => {
    const { service, manager, repositories } = buildWriter();

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-tx',
      tables: fullPayloadTables(),
    });

    expect(outcome.status).toBe('WRITTEN');
    // 事务 manager 被用于取每一张表的仓储
    expect(manager.getRepository).toHaveBeenCalled();
    const usedTargets = new Set(manager.getRepository.mock.calls.map((call) => String(call[0])));
    for (const table of ['repair_request', 'repair_request_intake', 'stored_file']) {
      expect(usedTargets.has(table)).toBe(true);
    }
    // 写操作确实落在这些仓储上（而不是另一批"注入仓储"）
    expect(repositories.repair_request.insert).toHaveBeenCalled();
    expect(repositories.stored_file.insert).toHaveBeenCalled();
  });

  it('事务失败 ⇒ 整体失败关闭（不返回"已写入"）', async () => {
    const transactionRunner = {
      run: jest.fn(() => {
        throw new Error('模拟事务内 SQL 失败');
      }),
    };
    const { service } = buildWriter({ transactionRunner: transactionRunner });

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-tx-fail',
      tables: fullPayloadTables(),
    });

    expect(outcome.status).toBe('FAILED');
    expect(outcome.written).toBe(0);
    expect(outcome.reason).toBeTruthy();
  });

  it('事务端口缺席 ⇒ 失败关闭，绝不无事务硬写', async () => {
    const { service, repositories } = buildWriter({ transactionRunner: null as never });

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-no-tx',
      tables: fullPayloadTables(),
    });

    expect(outcome.status).toBe('FAILED');
    expect(repositories.repair_request.insert).not.toHaveBeenCalled();
  });
});

describe('恢复写入实现（S2-2／S2-3）', () => {
  it('整体替换：清空与写回都在同一事务内完成', async () => {
    const { service, repositories, transactionRunner } = buildWriter();

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: fullPayloadTables(),
    });

    expect(outcome.status).toBe('WRITTEN');
    expect(outcome.written).toBe(25);
    expect(transactionRunner.run).toHaveBeenCalledTimes(1);
    // 写回顺序＝外键顺序（父先于子）：按**实际调用顺序**记录
    const insertOrder: string[] = [];
    for (const [table, repo] of Object.entries(repositories)) {
      repo.insert.mockImplementation(() => {
        insertOrder.push(table);
        return Promise.resolve({ identifiers: [] });
      });
    }
    await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: fullPayloadTables(),
    });

    expect(insertOrder[0]).toBe('stored_file');
    expect(insertOrder.indexOf('maintenance_report')).toBeLessThan(
      insertOrder.indexOf('maintenance_report_version'),
    );
    expect(insertOrder.indexOf('maintenance_report_version')).toBeLessThan(
      insertOrder.indexOf('maintenance_report_version_attachment'),
    );
    expect(insertOrder.indexOf('repair_request')).toBeLessThan(
      insertOrder.indexOf('repair_request_revision'),
    );
  });

  it('清空按逆外键顺序（先子后父），避免外键悬空', async () => {
    const { service, repositories } = buildWriter();
    const deleteOrder: string[] = [];
    const tableRows = new Map<string, Record<string, unknown>[]>(
      fullPayloadTables().map((entry) => [entry.table, entry.rows]),
    );
    for (const [table, repo] of Object.entries(repositories)) {
      repo.createQueryBuilder.mockImplementation((): Record<string, unknown> => {
        let selected: Record<string, unknown>[] = [];
        const builder: Record<string, unknown> = {
          withDeleted: jest.fn(() => builder),
          setLock: jest.fn(() => builder),
          where: jest.fn((sql: string) => {
            selected = sql.startsWith('(t.service_organization_id')
              ? []
              : (tableRows.get(table) ?? []);
            return builder;
          }),
          update: jest.fn(() => builder),
          set: jest.fn(() => builder),
          select: jest.fn(() => builder),
          addSelect: jest.fn(() => builder),
          getRawMany: jest.fn().mockResolvedValue([]),
          getMany: jest.fn(() => Promise.resolve(selected)),
          execute: jest.fn().mockResolvedValue({ affected: 0 }),
          delete: jest.fn(() => ({
            whereInIds: () => ({
              execute: jest.fn(() => {
                deleteOrder.push(table);
                return { affected: 0 };
              }),
            }),
          })),
        };
        return builder;
      });
    }

    await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: fullPayloadTables(),
    });

    expect(deleteOrder.indexOf('maintenance_report_version_attachment')).toBeLessThan(
      deleteOrder.indexOf('maintenance_report_version'),
    );
    expect(deleteOrder.indexOf('maintenance_report_version')).toBeLessThan(
      deleteOrder.indexOf('maintenance_report'),
    );
    expect(deleteOrder.indexOf('repair_request_revision')).toBeLessThan(
      deleteOrder.indexOf('repair_request'),
    );
  });

  it('载荷缺少父表的子表 ⇒ 失败关闭（不写出悬空外键的库）', async () => {
    const { service, repositories } = buildWriter();

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: [
        { table: 'maintenance_report' as const, rows: [{ id: 2 }] },
        { table: 'maintenance_report_version' as const, rows: [] },
      ],
    });

    expect(outcome.status).toBe('FAILED');
    expect(outcome.reason).toContain('缺少子表数据');
    expect(outcome.reason).toContain('重新生成备份');
    for (const repo of Object.values(repositories)) {
      expect(repo.insert).not.toHaveBeenCalled();
    }
  });

  it('载荷含本机不支持的业务表 ⇒ 失败关闭', async () => {
    const { service, repositories } = buildWriter();

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: [...fullPayloadTables(), { table: 'base_user_account' as never, rows: [{ id: 1 }] }],
    });

    expect(outcome.status).toBe('FAILED');
    expect(outcome.reason).toContain('不支持恢复的业务表');
    for (const repo of Object.values(repositories)) {
      expect(repo.insert).not.toHaveBeenCalled();
    }
  });

  it('事务边界不可得 ⇒ 失败关闭（不在无事务条件下硬写）', async () => {
    const { service, repositories } = buildWriter({ transactionRunner: null });

    const outcome = await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: fullPayloadTables(),
    });

    expect(outcome.status).toBe('FAILED');
    expect(outcome.reason).toContain('事务边界不可用');
    for (const repo of Object.values(repositories)) {
      expect(repo.insert).not.toHaveBeenCalled();
    }
  });

  it('子表按**父表**的公司归属圈定范围（不按自身列误判）', async () => {
    const { service, repositories } = buildWriter();
    const whereCalls: string[] = [];
    repositories.maintenance_report_version.createQueryBuilder.mockImplementation(
      (): Record<string, unknown> => {
        const builder: Record<string, unknown> = {
          withDeleted: jest.fn(() => builder),
          setLock: jest.fn(() => builder),
          where: jest.fn((sql: string) => {
            whereCalls.push(sql);
            return builder;
          }),
          delete: jest.fn(() => ({ execute: jest.fn().mockResolvedValue({ affected: 0 }) })),
          orderBy: jest.fn(() => builder),
          getMany: jest.fn().mockResolvedValue([]),
        };
        return builder;
      },
    );

    await service.write({
      organizationId: 4,
      installationId: INSTALLATION_ID,
      restoreId: 'restore-1',
      tables: fullPayloadTables(),
    });

    expect(whereCalls.length).toBeGreaterThan(0);
    expect(whereCalls[0]).toContain('report_id');
    expect(whereCalls[0]).toContain('maintenance_report');
  });

  describe('外键闭包与范围口径（2026-11-23 新计划第 02／03 项）', () => {
    it('覆盖外键闭包 25 张可恢复表（G21：缺表会让清库被外键挡住）', () => {
      const { service } = buildWriter();

      expect(service.supportedTables).toHaveLength(25);
      // 闭包里每一张"能引用范围表父行"的子表都必须在
      for (const child of [
        'maintenance_report_review',
        'reference_document_case_detail',
        'repair_request_intake',
        'repair_process_entry',
        'repair_request_diagnostic_step',
        'repair_request_fault_panel',
        'ai_conversation',
        'ai_message',
        'ai_message_analysis',
        'ai_report',
        'engineer_response',
        'intake_analysis_attempt',
      ]) {
        expect(service.supportedTables).toContain(child);
      }
      // 本机运行事实表不进恢复范围
      expect(service.supportedTables).not.toContain('local_backup_run');
    });

    it('本机运行数据按**安装 × 公司**圈定，不做无 WHERE 的整表清空（G23）', async () => {
      const { service, repositories } = buildWriter();
      const whereCalls: string[] = [];
      repositories.local_upload_task.createQueryBuilder.mockImplementation(
        (): Record<string, unknown> => {
          const builder: Record<string, unknown> = {
            withDeleted: jest.fn(() => builder),
            setLock: jest.fn(() => builder),
            where: jest.fn((sql: string) => {
              whereCalls.push(sql);
              return builder;
            }),
            delete: jest.fn(() => ({ execute: jest.fn().mockResolvedValue({ affected: 0 }) })),
            orderBy: jest.fn(() => builder),
            getMany: jest.fn().mockResolvedValue([]),
          };
          return builder;
        },
      );

      await service.write({
        organizationId: 4,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: fullPayloadTables(),
      });

      expect(whereCalls.length).toBeGreaterThan(0);
      for (const sql of whereCalls) {
        // 清库路径**不允许**出现"无 WHERE 的整表删除"
        expect(sql).toContain('installation_id');
        expect(sql).toContain('organization_id');
      }
    });

    it('业务表按公司列圈定（子表按父表归属递归解析）', async () => {
      const { service, repositories } = buildWriter();
      const whereCalls: string[] = [];
      repositories.maintenance_report_review.createQueryBuilder.mockImplementation(
        (): Record<string, unknown> => {
          const builder: Record<string, unknown> = {
            withDeleted: jest.fn(() => builder),
            setLock: jest.fn(() => builder),
            where: jest.fn((sql: string) => {
              whereCalls.push(sql);
              return builder;
            }),
            delete: jest.fn(() => ({ execute: jest.fn().mockResolvedValue({ affected: 0 }) })),
            orderBy: jest.fn(() => builder),
            getMany: jest.fn().mockResolvedValue([]),
          };
          return builder;
        },
      );

      await service.write({
        organizationId: 4,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: fullPayloadTables(),
      });

      expect(whereCalls.length).toBeGreaterThan(0);
      // 报告审核 → 报告版本 → 报告：递归解析到根表的 owner_organization_id
      expect(whereCalls[0]).toContain('version_id');
      expect(whereCalls[0]).toContain('maintenance_report_version');
      expect(whereCalls[0]).toContain('maintenance_report');
      expect(whereCalls[0]).toContain('owner_organization_id');
    });

    it('双向外键（intake ⇄ 工单）：先写 intake 再回填 converted_request_id', async () => {
      const { service, repositories } = buildWriter();
      const insertOrder: string[] = [];
      for (const [table, repo] of Object.entries(repositories)) {
        repo.insert.mockImplementation(() => {
          insertOrder.push(table);
          return Promise.resolve({ identifiers: [] });
        });
      }

      const outcome = await service.write({
        organizationId: 4,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: fullPayloadTables().map((entry) =>
          entry.table === 'repair_request_intake'
            ? { table: entry.table, rows: [{ id: 50, convertedRequestId: 1 }] }
            : entry.table === 'repair_request'
              ? { table: entry.table, rows: [{ id: 1, intakeId: 50, ownerOrganizationId: 4 }] }
              : entry,
        ),
      });

      expect(outcome.status).toBe('WRITTEN');
      // intake 必须先于工单插入（工单的 intake_id 才有父行可指）
      expect(insertOrder.indexOf('repair_request_intake')).toBeLessThan(
        insertOrder.indexOf('repair_request'),
      );
      // 插入时不得带上尚未存在的工单外键
      const insertedIntake = repositories.repair_request_intake.insert.mock.calls[0][0] as {
        convertedRequestId?: unknown;
      }[];
      expect(insertedIntake[0].convertedRequestId).toBeUndefined();
      // 工单写完后按 intake 主键回填
      expect(repositories.repair_request_intake.update).toHaveBeenCalledWith(
        { id: 50 },
        expect.objectContaining({ convertedRequestId: 1 }),
      );
    });

    it('抑制事实以**当前事实**为准：备份后被删除的记录不得被旧包复活', async () => {
      const { service, repositories } = buildWriter();
      // 让工单表返回一行"当前已删除"的行（实体形态：deletedAt 非空）
      repositories.repair_request.createQueryBuilder.mockImplementation(
        (): Record<string, unknown> => {
          const builder: Record<string, unknown> = {
            withDeleted: jest.fn(() => builder),
            setLock: jest.fn(() => builder),
            where: jest.fn(() => builder),
            select: jest.fn(() => builder),
            addSelect: jest.fn(() => builder),
            orderBy: jest.fn(() => builder),
            delete: jest.fn(() => ({
              whereInIds: () => ({ execute: jest.fn().mockResolvedValue({ affected: 0 }) }),
            })),
            getMany: jest.fn().mockResolvedValue([
              {
                id: 1,
                ownerOrganizationId: 4,
                intakeId: null,
                deletedAt: new Date('2026-11-23T10:00:00.000Z'),
                deprecated: true,
                isAccepted: false,
              },
              {
                id: 3,
                ownerOrganizationId: 4,
                intakeId: null,
                deletedAt: new Date('2026-11-23T10:00:00.000Z'),
              },
            ]),
          };
          return builder;
        },
      );

      const outcome = await service.write({
        organizationId: 4,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: fullPayloadTables(),
      });

      expect(outcome.status).toBe('WRITTEN');
      // 写回后必须按**整行事实**还原（删除标记不被旧包清空）
      expect(repositories.repair_request.save).toHaveBeenCalledTimes(1);
      expect(repositories.repair_request.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 1, deletedAt: new Date('2026-11-23T10:00:00.000Z') }),
      );
    });

    it('抑制事实采集**先于**打断循环外键（否则原稿删除事实与"原稿→工单"关联都会丢）', async () => {
      const { repositories } = s1ScopeStore(s1CrossCompanyRows());
      const { service } = buildWriter({ repositories });
      // 记录顺序：采集（getMany）必须早于打断循环外键（update）
      const order: string[] = [];
      const baseCreateQueryBuilder = repositories.repair_request_intake.createQueryBuilder;
      repositories.repair_request_intake.createQueryBuilder = jest.fn((alias?: string) => {
        const builder = baseCreateQueryBuilder(alias) as Record<string, unknown>;
        const getMany = builder['getMany'] as jest.Mock;
        builder['getMany'] = jest.fn(() => {
          order.push('capture');
          return getMany();
        });
        builder['update'] = jest.fn(() => {
          order.push('break');
          return builder;
        });
        return builder;
      }) as never;

      const outcome = await service.write({
        organizationId: S1_A,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: BACKUP_RESTORE_TABLE_ORDER.map((table) => ({
          table,
          rows: s1Payload(s1CrossCompanyRows())[table] ?? [],
        })),
      });

      expect(outcome.status).toBe('WRITTEN');
      expect(order).toContain('capture');
      expect(order).toContain('break');
      // 先采集、后打断：打断会把 `converted_request_id` 置空，
      // 若先打断，采集范围（父行归属分支）会失效、且采集到的关联已为空
      expect(order.indexOf('capture')).toBeLessThan(order.indexOf('break'));
    });

    it('旧包缺**范围根表** ⇒ 失败关闭（不静默部分恢复：该表既不清空也不写回）', async () => {
      const { service, repositories } = buildWriter();

      const outcome = await service.write({
        organizationId: 4,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: [
          // 只带子表、缺少根表（repair_request）⇒ 恢复后该表会停留在恢复前的旧值
          { table: 'repair_request_revision' as const, rows: [{ id: 10, requestId: 1 }] },
        ],
      });

      expect(outcome.status).toBe('FAILED');
      expect(outcome.reason).toContain('缺少范围表数据');
      expect(outcome.reason).toContain('重新生成备份');
      for (const repo of Object.values(repositories)) {
        expect(repo.insert).not.toHaveBeenCalled();
      }
    });

    it('旧包（缺新增子表）⇒ 失败关闭，不静默丢数据', async () => {
      const { service, repositories } = buildWriter();

      const outcome = await service.write({
        organizationId: 4,
        installationId: INSTALLATION_ID,
        restoreId: 'restore-1',
        tables: [
          { table: 'repair_request' as const, rows: [{ id: 1 }] },
          { table: 'repair_request_revision' as const, rows: [{ id: 10, requestId: 1 }] },
        ],
      });

      expect(outcome.status).toBe('FAILED');
      expect(outcome.reason).toContain('缺少子表数据');
      for (const repo of Object.values(repositories)) {
        expect(repo.insert).not.toHaveBeenCalled();
      }
    });
  });

  describe('原件字节还原', () => {
    const bytes = Buffer.from('hello-original', 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const packageRoot = '/tmp/task09-restore-writer-spec';

    beforeEach(() => {
      rmSync(packageRoot, { force: true, recursive: true });
      mkdirSync(join(packageRoot, 'files/ref'), { recursive: true });
      writeFileSync(join(packageRoot, 'files/ref/a.bin'), bytes);
    });

    afterEach(() => {
      rmSync(packageRoot, { force: true, recursive: true });
    });

    it('本机同引用字节一致 ⇒ 复用既有引用，不重复写入', async () => {
      const verifyIntegrity = jest.fn().mockResolvedValue(true);
      const save = jest.fn().mockResolvedValue('should-not-be-used');
      const { service, repositories } = buildWriter({
        fileStorage: {
          save,
          open: jest.fn(() => {
            throw new Error('unused');
          }),
          delete: jest.fn().mockResolvedValue(undefined),
          verifyIntegrity,
        },
      });

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [{ source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 }],
        files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
      });

      expect(result.failed).toBe(0);
      expect(result.restored).toBe(1);
      expect(save).not.toHaveBeenCalled();
      expect(repositories.stored_file.update).toHaveBeenCalledWith(
        { fileId: 'f-1' },
        expect.objectContaining({ storageReference: 'ref/a.bin' }),
      );
    });

    it('本机同引用字节**不一致** ⇒ 按包内字节重写（不留摘要与字节错配）', async () => {
      const verifyIntegrity = jest.fn().mockResolvedValue(false);
      const save = jest.fn().mockResolvedValue('fresh-ref.bin');
      const { service, repositories } = buildWriter({
        fileStorage: {
          save,
          open: jest.fn(() => {
            throw new Error('unused');
          }),
          delete: jest.fn().mockResolvedValue(undefined),
          verifyIntegrity,
        },
      });

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [{ source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 }],
        files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
      });

      expect(result.failed).toBe(0);
      expect(save).toHaveBeenCalledTimes(1);
      expect(repositories.stored_file.update).toHaveBeenCalledWith(
        { fileId: 'f-1' },
        expect.objectContaining({
          storageReference: 'fresh-ref.bin',
          checksumSha256: sha256,
          byteSize: String(bytes.byteLength),
        }),
      );
    });

    it.each([true, false])(
      '共享原件只写一份，并在绑定失败时最多回收一次（成功=%s）',
      async (ok) => {
        const save = jest.fn().mockResolvedValue('shared-new.bin');
        const remove = jest.fn().mockResolvedValue(undefined);
        const { service, repositories } = buildWriter({
          fileStorage: {
            save,
            open: jest.fn(),
            delete: remove,
            verifyIntegrity: jest.fn().mockResolvedValue(false),
          },
        });
        repositories.maintenance_report_attachment.update.mockResolvedValue({
          affected: ok ? 1 : 0,
        });
        const result = await service.restoreOriginals({
          organizationId: 4,
          restoreId: 'restore-shared',
          packageRoot,
          originals: [
            { source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 },
            { source: 'maintenance_report_attachment:24', storage_reference: 'ref/a.bin', sha256 },
          ],
          files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
        });
        expect(save).toHaveBeenCalledTimes(1);
        const restored = expect.objectContaining({ storageReference: 'shared-new.bin' });
        expect(repositories.stored_file.update).toHaveBeenCalledWith({ fileId: 'f-1' }, restored);
        expect(repositories.maintenance_report_attachment.update).toHaveBeenCalledWith(
          { id: 24 },
          restored,
        );
        expect(result).toMatchObject({ restored: ok ? 2 : 0, failed: ok ? 0 : 2 });
        expect(remove).toHaveBeenCalledTimes(ok ? 0 : 1);
      },
    );

    it('报告附件自带存储引用 ⇒ 附件行一并指向还原后的字节', async () => {
      const { service, repositories } = buildWriter();

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [
          { source: 'maintenance_report_attachment:24', storage_reference: 'ref/a.bin', sha256 },
        ],
        files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
      });

      expect(result.failed).toBe(0);
      expect(repositories.maintenance_report_attachment.update).toHaveBeenCalledWith(
        { id: 24 },
        expect.objectContaining({ checksumSha256: sha256, storageBackend: 'LOCAL' }),
      );
    });

    it('包内字节与清单摘要不符 ⇒ 该原件失败（不写半截字节）', async () => {
      const { service, repositories } = buildWriter();

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [{ source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 }],
        files: [
          {
            relative_path: 'files/ref/a.bin',
            sha256: 'f'.repeat(64),
            byte_size: bytes.byteLength,
          },
        ],
      });

      expect(result.restored).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.reason).toContain('未能按包内清单还原');
      expect(repositories.stored_file.update).not.toHaveBeenCalled();
    });

    it('清单未登记该原件 ⇒ 该原件失败（不静默跳过）', async () => {
      const { service, repositories } = buildWriter();

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [{ source: 'stored_file:f-1', storage_reference: 'ref/missing.bin', sha256 }],
        files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
      });

      expect(result.restored).toBe(0);
      expect(result.failed).toBe(1);
      expect(repositories.stored_file.update).not.toHaveBeenCalled();
    });

    it('多份原件中任一绑定失败 ⇒ 整体回滚（不出现"部分行指向新字节"）并回收新建字节', async () => {
      const bytesB = Buffer.from('second-original', 'utf8');
      const sha256B = createHash('sha256').update(bytesB).digest('hex');
      const bytesC = Buffer.from('third-original', 'utf8');
      const sha256C = createHash('sha256').update(bytesC).digest('hex');
      writeFileSync(join(packageRoot, 'files/ref/b.bin'), bytesB);
      writeFileSync(join(packageRoot, 'files/ref/c.bin'), bytesC);

      const save = jest
        .fn()
        .mockResolvedValueOnce('new-a.bin')
        .mockResolvedValueOnce('new-b.bin')
        .mockResolvedValueOnce('new-c.bin');
      const remove = jest.fn().mockResolvedValue(undefined);
      const { service, repositories } = buildWriter({
        fileStorage: {
          save,
          open: jest.fn(() => {
            throw new Error('unused');
          }),
          delete: remove,
          verifyIntegrity: jest.fn().mockResolvedValue(false),
        },
      });
      // 第二份绑定失败（目标行不存在）⇒ 事务必须整体回滚，第三份不得再被尝试
      repositories.stored_file.update.mockImplementation((criteria: unknown) => {
        const fileId = (criteria as { fileId: string }).fileId;
        return Promise.resolve({ affected: fileId === 'f-2' ? 0 : 1 });
      });

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [
          { source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 },
          { source: 'stored_file:f-2', storage_reference: 'ref/b.bin', sha256: sha256B },
          { source: 'stored_file:f-3', storage_reference: 'ref/c.bin', sha256: sha256C },
        ],
        files: [
          { relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength },
          { relative_path: 'files/ref/b.bin', sha256: sha256B, byte_size: bytesB.byteLength },
          { relative_path: 'files/ref/c.bin', sha256: sha256C, byte_size: bytesC.byteLength },
        ],
      });

      // 绑定失败 ⇒ 没有任何一份引用生效（restored 必须是 0，不能是"部分成功"）
      expect(result.restored).toBe(0);
      expect(result.failed).toBe(3);
      expect(result.reason).toContain('绑定事务失败');
      // 第三份**不得**被尝试（行绑定是全成或全败）
      const boundIds = repositories.stored_file.update.mock.calls.map(
        (call) => (call[0] as { fileId: string }).fileId,
      );
      expect(boundIds).toEqual(['f-1', 'f-2']);
      // 没有任何引用生效 ⇒ 本次新建的字节全部回收（不留孤儿字节）
      expect(remove).toHaveBeenCalledTimes(3);
    });

    it('事务端口缺席 ⇒ 原件还原失败关闭（不绑定任何行）并回收新建字节', async () => {
      const remove = jest.fn().mockResolvedValue(undefined);
      const { service, repositories } = buildWriter({
        transactionRunner: null as never,
        fileStorage: {
          save: jest.fn().mockResolvedValue('new-a.bin'),
          open: jest.fn(() => {
            throw new Error('unused');
          }),
          delete: remove,
          verifyIntegrity: jest.fn().mockResolvedValue(false),
        },
      });

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [{ source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 }],
        files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
      });

      expect(result.restored).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.reason).toContain('事务边界不可用');
      expect(repositories.stored_file.update).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledTimes(1);
    });

    it('复用本机既有引用的字节 ⇒ 绑定失败也**不得**删除它（不能弄丢恢复前的原件）', async () => {
      const remove = jest.fn().mockResolvedValue(undefined);
      const { service, repositories } = buildWriter({
        fileStorage: {
          save: jest.fn().mockResolvedValue('should-not-be-used'),
          open: jest.fn(() => {
            throw new Error('unused');
          }),
          delete: remove,
          verifyIntegrity: jest.fn().mockResolvedValue(true),
        },
      });
      repositories.stored_file.update.mockResolvedValue({ affected: 0 });

      const result = await service.restoreOriginals({
        organizationId: 4,
        restoreId: 'restore-1',
        packageRoot,
        originals: [{ source: 'stored_file:f-1', storage_reference: 'ref/a.bin', sha256 }],
        files: [{ relative_path: 'files/ref/a.bin', sha256, byte_size: bytes.byteLength }],
      });

      expect(result.restored).toBe(0);
      expect(result.failed).toBe(1);
      expect(repositories.stored_file.update).toHaveBeenCalledTimes(1);
      // 复用的字节属于恢复前的原有数据 ⇒ 任何情况下都不许删
      expect(remove).not.toHaveBeenCalled();
    });
  });
});

describe('Issue #58：目标范围', () => {
  it('Issue #58 RED A：解环前圈定的原稿与首析在清空时仍属于 A', async () => {
    const { repositories, writes } = s1ScopeStore(s1CrossCompanyRows());
    const { service } = buildWriter({ repositories });
    const scope = { organizationId: S1_A, installationId: INSTALLATION_ID };
    const intakeTable = 'repair_request_intake';
    const attemptTable = 'intake_analysis_attempt';
    const payload = s1Payload(s1CrossCompanyRows());

    await expect(service.count({ ...scope, table: intakeTable })).resolves.toBe(1);
    await expect(service.count({ ...scope, table: attemptTable })).resolves.toBe(1);
    const outcome = await service.write({
      ...scope,
      restoreId: 's1-restore-a',
      tables: BACKUP_RESTORE_TABLE_ORDER.map((table) => ({
        table,
        rows: payload[table] ?? [],
      })),
    });

    const deleted = (table: string) =>
      writes.find((entry) => entry.operation === 'delete' && entry.table === table)?.ids ?? [];
    expect({
      status: outcome.status,
      intakeIds: deleted(intakeTable),
      attemptIds: deleted(attemptTable),
    }).toEqual({ status: 'WRITTEN', intakeIds: [201], attemptIds: [301] });
  });

  it('Issue #58 RED 目标：当前库的范围外工单仍引用目标原稿，必须在第一条 DML 前拒绝', async () => {
    const source = s1Payload({});
    const live = s1CrossCompanyRows();
    // B 原稿指向 B 工单，A 工单却仍正向指向这张原稿。两个工单 ID 不同，
    // 这是明确冲突，不假定所有历史单边形状都非法。
    live.repair_request?.push({ id: 102, intakeId: null, ownerOrganizationId: S1_B });
    const original = live.repair_request_intake?.[0];
    if (original === undefined) {
      throw new Error('fixture intake missing');
    }
    original.customerOrganizationId = S1_B;
    original.convertedRequestId = 102;
    const { repositories, writes } = s1ScopeStore(live);
    const { service } = buildWriter({ repositories });
    const outcome = await service.write({
      organizationId: S1_B,
      installationId: INSTALLATION_ID,
      restoreId: 's1-live-boundary',
      tables: BACKUP_RESTORE_TABLE_ORDER.map((table) => ({ table, rows: source[table] ?? [] })),
    });

    expect({
      status: outcome.status,
      businessCalls: writes.length,
      firstCall: writes[0] ?? null,
      attemptedIntakeDelete:
        writes.find(
          (entry) => entry.operation === 'delete' && entry.table === 'repair_request_intake',
        ) ?? null,
    }).toEqual({
      status: 'FAILED',
      businessCalls: 0,
      firstCall: null,
      attemptedIntakeDelete: null,
    });
  });
});

describe('Issue #58：已证明归属的正例与原件边界', () => {
  it('恢复 B 时保留合法 A 工单、原稿、首析和原件；确实未转的 B 原稿按服务公司替换', async () => {
    const live = s1CrossCompanyRows();
    live.stored_file = [{ fileId: 'a-file', ownerOrganizationId: S1_A, storageReference: 'a.bin' }];
    const original = live.repair_request_intake?.[0];
    if (original === undefined) {
      throw new Error('missing fixture intake');
    }
    original.fileId = 'a-file';
    live.repair_request_intake?.push({
      id: 202,
      convertedRequestId: null,
      serviceOrganizationId: S1_B,
      description: 'before',
    });
    const source = s1Payload({
      repair_request_intake: [
        {
          id: 202,
          convertedRequestId: null,
          serviceOrganizationId: S1_B,
          description: 'from backup',
        },
      ],
    });
    const { repositories, rowsOf, writes } = s1ScopeStore(live);
    const { service } = buildWriter({ repositories });
    const outsideBefore = {
      workOrders: rowsOf('repair_request'),
      intake: rowsOf('repair_request_intake').find((row) => row.id === 201),
      analysis: rowsOf('intake_analysis_attempt'),
      originals: rowsOf('stored_file'),
    };
    const result = await service.write({
      organizationId: S1_B,
      installationId: INSTALLATION_ID,
      restoreId: 's2-b',
      originals: [],
      tables: BACKUP_RESTORE_TABLE_ORDER.map((table) => ({ table, rows: source[table] ?? [] })),
    });

    expect(result.status).toBe('WRITTEN');
    expect(rowsOf('repair_request_intake').find((row) => row.id === 202)?.description).toBe(
      'from backup',
    );
    expect({
      workOrders: rowsOf('repair_request'),
      intake: rowsOf('repair_request_intake').find((row) => row.id === 201),
      analysis: rowsOf('intake_analysis_attempt'),
      originals: rowsOf('stored_file'),
    }).toEqual(outsideBefore);
    expect(
      writes.every(
        (entry) =>
          !entry.ids.some((id) => [101, 201, 301, 'a-file'].includes(id as string | number)),
      ),
    ).toBe(true);
  });

  it('来源原件不能把 scope 外的同名存储对象用于绑定，写入前拒绝', async () => {
    const live = {
      stored_file: [
        { fileId: 'a-file', ownerOrganizationId: S1_A, storageReference: 'shared.bin' },
      ],
    };
    const source = s1Payload({
      stored_file: [
        { fileId: 'b-file', ownerOrganizationId: S1_B, storageReference: 'shared.bin' },
      ],
    });
    const { repositories, writes } = s1ScopeStore(live);
    const { service } = buildWriter({ repositories });
    await expect(
      service.write({
        organizationId: S1_B,
        installationId: INSTALLATION_ID,
        restoreId: 's2-shared',
        originals: [
          { source: 'stored_file:b-file', storage_reference: 'shared.bin', sha256: null },
        ],
        tables: BACKUP_RESTORE_TABLE_ORDER.map((table) => ({ table, rows: source[table] ?? [] })),
      }),
    ).resolves.toMatchObject({ status: 'FAILED', rejectedBeforeWrite: true });
    expect(writes).toEqual([]);
  });
});

describe('Issue #58：真实存储的原件写回', () => {
  const stableFileId = '5d4b0a65-5031-4380-943f-be3ed976eff6';
  const bytes = Buffer.from('verified original in the protection package', 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let temporaryRoot: string;

  beforeEach(() => {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'issue58-original-restore-'));
  });

  afterEach(() => {
    rmSync(temporaryRoot, { force: true, recursive: true });
  });

  function setup(reference: string) {
    const diskRoot = join(temporaryRoot, 'live');
    const packageRoot = join(temporaryRoot, 'protection');
    const relativePath = `files/${reference}`;
    mkdirSync(diskRoot);
    mkdirSync(join(packageRoot, 'files'), { recursive: true });
    writeFileSync(join(packageRoot, relativePath), bytes);
    const storage = new LocalStoredFileStorage(
      new LocalReferenceDocumentStorage(
        new ConfigService({ referenceDocumentStorage: { dir: diskRoot } }),
      ),
    );
    const { service, repositories } = buildWriter({ fileStorage: storage });
    const request = { id: 5, maintenanceAttachmentFileId: stableFileId };
    const row = {
      fileId: stableFileId,
      businessId: String(request.id),
      storageReference: reference,
      checksumSha256: sha256,
      byteSize: String(bytes.length),
    };
    const rows = new Map([[row.fileId, row]]);
    const update = repositories.stored_file.update;
    update.mockImplementation(
      (
        key: { fileId: string },
        patch: Pick<typeof row, 'storageReference' | 'checksumSha256' | 'byteSize'>,
      ) => {
        const target = rows.get(key.fileId);
        if (target === undefined) return Promise.resolve({ affected: 0 });
        Object.assign(target, patch);
        return Promise.resolve({ affected: 1 });
      },
    );
    return {
      diskRoot,
      update,
      resolveBoundFile: () => rows.get(request.maintenanceAttachmentFileId),
      restore: () =>
        service.restoreOriginals({
          organizationId: 4,
          restoreId: 'restore-protected-copy',
          packageRoot,
          originals: [
            { source: `stored_file:${stableFileId}`, storage_reference: reference, sha256 },
          ],
          files: [{ relative_path: relativePath, sha256, byte_size: bytes.length }],
        }),
    };
  }

  it('本机原件缺失时从有效保护包重建，沿稳定文件 ID 和工单绑定读回字节', async () => {
    const missingRef = `${'a'.repeat(32)}.txt`;
    const { diskRoot, update, resolveBoundFile, restore } = setup(missingRef);
    expect(resolveBoundFile()?.storageReference).toBe(missingRef);
    expect(readdirSync(diskRoot)).toEqual([]);

    const result = await restore();

    expect({
      result,
      filesOnDisk: readdirSync(diskRoot).length,
      bindings: update.mock.calls.length,
    }).toEqual({ result: { restored: 1, failed: 0, reason: null }, filesOnDisk: 1, bindings: 1 });
    const bound = resolveBoundFile();
    if (bound === undefined) throw new Error('restored business binding missing');
    expect(bound).toMatchObject({ fileId: stableFileId, businessId: '5', checksumSha256: sha256 });
    expect(bound.storageReference).toMatch(/^[0-9a-f]{32}\.txt$/);
    const actual = readFileSync(join(diskRoot, bound.storageReference));
    expect(actual).toEqual(bytes);
    expect(createHash('sha256').update(actual).digest('hex')).toBe(sha256);
  });

  it('本机原件已存在且一致时复用原引用，不创建新文件', async () => {
    const reference = `${'b'.repeat(32)}.txt`;
    const { diskRoot, resolveBoundFile, restore } = setup(reference);
    const existing = join(diskRoot, reference);
    writeFileSync(existing, bytes);
    const before = statSync(existing);

    await expect(restore()).resolves.toEqual({ restored: 1, failed: 0, reason: null });

    expect(resolveBoundFile()?.storageReference).toBe(reference);
    expect(readdirSync(diskRoot)).toEqual([reference]);
    expect(statSync(existing)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
    expect(readFileSync(existing)).toEqual(bytes);
  });

  it.each(['.bad-ext', ''])('不合法或缺失的后缀 %j 不创建文件或绑定', async (suffix) => {
    const reference = `${'c'.repeat(32)}${suffix}`;
    const { diskRoot, update, resolveBoundFile, restore } = setup(reference);

    await expect(restore()).resolves.toMatchObject({ restored: 0, failed: 1 });

    expect(update).not.toHaveBeenCalled();
    expect(readdirSync(diskRoot)).toEqual([]);
    expect(resolveBoundFile()?.storageReference).toBe(reference);
  });
});
