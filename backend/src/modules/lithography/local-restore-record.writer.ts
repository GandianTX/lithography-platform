// src/modules/lithography/local-restore-record.writer.ts

/**
 * 恢复执行的**业务数据受控写入实现**（任务 09 S2-2／S2-4）。
 *
 * 归属：本机备份/恢复域（业务表由 lithography 模块拥有）。恢复编排
 * （`LocalRestoreExecutionService`）只按端口令牌调用本实现，**不直接写业务表**
 * ——与记录包导入同一条纪律。
 *
 * 语义（**替换**而非合并）：
 * - 目标公司数据区在本次恢复中被**整体替换**为备份载荷的内容；
 * - 清空按**逆外键顺序**（先子后父），写回按**正外键顺序**（先父后子），
 *   否则真实外键约束会在写回途中失败，留下"写了一半"的库；
 * - 全部清空＋写回在**同一事务**内完成：任一表失败即整体回滚，
 *   不会出现"部分表已替换、部分表还是旧值"的自相矛盾状态；
 * - 载荷缺少某张表的**子表**时**失败关闭**（替换父表会让子表外键悬空）。
 *
 * 原件字节不在本层：业务表恢复后由恢复编排按包内 `files/` 与清单校验值
 * 还原字节（见 `LocalRestoreExecutionService`）。
 */

import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { PinoLogger } from 'nestjs-pino';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { In, Repository, type EntityManager, type ObjectLiteral } from 'typeorm';

import { LOCAL_BACKUP_FAILURE_REASON } from '@core/local-runtime/policy/local-backup-failure-reason';
import {
  BACKUP_RESTORE_TABLE_ORDER,
  BACKUP_TABLE_DESCRIPTORS,
  buildAmbiguousIntakeScopePredicate,
  buildOrganizationScopePredicate,
  type BackupScopeTable,
  type BackupTableSuppression,
} from '@core/local-runtime/policy/protected-backup.policy';

import type { PersistenceTransactionContext } from '@app-types/common/transaction.types';
import { getTypeOrmEntityManager } from '@src/infrastructure/database/transaction/typeorm-persistence-transaction-context';
import {
  STORED_FILE_STORAGE,
  type StoredFileStorage,
} from '@usecases/common/ports/stored-file-storage.contract';
import {
  TRANSACTION_RUNNER,
  type TransactionRunner,
} from '@usecases/common/ports/transaction-runner.contract';
import type {
  LocalRestoreRecordTable,
  LocalRestoreRecordWriteOutcome,
  LocalRestoreRecordWriteRequest,
  LocalRestoreRecordWriter,
} from '@usecases/common/ports/local-restore-record-writer.contract';

import {
  assertRestoreRows,
  RESTORE_ORIGINAL_TABLES,
  restoreIdentity,
  restoreKey,
  RestoreScopeRejected,
  type RestoreKey,
  type RestoreRow,
  type RestoreRows,
} from './local-restore-scope.plan';

import {
  isRetainedRepairEdge,
  planRetainedRepairOriginals,
  verifyRetainedRepairOriginals,
  type RetainedRepairOriginal,
} from './local-restore-retained-original';

import { AiConversationEntity } from './entities/ai-conversation.entity';
import { AiMessageAnalysisEntity } from './entities/ai-message-analysis.entity';
import { AiMessageEntity } from './entities/ai-message.entity';
import { AiReportEntity } from './entities/ai-report.entity';
import { EngineerResponseEntity } from './entities/engineer-response.entity';
import { IntakeAnalysisAttemptEntity } from './entities/intake-analysis-attempt.entity';
import { LocalUploadTaskEntity } from './entities/local-upload-task.entity';
import { MaintenanceReportAlarmEntity } from './entities/maintenance-report-alarm.entity';
import { MaintenanceReportAttachmentEntity } from './entities/maintenance-report-attachment.entity';
import { MaintenanceReportEntity } from './entities/maintenance-report.entity';
import { MaintenanceReportFaultEntity } from './entities/maintenance-report-fault.entity';
import { MaintenanceReportReviewEntity } from './entities/maintenance-report-review.entity';
import { MaintenanceReportStepEntity } from './entities/maintenance-report-step.entity';
import { MaintenanceReportVersionAttachmentEntity } from './entities/maintenance-report-version-attachment.entity';
import { MaintenanceReportVersionEntity } from './entities/maintenance-report-version.entity';
import { ReferenceDocumentCaseDetailEntity } from './entities/reference-document-case-detail.entity';
import { ReferenceDocumentEntity } from './entities/reference-document.entity';
import { ReferenceDocumentRevisionEntity } from './entities/reference-document-revision.entity';
import { RepairProcessEntryEntity } from './entities/repair-process-entry.entity';
import { RepairRequestDiagnosticStepEntity } from './entities/repair-request-diagnostic-step.entity';
import { RepairRequestEntity } from './entities/repair-request.entity';
import { RepairRequestFaultPanelEntity } from './entities/repair-request-fault-panel.entity';
import { RepairRequestIntakeEntity } from './entities/repair-request-intake.entity';
import { RepairRequestRevisionEntity } from './entities/repair-request-revision.entity';
import { StoredFileEntity } from './entities/stored-file.entity';

/** 可恢复表（按外键顺序；本机运行事实表 `local_backup_run` 不进恢复范围） */
const RESTORE_TABLES: readonly LocalRestoreRecordTable[] = BACKUP_RESTORE_TABLE_ORDER;

