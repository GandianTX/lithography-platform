// src/usecases/repair-request/close-repair-request.usecase.ts

import type { UsecaseSession } from '@app-types/auth/session.types';
import type { PersistenceTransactionContext } from '@app-types/common/transaction.types';
import {
  RepairRequestHandlingResult,
  RepairRequestHandlingStatus,
} from '@app-types/models/repair-request.types';
import { DomainError, REPAIR_REQUEST_ERROR } from '@core/common/errors/domain-error';
import { isRepairRequestEnded } from '@core/repair-request/policy/repair-process-write.policy';
import {
  MAINTENANCE_FACT_FIELD,
  collectMissingMaintenanceFacts,
  resolveMaintenanceFaultBranchKind,
  type MaintenanceFactField,
} from '@core/repair-request/policy/repair-maintenance-facts-completeness.policy';
import {
  isTerminalHandlingStatus,
  resolveRepairRequestHandlingStatus,
} from '@core/repair-request/policy/repair-request-handling.policy';
import { normalizeClosureReason } from '@core/repair-request/policy/repair-request-write-normalize.policy';
import { Inject, Injectable } from '@nestjs/common';
import type {
  RepairMaintenanceFaultPanelView,
  RepairMaintenanceStepView,
  RepairProcessBindingTargetSnapshot,
} from '@src/modules/lithography/lithography.types';
import { OrganizationQueryService } from '@src/modules/lithography/queries/organization.query.service';
import { RepairRequestMaintenanceQueryService } from '@src/modules/lithography/queries/repair-request-maintenance.query.service';
import { TrustedOrganizationContextQueryService } from '@src/modules/lithography/queries/trusted-organization-context.query.service';
import { LocalWriteHoldService } from '@src/modules/lithography/local-write-hold.service';
import { RepairRequestService } from '@src/modules/lithography/repair-request.service';
import {
  TRANSACTION_RUNNER,
  type TransactionRunner,
} from '@src/usecases/common/ports/transaction-runner.contract';
import { assertRepairRequestId } from './assert-repair-request-id';
import { assertEngineerWritePermission } from './engineer-write-permission';

export type CloseRepairRequestCommand = {
  session: UsecaseSession;
  requestId: number;
  handlingResult: RepairRequestHandlingResult;
  /** 中断/无法修复必须填写原因；其他结果可选 */
  closureReason?: string | null;
  /** 工程师打开结单确认时看到的维修记录版本号；必须显式传入，0 是合法值 */
  maintenanceVersionNo?: number;
};

export type RepairRequestClosureView = {
  requestId: number;
  closureStatus: string;
  closedAt: Date;
  closureReason: string | null;
  handlingResult: RepairRequestHandlingResult;
  handlingStatus: RepairRequestHandlingStatus;
  handlingEndedAt: Date | null;
};

/** 结单缺项字段的用户可读名称（顺序与 core 规则一致） */
const MAINTENANCE_FACT_LABEL: Readonly<Record<MaintenanceFactField, string>> = {
  [MAINTENANCE_FACT_FIELD.CUSTOMER_FACTORY_NAME]: '客户厂家',
  [MAINTENANCE_FACT_FIELD.MAINTENANCE_DATE]: '维修日期',
  [MAINTENANCE_FACT_FIELD.EQUIPMENT_MODEL]: '设备型号',
  [MAINTENANCE_FACT_FIELD.HANDLING_RESULT]: '维修结果',
  [MAINTENANCE_FACT_FIELD.STEPS]: '排查步骤（至少一条）',
  // 2026-12 口径：结单要求工程师填写的 INITIAL 初始故障，步骤/复位新故障不能替代
  [MAINTENANCE_FACT_FIELD.FAULTS]: '初始故障信息',
};

/** 结单用到的已保存维修事实（字段口径与工单维修总结同源） */
type ClosureMaintenanceFacts = {
  customerFactoryName: string | null;
  maintenanceDate: string | null;
  equipmentModelId: number | null;
  steps: RepairMaintenanceStepView[];
  panels: RepairMaintenanceFaultPanelView[];
};

/**
 * 工单结单用例（任务 04 第一轮）。
 *
 * - 仅工单接单工程师本人、同组织可结单；非接单人或跨公司失败关闭；
 * - 四类终结结果经固定策略映射为终结处理状态；中断改由独立用例记录，不在此结单；
 * - 结单与回复互相独立：本用例不删除、不改写任何回复记录，也不依赖回复存在；
 * - 结单后内部过程与回复由各自写用例按 CLOSED_STATE_CONFLICT 拒绝写入；
 * - 结单前按与工单维修总结相同的必填口径检查已保存维修事实与本次处理结果
 *   （2026-12 对齐）：存在缺项时一次列出全部缺项，且不写结单状态、处理结果与时间。
 *   维修记录仍可分次保存，保存路径不做完整性校验。
 */
