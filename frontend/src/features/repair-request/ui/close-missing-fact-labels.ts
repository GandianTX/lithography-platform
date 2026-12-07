// src/features/repair-request/ui/close-missing-fact-labels.ts

import type { MessageKey } from '@/shared/i18n';

import type { CloseMissingMaintenanceFactKey } from '../infrastructure/engineer-repair-request.types';

/**
 * 结单缺项键 → 本地化文案键。
 *
 * 优先复用既有字段词条（客户厂家/维修日期/设备型号/维修结果）；只有后端没有对应
 * 词条的「至少一条」类描述单独补键。故障键按 2026-12 口径描述为「初始故障信息」：
 * 结单与工单总结都要求 INITIAL 初始故障，步骤新故障/复位新故障不能替代。
 * 键集合与后端 core 白名单同源，前端不解析后端中文文案。
 */
export const CLOSE_MISSING_FACT_LABEL_KEY: Record<CloseMissingMaintenanceFactKey, MessageKey> = {
  customerFactoryName: 'maintenanceReport.field.customerFactory',
  maintenanceDate: 'maintenanceReport.field.maintenanceDate',
  equipmentModel: 'maintenanceReport.field.equipmentModel',
  handlingResult: 'maintenanceReport.field.handlingResult',
  steps: 'p07.close.missingSteps',
  faults: 'p07.close.missingFaults',
};