/**
 * 需要**延后回填**外键的表（任务 09 新计划第 03 项）。
 *
 * `repair_request.intake_id → repair_request_intake.id` 与
 * `repair_request_intake.converted_request_id → repair_request.id` 构成**双向**外键，
 * 单趟插入无法同时满足 ⇒ 先写 intake（`convertedRequestId` 置空），
 * 再写工单，最后按 intake 主键回填 `convertedRequestId`。
 *
 * 注意：载荷里的行是**实体实例**（备份侧由 `getMany()` 产出），
 * 属性名是**驼峰**（`convertedRequestId`），不是数据库列名。
 */
const DEFERRED_FOREIGN_KEY_TABLE = 'repair_request_intake';
const DEFERRED_FOREIGN_KEY_COLUMN = 'convertedRequestId';

/**
 * 抑制事实（删除／下架）的一行快照。
 *
 * 存**整行实体**（不是几个列）：删除事实是复合事实，
 * 只还原部分列会撞库级 CHECK（见 core 的 `BackupTableSuppression` 注释）。
 */
type SuppressionFact = {
  table: LocalRestoreRecordTable;
  entity: Record<string, unknown>;
};

/** 该行当前是否"已被抑制"（删除／下架） */
function isSuppressed(row: Record<string, unknown>, suppression: BackupTableSuppression): boolean {
  return suppression.indicators.some((indicator) => {
    const value = row[indicator.column];
    if (indicator.notNull === true) {
      return value !== null && value !== undefined;
    }
    if (indicator.notZero === true) {
      return value !== null && value !== undefined && Number(value) !== 0;
    }
    if (indicator.equals !== undefined) {
      return value === indicator.equals;
    }
    return false;
  });
}

@Injectable()
export class LocalRestoreRecordWriterService implements LocalRestoreRecordWriter {
  readonly supportedTables: readonly LocalRestoreRecordTable[] = RESTORE_TABLES;

  /** 表名 → 注入仓储（构造期建立；缺失的表一律失败关闭，不静默跳过） */
  private readonly repositoryByTable: Record<string, Repository<ObjectLiteral>>;

  constructor(
    @InjectRepository(RepairRequestEntity)
    private readonly repairRequestRepository: Repository<RepairRequestEntity>,
    @InjectRepository(RepairRequestRevisionEntity)
    private readonly repairRequestRevisionRepository: Repository<RepairRequestRevisionEntity>,
    @InjectRepository(MaintenanceReportEntity)
    private readonly maintenanceReportRepository: Repository<MaintenanceReportEntity>,
    @InjectRepository(MaintenanceReportVersionEntity)
    private readonly reportVersionRepository: Repository<MaintenanceReportVersionEntity>,
    @InjectRepository(MaintenanceReportAttachmentEntity)
    private readonly reportAttachmentRepository: Repository<MaintenanceReportAttachmentEntity>,
    @InjectRepository(MaintenanceReportVersionAttachmentEntity)
    private readonly reportVersionAttachmentRepository: Repository<MaintenanceReportVersionAttachmentEntity>,
    @InjectRepository(MaintenanceReportAlarmEntity)
    private readonly reportAlarmRepository: Repository<MaintenanceReportAlarmEntity>,
    @InjectRepository(MaintenanceReportStepEntity)
    private readonly reportStepRepository: Repository<MaintenanceReportStepEntity>,
    @InjectRepository(MaintenanceReportFaultEntity)
    private readonly reportFaultRepository: Repository<MaintenanceReportFaultEntity>,
    @InjectRepository(ReferenceDocumentEntity)
    private readonly referenceDocumentRepository: Repository<ReferenceDocumentEntity>,
    @InjectRepository(ReferenceDocumentRevisionEntity)
    private readonly documentRevisionRepository: Repository<ReferenceDocumentRevisionEntity>,
    @InjectRepository(StoredFileEntity)
    private readonly storedFileRepository: Repository<StoredFileEntity>,
    @InjectRepository(LocalUploadTaskEntity)
    private readonly uploadTaskRepository: Repository<LocalUploadTaskEntity>,
    @InjectRepository(RepairRequestIntakeEntity)
    private readonly repairRequestIntakeRepository: Repository<RepairRequestIntakeEntity>,
    @InjectRepository(IntakeAnalysisAttemptEntity)
    private readonly intakeAnalysisAttemptRepository: Repository<IntakeAnalysisAttemptEntity>,
    @InjectRepository(RepairProcessEntryEntity)
    private readonly repairProcessEntryRepository: Repository<RepairProcessEntryEntity>,
    @InjectRepository(RepairRequestDiagnosticStepEntity)
    private readonly repairRequestDiagnosticStepRepository: Repository<RepairRequestDiagnosticStepEntity>,
    @InjectRepository(RepairRequestFaultPanelEntity)
    private readonly repairRequestFaultPanelRepository: Repository<RepairRequestFaultPanelEntity>,
    @InjectRepository(MaintenanceReportReviewEntity)
    private readonly maintenanceReportReviewRepository: Repository<MaintenanceReportReviewEntity>,
    @InjectRepository(ReferenceDocumentCaseDetailEntity)
    private readonly referenceDocumentCaseDetailRepository: Repository<ReferenceDocumentCaseDetailEntity>,
    @InjectRepository(AiConversationEntity)
    private readonly aiConversationRepository: Repository<AiConversationEntity>,
    @InjectRepository(AiMessageEntity)
    private readonly aiMessageRepository: Repository<AiMessageEntity>,
    @InjectRepository(AiMessageAnalysisEntity)
    private readonly aiMessageAnalysisRepository: Repository<AiMessageAnalysisEntity>,
    @InjectRepository(AiReportEntity)
    private readonly aiReportRepository: Repository<AiReportEntity>,
    @InjectRepository(EngineerResponseEntity)
    private readonly engineerResponseRepository: Repository<EngineerResponseEntity>,
    @Inject(STORED_FILE_STORAGE)
    private readonly fileStorage: StoredFileStorage,
    // 事务边界端口是**全局**提供的；离线装配（无全局根模块）下可能缺席，
    // 此时本实现**失败关闭**（不写任何业务行），而不是无事务硬写。
    @Optional()
    @Inject(TRANSACTION_RUNNER)
    private readonly transactionRunner: TransactionRunner | null,
    private readonly logger: PinoLogger,
  ) {
    // 表 → 注入仓储的映射：**构造期一次建立**（不用 switch 逐表分派）。
    //
    // 为什么不用 switch：switch 会让"表名 → 仓储"这份清单与上面的注入清单
    // 成为两处需要同步维护的地方，漏一处就会静默拿到错误仓储；
    // 这里由注入参数直接生成映射，新增表时只要补上注入即可。
    this.repositoryByTable = {
      repair_request: this.repairRequestRepository,
      repair_request_revision: this.repairRequestRevisionRepository,
      repair_request_intake: this.repairRequestIntakeRepository,
      intake_analysis_attempt: this.intakeAnalysisAttemptRepository,
      maintenance_report: this.maintenanceReportRepository,
      maintenance_report_version: this.reportVersionRepository,
      maintenance_report_attachment: this.reportAttachmentRepository,
      maintenance_report_version_attachment: this.reportVersionAttachmentRepository,
      maintenance_report_alarm: this.reportAlarmRepository,
      maintenance_report_step: this.reportStepRepository,
      maintenance_report_fault: this.reportFaultRepository,
      maintenance_report_review: this.maintenanceReportReviewRepository,
      reference_document: this.referenceDocumentRepository,
      reference_document_revision: this.documentRevisionRepository,
      reference_document_case_detail: this.referenceDocumentCaseDetailRepository,
      ai_conversation: this.aiConversationRepository,
      ai_message: this.aiMessageRepository,
      ai_message_analysis: this.aiMessageAnalysisRepository,
      ai_report: this.aiReportRepository,
      engineer_response: this.engineerResponseRepository,
      repair_process_entry: this.repairProcessEntryRepository,
      repair_request_diagnostic_step: this.repairRequestDiagnosticStepRepository,
      repair_request_fault_panel: this.repairRequestFaultPanelRepository,
      stored_file: this.storedFileRepository,
      local_upload_task: this.uploadTaskRepository,
    };
  }