@Injectable()
export class CloseRepairRequestUsecase {
  constructor(
    private readonly repairRequestService: RepairRequestService,
    private readonly maintenanceQueryService: RepairRequestMaintenanceQueryService,
    private readonly organizationQueryService: OrganizationQueryService,
    private readonly trustedOrganizationContext: TrustedOrganizationContextQueryService,
    private readonly localWriteHoldService: LocalWriteHoldService,
    @Inject(TRANSACTION_RUNNER)
    private readonly transactionRunner: TransactionRunner,
  ) {}

  async execute(command: CloseRepairRequestCommand): Promise<RepairRequestClosureView> {
    assertEngineerWritePermission(command.session, '结单');
    assertRepairRequestId(command.requestId);
    const handlingResult = normalizeHandlingResult(command.handlingResult);
    if (handlingResult === RepairRequestHandlingResult.INTERRUPTED) {
      throw new DomainError(
        REPAIR_REQUEST_ERROR.INVALID_PARAMS,
        '维修中断请使用中断记录操作，不通过结单写入',
      );
    }
    const maintenanceVersionNo = normalizeMaintenanceVersionNo(command.maintenanceVersionNo);
    const closureReason = normalizeClosureReason(command.closureReason, handlingResult);
    const now = new Date();
    const handlingStatus = resolveRepairRequestHandlingStatus(handlingResult);
    const handlingEndedAt = isTerminalHandlingStatus(handlingStatus) ? now : null;

    return this.transactionRunner.run(async (transactionContext) => {
      const membership = await this.trustedOrganizationContext.resolveForAccount({
        accountId: command.session.accountId,
        transactionContext,
      });
      const target = await this.repairRequestService.findProcessWriteTargetForUpdate(
        command.requestId,
        transactionContext,
      );
      this.assertClosableTarget(target, command, membership.organizationId, maintenanceVersionNo);

      // 恢复期写入冻结：该工单所属公司数据区正在恢复时不得结单（写入会被整体替换掉）
      await this.localWriteHoldService.assertBusinessWritableInTransaction({
        organizationId: target?.ownerOrganizationId ?? null,
        transactionContext,
      });

      // 2026-12 对齐：权限/版本/停写校验通过后、写结单事实前，按正式总结同一口径
      // 检查已保存维修事实与本次处理结果；缺项一次返回，失败不写任何结单字段
      const maintenanceFacts = await this.readClosureMaintenanceFacts(
        command.requestId,
        transactionContext,
      );
      this.assertMaintenanceFactsComplete(maintenanceFacts, handlingResult, command.requestId);

      const affected = await this.repairRequestService.closeRequest(
        {
          requestId: command.requestId,
          engineerAccountId: command.session.accountId,
          handlingResult,
          handlingStatus,
          handlingEndedAt,
          closureReason,
          closedAt: now,
        },
        transactionContext,
      );
      if (affected !== 1) {
        throw new DomainError(
          REPAIR_REQUEST_ERROR.CLOSED_STATE_CONFLICT,
          '工单已结单或状态已变化，请刷新后重试',
          { requestId: command.requestId },
        );
      }

      return {
        requestId: command.requestId,
        closureStatus: 'CLOSED',
        closedAt: now,
        closureReason,
        handlingResult,
        handlingStatus,
        handlingEndedAt,
      };
    });
  }

  /**
   * 结单事务内读取与已确认版本一致的维修事实（工单行已加锁，写入已被串行化）。
   *
   * - 客户厂家取工单的客户公司名称、机型取工单机型：能从工单取得，不要求重复填写；
   * - 维修日期与步骤/故障面板取当前已保存维修记录，不以结单时间代填；
   * - 不读取前端草稿或非事务二次读取；可选项（复位结果/补充说明/原件）不参与判定。
   */
  private async readClosureMaintenanceFacts(
    requestId: number,
    transactionContext: PersistenceTransactionContext,
  ): Promise<ClosureMaintenanceFacts> {
    const request = await this.repairRequestService.findSnapshotById(requestId, transactionContext);
    if (request === null) {
      throw new DomainError(REPAIR_REQUEST_ERROR.NOT_FOUND, '维修申请不存在或不可操作', {
        requestId,
      });
    }
    const [record, steps, panels] = await Promise.all([
      this.maintenanceQueryService.findRecord(requestId, transactionContext),
      this.maintenanceQueryService.listSteps(requestId, transactionContext),
      this.maintenanceQueryService.listFaultPanels(requestId, transactionContext),
    ]);
    const customerFactoryName =
      request.customerOrganizationId === null
        ? null
        : await this.organizationQueryService.findOrganizationNameById({
            organizationId: request.customerOrganizationId,
            transactionContext,
          });
    return {
      customerFactoryName,
      maintenanceDate: record?.maintenanceDate ?? null,
      equipmentModelId: request.equipmentModelId,
      steps,
      panels,
    };
  }

