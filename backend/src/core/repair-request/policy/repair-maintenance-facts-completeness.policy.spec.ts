// src/core/repair-request/policy/repair-maintenance-facts-completeness.policy.spec.ts

/// <reference types="jest" />
import {
  MAINTENANCE_FACT_FIELD,
  collectMissingMaintenanceFacts,
  hasInitialMaintenanceFault,
  resolveMaintenanceFaultBranchKind,
  type MaintenanceFactsCompletenessInput,
} from './repair-maintenance-facts-completeness.policy';

const complete = (
  overrides: Partial<MaintenanceFactsCompletenessInput> = {},
): MaintenanceFactsCompletenessInput => ({
  customerFactoryName: '客户公司A',
  maintenanceDate: '2026-11-20',
  equipmentModelId: 300001,
  equipmentModelText: null,
  handlingResult: 'FIXED',
  steps: [{ stepNo: 1 }],
  faults: [{ branchKind: 'INITIAL' }],
  ...overrides,
});

describe('collectMissingMaintenanceFacts（结单与正式总结共用的必填口径）', () => {
  it('维修事实完整时无缺项', () => {
    expect(collectMissingMaintenanceFacts(complete())).toEqual([]);
  });

  it('手填机型文字同样算具备设备型号（独立历史报告口径不变）', () => {
    expect(
      collectMissingMaintenanceFacts(
        complete({ equipmentModelId: null, equipmentModelText: 'NSR' }),
      ),
    ).toEqual([]);
  });

  it('按固定顺序一次列出全部缺项（日期与步骤同时缺失）', () => {
    expect(
      collectMissingMaintenanceFacts(complete({ maintenanceDate: null, steps: [], faults: [] })),
    ).toEqual([
      MAINTENANCE_FACT_FIELD.MAINTENANCE_DATE,
      MAINTENANCE_FACT_FIELD.STEPS,
      MAINTENANCE_FACT_FIELD.FAULTS,
    ]);
  });

  it('空白文本不算填写（客户厂家/维修日期去空白后为空）', () => {
    expect(
      collectMissingMaintenanceFacts(
        complete({ customerFactoryName: '   ', maintenanceDate: '  ' }),
      ),
    ).toEqual([
      MAINTENANCE_FACT_FIELD.CUSTOMER_FACTORY_NAME,
      MAINTENANCE_FACT_FIELD.MAINTENANCE_DATE,
    ]);
  });

  it('维修结果缺失与机型缺失分别可判定', () => {
    expect(
      collectMissingMaintenanceFacts(
        complete({ handlingResult: null, equipmentModelId: null, equipmentModelText: null }),
      ),
    ).toEqual([MAINTENANCE_FACT_FIELD.EQUIPMENT_MODEL, MAINTENANCE_FACT_FIELD.HANDLING_RESULT]);
  });
});

describe('初始故障口径（结单与工单总结开启 requireInitialFault）', () => {
  it('只有步骤新故障：不允许替代初始故障，判定为 faults 缺项', () => {
    expect(
      collectMissingMaintenanceFacts(
        complete({ faults: [{ branchKind: 'STEP_NEW_FAULT' }], requireInitialFault: true }),
      ),
    ).toEqual([MAINTENANCE_FACT_FIELD.FAULTS]);
  });

  it('只有复位新故障：同样不能替代初始故障', () => {
    expect(
      collectMissingMaintenanceFacts(
        complete({ faults: [{ branchKind: 'RESET_NEW_FAULT' }], requireInitialFault: true }),
      ),
    ).toEqual([MAINTENANCE_FACT_FIELD.FAULTS]);
  });

  it('存在 INITIAL 初始故障时，后续步骤/复位新故障并存也通过', () => {
    expect(
      collectMissingMaintenanceFacts(
        complete({
          faults: [
            { branchKind: 'INITIAL' },
            { branchKind: 'STEP_NEW_FAULT' },
            { branchKind: 'RESET_NEW_FAULT' },
          ],
          requireInitialFault: true,
        }),
      ),
    ).toEqual([]);
  });

  it('未知分支或空分支失败关闭，不被当成初始故障', () => {
    expect(resolveMaintenanceFaultBranchKind('UNKNOWN')).toBeNull();
    expect(resolveMaintenanceFaultBranchKind(null)).toBeNull();
    expect(hasInitialMaintenanceFault([{ branchKind: 'UNKNOWN' }])).toBe(false);
    expect(
      collectMissingMaintenanceFacts(
        complete({ faults: [{ branchKind: null }], requireInitialFault: true }),
      ),
    ).toEqual([MAINTENANCE_FACT_FIELD.FAULTS]);
  });

  it('未开启 requireInitialFault 时保持原规则：任意有效故障分支即可（独立历史报告）', () => {
    expect(
      collectMissingMaintenanceFacts(complete({ faults: [{ branchKind: 'STEP_NEW_FAULT' }] })),
    ).toEqual([]);
  });
});