  /**
   * 还原原件字节（任务 09 S2-3）。
   *
   * - 只按包内**相对路径**读文件，路径逃逸即拒绝；
   * - 逐个核对字节数与 SHA-256，不符即该原件失败（不写入半截字节）；
   * - 本机已有同引用且可读、字节一致时不重复写入；
   * - 写回后把业务行上的存储引用指向新字节（登记事实与字节保持一致）。
   *
   * **两段式**（文件与数据库非同事务）：
   * ① 逐份核对并把字节**暂存**到本机存储（文件写入不可回滚）；
   * ② 在**单个事务**内批量绑定行引用（全成或全败）。
   * ②失败 ⇒ 事务整体回滚（没有任何一份引用生效）＋ 回收本次**新建**的字节，
   * 不留下"存储里有字节、却没有行引用它"的孤儿状态。
   */
  async restoreOriginals(input: {
    organizationId: number;
    restoreId: string;
    packageRoot: string;
    originals: readonly {
      source: string;
      storage_reference: string;
      sha256: string | null;
    }[];
    files: readonly { relative_path: string; sha256: string; byte_size: number }[];
  }): Promise<{ restored: number; failed: number; reason: string | null }> {
    const fileFacts = new Map(input.files.map((file) => [file.relative_path, file]));
    // 第一步：逐份核对并**暂存字节**（文件写入不可回滚）；
    //         行引用**先不落库**，避免出现"部分行指向新字节、部分行仍是旧引用"。
    const staged = await this.stageOriginalBytes(input, fileFacts);
    const failed = staged.failed;
    const bindings = staged.bindings;
    if (failed > 0) {
      // Do not publish any references when a package file changed after verification.
      await this.discardUnboundBytes(bindings);
      return {
        restored: 0,
        failed: failed + bindings.length,
        reason: `有 ${failed} 份原件未能按包内清单还原`,
      };
    }
    // 行绑定失败（事务回滚）的份数：与"包内字节/清单核对失败"**分开计数**，
    // 因为两者对运维的含义完全不同（前者是包的问题，后者是绑定事务的问题）。
    let bindingFailed = 0;

    // 第二步：行绑定在**单个事务**内完成（全成或全败）：
    //         字节已经落盘，引用一旦半途失败会出现"部分行指向新字节"的错配。
    if (bindings.length > 0) {
      if (this.transactionRunner === null) {
        bindingFailed = bindings.length;
        await this.discardUnboundBytes(bindings);
        return {
          restored: 0,
          failed: failed + bindingFailed,
          reason: '原件字节已按包内清单还原，但事务边界不可用，不能在无事务条件下绑定原件引用',
        };
      }
      try {
        await this.transactionRunner.run(async (transactionContext) => {
          for (const binding of bindings) {
            const updated = await this.bindOriginalToRow(
              binding.source,
              binding.storageReference,
              binding.sha256,
              binding.byteSize,
              transactionContext,
            );
            if (!updated) {
              throw new Error(`原件引用绑定失败：${binding.source}`);
            }
          }
        });
      } catch {
        // 事务已整体回滚 ⇒ **没有任何一份引用生效**；
        // 已新建的字节随即回收，不留下"存储里有字节、却没有行引用它"的孤儿状态。
        bindingFailed = bindings.length;
        await this.discardUnboundBytes(bindings);
      }
    }

    // 绑定事务失败 ⇒ 没有任何一份原件还原成功（restored 必须是 0，不能是"部分成功"）
    const restored = bindingFailed === 0 ? bindings.length : 0;
    if (bindingFailed > 0) {
      return {
        restored,
        failed: failed + bindingFailed,
        reason:
          '原件字节已按包内清单还原，但原件行引用的绑定事务失败并已整体回滚' + '（原件引用未生效）',
      };
    }
    return {
      restored,
      failed,
      reason: failed === 0 ? null : `有 ${failed} 份原件未能按包内清单还原`,
    };
  }