  /**
   * 结单前完整性校验：与正式提交工单维修总结共用 core 纯规则。
   *
   * 存在多个缺项时一次列出全部（而不是逐个报错）；错误码是结单专用的
   * `MAINTENANCE_FACTS_INCOMPLETE`（对外大类仍为 BAD_USER_INPUT），
   * `details.missingFields` 只含 core 固定字段键白名单，生产响应按该白名单
   * 投影后外发，前端据此本地化逐项展示；中文 message 仅作日志与非 UI 兜底。
   * 故障缺项只认 INITIAL 初始故障：步骤新故障、复位新故障或客户报修原文
   * 都不能代替工程师填写的初始故障。保存维修记录不经过本校验。
   */
  private assertMaintenanceFactsComplete(
    facts: ClosureMaintenanceFacts,
    handlingResult: RepairRequestHandlingResult,
    requestId: number,
  ): void {
    const missing = collectMissingMaintenanceFacts({
      customerFactoryName: facts.customerFactoryName,
      maintenanceDate: facts.maintenanceDate,
      equipmentModelId: facts.equipmentModelId,
      equipmentModelText: null,
      handlingResult,
      steps: facts.steps,
      // 结单侧故障类型来自面板 panelType；这里统一成与工单总结 branchKind
      // 同一领域事实后再交给共享规则判定 INITIAL
      faults: facts.panels.map((panel) => ({
        branchKind: resolveMaintenanceFaultBranchKind(panel.panelType),
      })),
      requireInitialFault: true,
    });
    if (missing.length === 0) {
      return;
    }
    throw new DomainError(
      REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      `维修记录缺少必填内容，请补齐并保存后再结单：${missing
        .map((field) => MAINTENANCE_FACT_LABEL[field])
        .join('、')}`,
      { requestId, missingFields: missing },
    );
  }

  private assertClosableTarget(
    target: RepairProcessBindingTargetSnapshot | null,
    command: CloseRepairRequestCommand,
    viewerOrganizationId: number,
    maintenanceVersionNo: number,
  ): void {
    if (
      !target ||
      target.deprecated ||
      target.serviceOrganizationId === null ||
      target.serviceOrganizationId !== viewerOrganizationId
    ) {
      throw new DomainError(REPAIR_REQUEST_ERROR.NOT_FOUND, '维修申请不存在或不可操作', {
        requestId: command.requestId,
      });
    }
    if (!target.isAccepted || target.acceptedByEngineerAccountId !== command.session.accountId) {
      throw new DomainError(REPAIR_REQUEST_ERROR.NOT_ACCEPTED, '仅接单工程师可以结单', {
        requestId: command.requestId,
      });
    }
    if (isRepairRequestEnded(target)) {
      throw new DomainError(REPAIR_REQUEST_ERROR.CLOSED_STATE_CONFLICT, '工单已结单', {
        requestId: command.requestId,
      });
    }
    if (target.maintenanceVersionNo !== maintenanceVersionNo) {
      throw new DomainError(
        REPAIR_REQUEST_ERROR.PROCESS_VERSION_CONFLICT,
        '维修记录已更新，请刷新后重新确认结单',
        {
          requestId: command.requestId,
          submittedMaintenanceVersionNo: maintenanceVersionNo,
          currentMaintenanceVersionNo: target.maintenanceVersionNo,
        },
      );
    }
  }
}

function normalizeMaintenanceVersionNo(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new DomainError(
      REPAIR_REQUEST_ERROR.INVALID_PARAMS,
      '缺少或非法的维修记录版本号，请刷新后重新确认结单',
    );
  }
  return value;
}

function normalizeHandlingResult(value: RepairRequestHandlingResult): RepairRequestHandlingResult {
  if (!Object.values(RepairRequestHandlingResult).includes(value)) {
    throw new DomainError(REPAIR_REQUEST_ERROR.INVALID_PARAMS, '处理结果不合法');
  }
  return value;
}
