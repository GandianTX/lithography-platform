// src/core/repair-request/policy/repair-maintenance-facts-completeness.policy.ts
//
// 工单维修事实必填口径（结单与工单维修总结共用同一份纯规则）。
//
// 以正式提交工单维修总结的现行完整性规则为唯一基准：
// 客户厂家、维修日期、设备型号、维修结果、初始故障信息、至少一条排查步骤。
// 结单在写结单事实之前用同一口径检查「已保存且版本一致的维修事实 + 本次拟提交的
// 处理结果」，避免把维修记录漏填留到结单后不可编辑的总结页才发现。
//
// 初始故障口径（2026-12）：工单结单与正式提交工单维修总结都必须有一条
// `INITIAL` 初始故障记录。步骤新故障（STEP_NEW_FAULT）、复位新故障
// （RESET_NEW_FAULT）与客户原始报修文本均不能代替工程师填写的初始故障。
// 结单侧故障类型来自故障面板的 `panelType`，总结侧来自草稿的 `branchKind`；
// 两者在进入本规则前由 `resolveMaintenanceFaultBranchKind` 统一为同一领域事实，
// 规则只判断该事实是否为 INITIAL。
//
// 纯函数：只判断缺项并按固定顺序返回字段键；错误码、文案与场景差异由调用方决定。
// 客户厂家与设备型号在工单总结链路中由工单事实提供，本规则只判断"是否具备"，
// 不要求工程师重复手填；维修日期只认已保存的维修事实，不以结单时间代填。

import { MaintenanceReportFaultBranchKind } from '@app-types/models/maintenance-report.types';
import { isBlankText } from '@core/common/text/text.helper';

/** 维修事实必填字段键（顺序即缺项提示顺序，与正式提交完整性规则一致） */
export const MAINTENANCE_FACT_FIELD = {
  CUSTOMER_FACTORY_NAME: 'customerFactoryName',
  MAINTENANCE_DATE: 'maintenanceDate',
  EQUIPMENT_MODEL: 'equipmentModel',
  HANDLING_RESULT: 'handlingResult',
  STEPS: 'steps',
  FAULTS: 'faults',
} as const;

export type MaintenanceFactField =
  (typeof MAINTENANCE_FACT_FIELD)[keyof typeof MAINTENANCE_FACT_FIELD];

/**
 * 故障条目统一后的领域事实：只保留判断初始故障所需的分支类型。
 *
 * 结单侧由 `RepairMaintenanceFaultPanelView.panelType` 归一、
 * 总结侧由 `MaintenanceReportFaultWriteData.branchKind` 归一，
 * 两侧使用同一字段语义后再进入规则，避免两个字符串来源各自漂移。
 */
export type MaintenanceFaultBranchFact = {
  readonly branchKind: string | null;
};

/**
 * 故障面板类型 / 报告故障分支 → 领域故障分支。
 *
 * 两侧来源都只允许固定三种取值；未知或空值返回 null，不参与初始故障认定
 * （失败关闭：数据异常不得被当成「已填初始故障」）。
 */
export function resolveMaintenanceFaultBranchKind(
  value: string | null | undefined,
): MaintenanceReportFaultBranchKind | null {
  switch (value) {
    case MaintenanceReportFaultBranchKind.INITIAL:
      return MaintenanceReportFaultBranchKind.INITIAL;
    case MaintenanceReportFaultBranchKind.RESET_NEW_FAULT:
      return MaintenanceReportFaultBranchKind.RESET_NEW_FAULT;
    case MaintenanceReportFaultBranchKind.STEP_NEW_FAULT:
      return MaintenanceReportFaultBranchKind.STEP_NEW_FAULT;
    default:
      return null;
  }
}

/** 是否已填写工程师的初始故障：只认 INITIAL 分支，后续新故障不算 */
export function hasInitialMaintenanceFault(faults: readonly MaintenanceFaultBranchFact[]): boolean {
  return faults.some(
    (fault) =>
      resolveMaintenanceFaultBranchKind(fault.branchKind) ===
      MaintenanceReportFaultBranchKind.INITIAL,
  );
}

/**
 * 维修事实完整性判定输入。
 *
 * 步骤只判断"是否存在有效条目"；故障按领域分支统一后判定：
 * - 默认口径（`requireInitialFault` 未开启）：至少一条故障事实即可，
 *   供独立历史维修记录等既有报告类型保持原规则；
 * - 工单结单与正式提交工单维修总结传 `requireInitialFault: true`：
 *   必须存在 INITIAL 初始故障，步骤新故障/复位新故障不能替代。
 */
export type MaintenanceFactsCompletenessInput = {
  readonly customerFactoryName: string | null;
  readonly maintenanceDate: string | null;
  readonly equipmentModelId: number | null;
  readonly equipmentModelText: string | null;
  readonly handlingResult: string | null;
  readonly steps: readonly unknown[];
  readonly faults: readonly MaintenanceFaultBranchFact[];
  /** 是否要求故障事实中存在 INITIAL 初始故障（工单结单/工单总结开启） */
  readonly requireInitialFault?: boolean;
};

/** 收集缺失的必填维修事实；完整时返回空数组 */
export function collectMissingMaintenanceFacts(
  input: MaintenanceFactsCompletenessInput,
): MaintenanceFactField[] {
  const missing: MaintenanceFactField[] = [];
  if (isBlankText(input.customerFactoryName)) {
    missing.push(MAINTENANCE_FACT_FIELD.CUSTOMER_FACTORY_NAME);
  }
  if (isBlankText(input.maintenanceDate)) {
    missing.push(MAINTENANCE_FACT_FIELD.MAINTENANCE_DATE);
  }
  if (input.equipmentModelId === null && isBlankText(input.equipmentModelText)) {
    missing.push(MAINTENANCE_FACT_FIELD.EQUIPMENT_MODEL);
  }
  if (input.handlingResult === null) {
    missing.push(MAINTENANCE_FACT_FIELD.HANDLING_RESULT);
  }
  if (input.steps.length === 0) {
    missing.push(MAINTENANCE_FACT_FIELD.STEPS);
  }
  const missingInitialFault =
    input.requireInitialFault === true && !hasInitialMaintenanceFault(input.faults);
  if (input.faults.length === 0 || missingInitialFault) {
    missing.push(MAINTENANCE_FACT_FIELD.FAULTS);
  }
  return missing;
}