  /**
   * 第一阶段：逐份核对包内原件并把字节**暂存**到本机存储。
   *
   * 核对不通过（清单未登记／路径逃逸／字节数或摘要不符／写入失败）的原件
   * **不写半截字节**，只计入失败数；核对通过的暂存结果进入第二阶段绑定。
   */
  private async stageOriginalBytes(
    input: {
      packageRoot: string;
      originals: readonly {
        source: string;
        storage_reference: string;
        sha256: string | null;
      }[];
    },
    fileFacts: ReadonlyMap<string, { sha256: string; byte_size: number }>,
  ): Promise<{
    failed: number;
    bindings: {
      source: string;
      storageReference: string;
      sha256: string;
      byteSize: number;
      /** 本次是否**新建**了字节文件：只有新建的才允许在绑定失败时回收 */
      created: boolean;
    }[];
  }> {
    let failed = 0;
    const bindings: {
      source: string;
      storageReference: string;
      sha256: string;
      byteSize: number;
      created: boolean;
    }[] = [];
    const groups = new Map<string, (typeof input.originals)[number][]>();
    for (const original of input.originals) {
      const group = groups.get(original.storage_reference) ?? [];
      group.push(original);
      groups.set(original.storage_reference, group);
    }
    for (const [reference, originals] of groups) {
      try {
        const relativePath = `files/${reference}`;
        const fact = fileFacts.get(relativePath);
        if (fact === undefined) {
          failed += originals.length;
          continue;
        }
        const absolutePath = nodePath.resolve(input.packageRoot, relativePath);
        const root = nodePath.resolve(input.packageRoot);
        if (!absolutePath.startsWith(root + nodePath.sep) || !existsSync(absolutePath)) {
          failed += originals.length;
          continue;
        }
        const bytes = readFileSync(absolutePath);
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (
          bytes.byteLength !== fact.byte_size ||
          digest !== fact.sha256.toLowerCase() ||
          originals.some(({ sha256 }) => sha256 !== null && sha256.toLowerCase() !== digest)
        ) {
          failed += originals.length;
          continue;
        }
        const written = await this.writeOriginalBytes(reference, bytes, digest);
        if (written === null) {
          failed += originals.length;
          continue;
        }
        for (const [index, original] of originals.entries()) {
          bindings.push({
            source: original.source,
            storageReference: written.storageReference,
            sha256: digest,
            byteSize: bytes.byteLength,
            // Multiple rows share this file; compensate it once at most.
            created: index === 0 && written.created,
          });
        }
      } catch {
        failed += originals.length;
      }
    }
    return { failed, bindings };
  }

  /**
   * 写入原件字节。
   *
   * 本机同引用**且字节与包内清单一致**时直接复用（避免留下孤儿副本）；
   * 本机同引用但字节**不一致**（备份后被替换／截断）时**必须按包内字节重写**——
   * 否则会把"登记摘要＝备份摘要、实际字节＝本机旧字节"的错配写进业务行，
   * 后续完整性核对必然失败。
   *
   * 返回值带 `created`：只有**本次新建**的字节才允许在绑定失败时被回收，
   * 复用既有引用的字节属于恢复前的原有数据，删除它会造成数据丢失。
   */
  private async writeOriginalBytes(
    originalReference: string,
    bytes: Buffer,
    expectedSha256: string,
  ): Promise<{ storageReference: string; created: boolean } | null> {
    try {
      const identical = await this.fileStorage.verifyIntegrity(
        originalReference,
        expectedSha256,
        bytes.byteLength,
      );
      if (identical) {
        return { storageReference: originalReference, created: false };
      }
    } catch {
      // 本机已无该引用（或不可读）：按包内字节重新写入
    }
    const extension = nodePath.extname(originalReference).slice(1);
    try {
      const storageReference = await this.fileStorage.save(bytes, extension);
      return { storageReference, created: true };
    } catch {
      return null;
    }
  }

  /**
   * 回收**本次新建**但未绑定成功的原件字节（补偿清理）。
   *
   * 只回收 `created = true` 的引用：**复用**本机既有引用的字节属于原有数据，
   * 删除它会把恢复前的原件一并弄丢。
   *
   * 清理是**尽力而为**：失败只记日志，不掩盖主失败原因（原件未还原才是主因）。
   */
  private async discardUnboundBytes(
    bindings: readonly { storageReference: string; created: boolean }[],
  ): Promise<void> {
    for (const binding of bindings) {
      if (!binding.created) {
        continue;
      }
      try {
        await this.fileStorage.delete(binding.storageReference);
      } catch (error) {
        this.logger.warn(
          { err: error, storageReference: binding.storageReference },
          '原件行绑定失败后的孤儿字节回收失败',
        );
      }
    }
  }

