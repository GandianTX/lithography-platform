// src/core/repair-request/policy/repair-maintenance-facts-completeness.policy.ts
//
// 工单维修事实必填口径（结单与工单维修总结共用同一份纯规则）。
//
// 以正式提交工单维修总结的现行完整性规则为唯一基准：
// 客户厂家、维修日期、设备型号、维修结果、初始故障信息、至少一条排查步骤。
// 结单在写结单事实之前用同一口径检查「已保存且版本一致的维修事实 + 本次拟提交的
// 处理结果」，避免把维修记录漏填留到结单后不可编辑的总结页才发现。
//
// 纯函数：只判断缺项并按固定顺序返回字段键；错误码、文案与场景差异由调用方决定。
// 客户厂家与设备型号在工单总结链路中由工单事实提供，本规则只判断"是否具备"，
// 不要求工程师重复手填；维修日期只认已保存的维修事实，不以结单时间代填。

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
 * 维修事实完整性判定输入。
 *
 * 步骤与故障只判断"是否存在有效条目"：结单侧传工单已保存的步骤/故障面板，
 * 正式提交侧传归一化后的草稿步骤/故障分支，两侧口径一致。
 */
export type MaintenanceFactsCompletenessInput = {
  readonly customerFactoryName: string | null;
  readonly maintenanceDate: string | null;
  readonly equipmentModelId: number | null;
  readonly equipmentModelText: string | null;
  readonly handlingResult: string | null;
  readonly steps: readonly unknown[];
  readonly faults: readonly unknown[];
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
  if (input.faults.length === 0) {
    missing.push(MAINTENANCE_FACT_FIELD.FAULTS);
  }
  return missing;
}