  /** 把新写入的字节绑定回业务行（存储引用、校验值、字节数） */
  private async bindOriginalToRow(
    source: string,
    storageReference: string,
    sha256: string,
    byteSize: number,
    transactionContext?: PersistenceTransactionContext,
  ): Promise<boolean> {
    const [kind, identifier] = source.split(':');
    const id = Number(identifier);
    if (kind === 'stored_file' && identifier !== undefined && identifier !== '') {
      const repository = this.repositoryForTable('stored_file', transactionContext);
      if (repository === null) {
        return false;
      }
      const result = await repository.update(
        { fileId: identifier },
        { storageReference, checksumSha256: sha256, byteSize: String(byteSize) },
      );
      return (result.affected ?? 0) > 0;
    }
    if (kind === 'reference_document' && Number.isInteger(id) && id > 0) {
      // 资料行只登记存储引用（无独立校验值／字节数列），按引用更新
      const repository = this.repositoryForTable('reference_document', transactionContext);
      if (repository === null) {
        return false;
      }
      const result = await repository.update({ id }, { storageReference, storageBackend: 'LOCAL' });
      return (result.affected ?? 0) > 0;
    }
    if (kind === 'maintenance_report_attachment' && Number.isInteger(id) && id > 0) {
      // 报告附件**自带**存储引用与校验值：必须一并指向还原后的字节，
      // 否则附件仍指向备份前（可能已被清理）的旧引用。
      const repository = this.repositoryForTable(
        'maintenance_report_attachment',
        transactionContext,
      );
      if (repository === null) {
        return false;
      }
      const result = await repository.update(
        { id },
        { storageReference, storageBackend: 'LOCAL', checksumSha256: sha256, byteSize },
      );
      return (result.affected ?? 0) > 0;
    }
    return false;
  }

  async write(request: LocalRestoreRecordWriteRequest): Promise<LocalRestoreRecordWriteOutcome> {
    const consistency = this.checkScopeConsistency(request);
    if (consistency !== null) {
      return {
        status: 'FAILED',
        rejectedBeforeWrite: true,
        written: 0,
        counts: {},
        reason: consistency,
      };
    }
    if (this.transactionRunner === null) {
      return {
        status: 'FAILED',
        rejectedBeforeWrite: true,
        written: 0,
        counts: {},
        reason: '事务边界不可用，不能在无事务条件下恢复业务数据',
      };
    }

    let writeStarted = false;
    try {
      return await this.transactionRunner.run(async (context) => {
        const rawPayload = new Map(request.tables.map((entry) => [entry.table, entry.rows]));
        const rawCurrent = await this.lockCurrentRows(request, context);
        const retained = await planRetainedRepairOriginals(
          request.organizationId,
          rawPayload,
          rawCurrent,
          request.originals ?? [],
          this.retainedLookup(context, 'pessimistic_write'),
          this.fileStorage.verifyIntegrity.bind(this.fileStorage),
        );
        const keptIds = new Set(retained.map((file) => file.fileId));
        const keptSources = retained.map((file) => 'stored_file:' + file.fileId);
        const payload = this.excludeRetainedFileWrites(rawPayload, keptIds);
        const current = this.excludeRetainedFileWrites(rawCurrent, keptIds);
        const originals = request.originals?.filter(
          (original) => !keptSources.includes(original.source),
        );
        assertRestoreRows(payload, request.organizationId, request.installationId, originals);
        assertRestoreRows(current, request.organizationId, request.installationId);

        const suppressionFacts = this.captureSuppressionFacts(current, payload);
        const effective = new Map(payload);
        for (const fact of suppressionFacts) {
          effective.set(
            fact.table,
            (effective.get(fact.table) ?? []).map((row) =>
              restoreIdentity(fact.table, row) === restoreIdentity(fact.table, fact.entity)
                ? fact.entity
                : row,
            ),
          );
        }
        assertRestoreRows(effective, request.organizationId, request.installationId, originals);
        await this.assertCurrentBoundary(current, payload, effective, retained, context);
        // From this point on, a failure must not be reported as a no-write rejection.
        writeStarted = [...current.values(), ...payload.values()].some((rows) => rows.length > 0);

        const intakes = current.get('repair_request_intake') ?? [];
        const linkedKeys = intakes
          .filter((row) => row.convertedRequestId != null)
          .map((row) => restoreKey('repair_request_intake', row));
        if (linkedKeys.length > 0) {
          const repository = this.requireRepository('repair_request_intake', context);
          for (const keys of this.keyBatches(linkedKeys)) {
            await repository
              .createQueryBuilder()
              .update()
              .set({ convertedRequestId: null })
              .whereInIds(keys)
              .execute();
          }
        }
        for (const table of [...RESTORE_TABLES].reverse()) {
          const keys = (current.get(table) ?? []).map((row) => restoreKey(table, row));
          for (const batch of this.keyBatches(keys)) {
            await this.requireRepository(table, context)
              .createQueryBuilder()
              .delete()
              .whereInIds(batch)
              .execute();
          }
        }
        const counts: Record<string, number> = {};
        let written = 0;
        const deferred: { id: number; value: number | null }[] = [];
        for (const table of RESTORE_TABLES) {
          const rows = payload.get(table);
          if (rows !== undefined) {
            counts[table] = await this.insertRows(table, rows, deferred, context);
            written += counts[table];
          }
        }
        await this.applyDeferredForeignKeys(deferred, context);
        await this.applySuppressionFacts(suppressionFacts, context);
        return {
          status: 'WRITTEN',
          written,
          counts,
          reason: null,
          ...(retained.length === 0
            ? {}
            : {
                retainedOriginals: {
                  sources: keptSources,
                  verify: () => this.verifyRetainedOriginals(retained),
                },
              }),
        };
      });
    } catch (error) {
      this.logger.error({ err: error }, '恢复写入失败');
      return {
        status: 'FAILED',
        ...(writeStarted ? {} : { rejectedBeforeWrite: true as const }),
        written: 0,
        counts: {},
        reason:
          error instanceof RestoreScopeRejected
            ? error.message
            : LOCAL_BACKUP_FAILURE_REASON.RESTORE_WRITE_FAILED,
      };
    }
  }

  private excludeRetainedFileWrites(rows: RestoreRows, keptIds: ReadonlySet<string>): RestoreRows {
    const fileRows = rows.get('stored_file');
    if (fileRows === undefined || keptIds.size === 0) {
      return rows;
    }
    return new Map(rows).set(
      'stored_file',
      fileRows.filter((row) => typeof row.fileId !== 'string' || !keptIds.has(row.fileId)),
    );
  }

  private retainedLookup(
    context: PersistenceTransactionContext,
    mode: 'pessimistic_read' | 'pessimistic_write',
  ) {
    return (table: LocalRestoreRecordTable, key: RestoreKey): Promise<RestoreRow[]> =>
      this.requireRepository(table, context).find({
        where: key,
        withDeleted: true,
        lock: { mode },
      });
  }

  private async verifyRetainedOriginals(
    retained: readonly RetainedRepairOriginal[],
  ): Promise<void> {
    if (this.transactionRunner === null) {
      throw new RestoreScopeRejected();
    }
    await this.transactionRunner.run((context) =>
      verifyRetainedRepairOriginals(
        retained,
        this.retainedLookup(context, 'pessimistic_read'),
        this.fileStorage.verifyIntegrity.bind(this.fileStorage),
      ),
    );
  }

  private requireRepository(
    table: LocalRestoreRecordTable,
    context: PersistenceTransactionContext,
  ): Repository<ObjectLiteral> {
    const repository = this.repositoryForTable(table, context);
    if (repository === null) {
      throw new Error('恢复缺少业务仓储');
    }
    return repository;
  }

  private keyBatches(keys: readonly RestoreKey[]): RestoreKey[][] {
    const batches: RestoreKey[][] = [];
    for (let i = 0; i < keys.length; i += 200) {
      batches.push(keys.slice(i, i + 200));
    }
    return batches;
  }

  private async lockCurrentRows(
    request: LocalRestoreRecordWriteRequest,
    context: PersistenceTransactionContext,
  ): Promise<RestoreRows> {
    const current = new Map<LocalRestoreRecordTable, RestoreRow[]>();
    const ambiguous = await this.requireRepository('repair_request_intake', context)
      .createQueryBuilder('t')
      .withDeleted()
      .setLock('pessimistic_write')
      .where(buildAmbiguousIntakeScopePredicate(), { organizationId: request.organizationId })
      .getMany();
    if (ambiguous.length > 0) {
      throw new RestoreScopeRejected();
    }
    // Keep the explicit row set inside the same transaction as unlink/delete/insert.
    // The scope predicates are never re-evaluated to select rows for DML.
    const present = new Set(request.tables.map((entry) => entry.table));
    for (const table of RESTORE_TABLES) {
      if (!present.has(table)) {
        continue;
      }
      const query = this.requireRepository(table, context)
        .createQueryBuilder('t')
        .withDeleted()
        .setLock('pessimistic_write');
      this.applyScopeFilter(query, table, request.organizationId, request.installationId);
      current.set(table, await query.getMany());
    }
    return current;
  }

  private async assertCurrentBoundary(
    current: RestoreRows,
    source: RestoreRows,
    effective: RestoreRows,
    retained: readonly RetainedRepairOriginal[],
    context: PersistenceTransactionContext,
  ): Promise<void> {
    const manager: EntityManager = getTypeOrmEntityManager(context);
    const currentKeys = new Map(
      [...current].map(([table, rows]) => [
        table,
        new Set(rows.map((row) => restoreIdentity(table, row))),
      ]),
    );

    // Primary key reuse may otherwise target a live row outside the restore scope.
    for (const [table, rows] of source) {
      for (const keys of this.keyBatches(rows.map((row) => restoreKey(table, row)))) {
        const found = await this.requireRepository(table, context).find({
          where: keys,
          withDeleted: true,
          lock: { mode: 'pessimistic_write' },
        });
        if (found.some((row) => !currentKeys.get(table)?.has(restoreIdentity(table, row)))) {
          throw new RestoreScopeRejected();
        }
      }
    }

    await this.assertForeignKeyBoundary(
      current,
      [source, effective, current],
      currentKeys,
      retained,
      manager,
    );
    await this.assertPhysicalOriginalBoundary([current, source, effective], currentKeys, context);
  }

  private async assertForeignKeyBoundary(
    current: RestoreRows,
    snapshots: readonly RestoreRows[],
    currentKeys: ReadonlyMap<LocalRestoreRecordTable, ReadonlySet<string>>,
    retained: readonly RetainedRepairOriginal[],
    manager: EntityManager,
  ): Promise<void> {
    const tableNames = new Map(RESTORE_TABLES.map((table) => [String(table), table]));
    // The registered entity foreign keys include incoming references from tables not
    // in the replaceable set. Check those too, without selecting unrelated rows.
    for (const entity of manager.connection.entityMetadatas) {
      const table = tableNames.get(entity.tableName);
      for (const fk of entity.foreignKeys) {
        const parent = tableNames.get(fk.referencedEntityMetadata.tableName);
        if (parent === undefined) {
          continue;
        }
        const local = fk.columns.map((column) => column.propertyName);
        const remote = fk.referencedColumns.map((column) => column.propertyName);
        if (table !== undefined) {
          const relationKey = (row: RestoreRow, columns: string[]) =>
            JSON.stringify(columns.map((column) => String(row[column])));
          for (const subset of snapshots) {
            const parentKeys = new Set(
              (subset.get(parent) ?? []).map((row) => relationKey(row, remote)),
            );
            if (
              (subset.get(table) ?? []).some(
                (row) =>
                  local.every((column) => row[column] != null) &&
                  !parentKeys.has(relationKey(row, local)) &&
                  !(
                    parent === 'stored_file' &&
                    isRetainedRepairEdge(table, local, remote, row, retained)
                  ),
              )
            ) {
              throw new RestoreScopeRejected();
            }
          }
        }
        const kept = parent === 'stored_file' ? retained : [];
        if (
          kept.length > 0 &&
          (remote.length !== 1 || remote[0] !== 'fileId' || local.length !== 1)
        ) {
          throw new RestoreScopeRejected();
        }
        const lookup = [
          ...(current.get(parent) ?? []),
          ...kept.map(({ fileId }) => ({ fileId })),
        ].map((row: RestoreRow) => {
          const key: RestoreKey = {};
          local.forEach((column, index) => {
            const value = row[remote[index]];
            if (typeof value !== 'string' && typeof value !== 'number') {
              throw new RestoreScopeRejected();
            }
            key[column] = value;
          });
          return key;
        });
        for (const keys of this.keyBatches(lookup)) {
          const incoming = await manager.getRepository<ObjectLiteral>(entity.target).find({
            where: keys,
            withDeleted: true,
            lock: { mode: 'pessimistic_write' },
          });
          if (
            incoming.some((row) =>
              kept.some((file) => row[local[0]] === file.fileId)
                ? !isRetainedRepairEdge(table, local, remote, row, kept)
                : table === undefined || !currentKeys.get(table)?.has(restoreIdentity(table, row)),
            )
          ) {
            throw new RestoreScopeRejected();
          }
        }
      }
    }
  }

  private async assertPhysicalOriginalBoundary(
    snapshots: readonly RestoreRows[],
    currentKeys: ReadonlyMap<LocalRestoreRecordTable, ReadonlySet<string>>,
    context: PersistenceTransactionContext,
  ): Promise<void> {
    const references = [
      ...new Set(
        snapshots.flatMap((subset) =>
          RESTORE_ORIGINAL_TABLES.flatMap((table) =>
            (subset.get(table) ?? [])
              .map((row) => row.storageReference)
              .filter((value): value is string => typeof value === 'string' && value !== ''),
          ),
        ),
      ),
    ];
    // Check physical references as well as FK edges: aliases can point at the
    // same object without sharing a row or having a relational constraint.
    for (const table of RESTORE_ORIGINAL_TABLES) {
      for (let i = 0; i < references.length; i += 200) {
        const found = await this.requireRepository(table, context).find({
          where: { storageReference: In(references.slice(i, i + 200)) },
          withDeleted: true,
          lock: { mode: 'pessimistic_write' },
        });
        if (found.some((row) => !currentKeys.get(table)?.has(restoreIdentity(table, row)))) {
          throw new RestoreScopeRejected();
        }
      }
    }
  }

  async count(input: {
    organizationId: number;
    installationId: string;
    table: LocalRestoreRecordTable;
  }): Promise<number> {
    const repository = this.repositoryForTable(input.table);
    if (repository === null) {
      return 0;
    }
    const queryBuilder = repository.createQueryBuilder('t');
    this.applyScopeFilter(queryBuilder, input.table, input.organizationId, input.installationId);
    return queryBuilder.getCount();
  }

  /**
   * 载荷范围一致性检查（失败关闭）。
   *
   * - 载荷出现范围外的表 ⇒ 拒绝（不接受"多出来的"业务行）；
   * - 载荷缺少某张表的**子表** ⇒ 拒绝（清空父表会让子表外键悬空，
   *   写回后数据库不自洽）；
   * - 载荷缺少**范围根表** ⇒ 拒绝（该表既不清空、也不写回、也不核验，
   *   会留下"部分表已替换、部分表仍是恢复前旧值"的自相矛盾状态，
   *   即**静默部分恢复**——失败关闭比半恢复更安全）。
   */
  private checkScopeConsistency(request: LocalRestoreRecordWriteRequest): string | null {
    const payloadTables = new Set(request.tables.map((entry) => entry.table));
    if (
      payloadTables.size !== request.tables.length ||
      request.tables.some((entry) => !Array.isArray(entry.rows))
    ) {
      return '备份载荷包含重复表或非法行集，请重新生成备份';
    }
    for (const table of payloadTables) {
      if (!this.supportedTables.includes(table)) {
        return `备份载荷包含本机不支持恢复的业务表（${table}），该次恢复已拒绝`;
      }
    }
    for (const table of this.supportedTables) {
      if (!payloadTables.has(table)) {
        continue;
      }
      const children = this.supportedTables.filter(
        (candidate) => BACKUP_TABLE_DESCRIPTORS[candidate].parentTable === table,
      );
      const missingChild = children.find((child) => !payloadTables.has(child));
      if (missingChild !== undefined) {
        return (
          `备份载荷缺少子表数据（${missingChild}），无法安全替换父表（${table}）：` +
          '该备份包未包含报告版本等业务历史数据，恢复会丢失这些事实，请重新生成备份后再恢复'
        );
      }
    }
    // 范围根表（无父表）必须齐备：缺它时该表不会被清空也不会被写回，
    // 恢复结束后的库处于"一半新一半旧"的自相矛盾状态 ⇒ 显式拒绝（失败关闭）。
    const missingRoot = this.supportedTables.find(
      (candidate) =>
        BACKUP_TABLE_DESCRIPTORS[candidate].parentTable === undefined &&
        !payloadTables.has(candidate),
    );
    if (missingRoot !== undefined) {
      return (
        `备份载荷缺少范围表数据（${missingRoot}），恢复会遗漏该业务事实：` +
        '该备份包与本机支持的数据范围不一致，请重新生成备份后再恢复'
      );
    }
    return null;
  }

  /** 只保留同时出现在来源包中的删除／下架事实，不把仅存在于当前库的行重新插回。 */
  private captureSuppressionFacts(current: RestoreRows, payload: RestoreRows): SuppressionFact[] {
    const facts: SuppressionFact[] = [];
    for (const [table, rows] of current) {
      const suppression = BACKUP_TABLE_DESCRIPTORS[table].suppression;
      if (suppression === undefined) {
        continue;
      }
      const incoming = new Set(
        (payload.get(table) ?? []).map((row) => restoreIdentity(table, row)),
      );
      for (const row of rows) {
        if (incoming.has(restoreIdentity(table, row)) && isSuppressed(row, suppression)) {
          facts.push({ table, entity: row });
        }
      }
    }
    return facts;
  }

  /**
   * 回填抑制事实：把恢复当下的**整行事实**写回（已删除／已下架的内容不被旧包复活）。
   *
   * 只处理**载荷里也存在的行**：备份之后才新建又删除的行不在载荷内，
   * 随恢复一起消失（恢复＝回到备份时刻），不会以"未删除"形态复活。
   */
  private async applySuppressionFacts(
    facts: readonly SuppressionFact[],
    transactionContext?: PersistenceTransactionContext,
  ): Promise<void> {
    for (const fact of facts) {
      const repository = this.repositoryForTable(fact.table, transactionContext);
      if (repository === null) {
        // 失败关闭：回填被静默跳过 ⇒ 抑制事实丢失 ⇒ 删除／下架的记录被旧包复活。
        throw new Error(`恢复写入缺少仓储：${fact.table}`);
      }
      await repository.save(fact.entity as never);
    }
  }

  /**
   * 写回一表的全行（主键按备份原值保留，恢复后业务身份不漂移）。
   *
   * `repair_request_intake` 的 `converted_request_id` 与工单互为外键（双向），
   * 插入时先置空、登记到 `deferred`，待工单写入完成后回填。
   */
  private async insertRows(
    table: LocalRestoreRecordTable,
    rows: readonly Record<string, unknown>[],
    deferred: { id: number; value: number | null }[],
    transactionContext?: PersistenceTransactionContext,
  ): Promise<number> {
    if (rows.length === 0) {
      return 0;
    }
    const repository = this.repositoryForTable(table, transactionContext);
    if (repository === null) {
      throw new Error(`恢复写入缺少仓储：${table}`);
    }
    const prepared = rows.map((row) => ({ ...row }));
    if (table === DEFERRED_FOREIGN_KEY_TABLE) {
      for (const row of prepared) {
        const value = row[DEFERRED_FOREIGN_KEY_COLUMN];
        if (value === null || value === undefined) {
          continue;
        }
        deferred.push({ id: row.id as number, value: value as number | null });
        delete row[DEFERRED_FOREIGN_KEY_COLUMN];
      }
    }
    const entities = prepared.map((row) => repository.create(row));
    await repository.insert(entities);
    return entities.length;
  }

  /** 回填延后外键（双向外键的另一半） */
  private async applyDeferredForeignKeys(
    deferred: readonly { id: number; value: number | null }[],
    transactionContext?: PersistenceTransactionContext,
  ): Promise<void> {
    if (deferred.length === 0) {
      return;
    }
    const repository = this.repositoryForTable('repair_request_intake', transactionContext);
    if (repository === null) {
      throw new Error('恢复写入缺少仓储：repair_request_intake');
    }
    for (const item of deferred) {
      if (typeof item.id !== 'number') {
        throw new Error('延后外键回填缺少 intake 主键');
      }
      await repository.update({ id: item.id }, { convertedRequestId: item.value });
    }
  }

  /**
   * 按**逐表口径**圈定本公司数据区。
   *
   * 谓词由 core 的 `buildOrganizationScopePredicate` 统一生成（备份侧同源）：
   * 根表按公司列、子表按父表公司归属（递归）、本机运行数据按安装 × 公司。
   */
  private applyScopeFilter(
    queryBuilder: ReturnType<Repository<ObjectLiteral>['createQueryBuilder']>,
    table: BackupScopeTable,
    organizationId: number,
    installationId: string,
    /**
     * 表别名：**DELETE 语句没有别名**（`DELETE FROM t WHERE ...` 里的 `t.` 不是表别名）。
     * 之前清库路径复用 SELECT 的别名写法 ⇒ 真实库上
     * `Unknown column 't.document_id' in 'IN/ALL/ANY subquery'` ⇒ 恢复写入必然失败。
     */
    alias: string | null = 't',
  ): void {
    queryBuilder.where(buildOrganizationScopePredicate(table, alias), {
      organizationId,
      installationId,
    });
  }

  /**
   * 取某张表的仓储。
   *
   * **有事务上下文时必须取事务内的仓储**（`manager.getRepository`）：
   * 注入的普通仓储走的是数据源默认连接，**不在事务里**，
   * 会让"事务已开但写在事务外自动提交"⇒ 中途失败留下半截数据。
   * 实体类型从注入仓储的 `target` 取，避免维护两套表→实体映射。
   */
  private repositoryForTable(
    table: string,
    transactionContext?: PersistenceTransactionContext,
  ): Repository<ObjectLiteral> | null {
    const injected = this.injectedRepositoryForTable(table);
    if (injected === null) {
      return null;
    }
    if (transactionContext === undefined) {
      return injected;
    }
    return getTypeOrmEntityManager(transactionContext).getRepository(injected.target);
  }

  private injectedRepositoryForTable(table: string): Repository<ObjectLiteral> | null {
    return this.repositoryByTable[table] ?? null;
  }
}
