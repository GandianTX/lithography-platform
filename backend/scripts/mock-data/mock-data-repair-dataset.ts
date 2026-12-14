import { RepairRequestHandlingResult } from '@app-types/models/repair-request.types';
import { collectMissingMaintenanceFacts } from '@core/repair-request/policy/repair-maintenance-facts-completeness.policy';
import { normalizeMaintenanceRecord } from '@core/repair-request/policy/repair-request-maintenance.policy';

import {
  deriveMockDataUuid,
  deriveMockStorageReference,
  computeMockOriginalFileBytes,
} from './mock-data-dataset';

export const MOCK_REPAIR_VERSION = 'mock-repair-workbench-v1';

type Company = 'XC' | 'YG';
type Stage = 'WAITING' | 'DRAFT' | 'READY' | 'CLOSED';
type FileKind = 'REPAIR_REQUEST' | 'REPAIR_PROCESS';

function makeAsset(key: string, kind: FileKind, login: string, company: Company) {
  const label = kind === 'REPAIR_REQUEST' ? '报修原件' : '结构化维修记录原件';
  const assetKey = key + ':' + kind;
  const text = [
    'S2-C 合成' + label + '（非真实设备记录）',
    '样例工单：' + key,
    '事实归属：MOCK-' + company + ' / ' + login,
    kind === 'REPAIR_REQUEST'
      ? '报修：对准偏移告警，待检查。'
      : '维修记录：记录复测结果及排查备忘。',
    '',
  ].join('\n');
  return {
    kind,
    login,
    company,
    fileId: deriveMockDataUuid('s2-repair-asset', assetKey),
    contextId: deriveMockDataUuid('s2-repair-upload', assetKey),
    reference: deriveMockStorageReference(assetKey),
    filename: assetKey.replace(':', '-').toLowerCase() + '.txt',
    mime: 'text/plain',
    text,
    ...computeMockOriginalFileBytes(text),
  } as const;
}

function ticket(
  suffix: string,
  customerCompany: Company,
  customerNo: '01' | '02',
  serviceCompany: Company,
  engineerNo: '01' | '02' | null,
  stage: Stage,
  files: readonly FileKind[] = [],
) {
  const key = 'MOCK-RR-S2-' + suffix;
  const customer = 'mock_' + customerCompany.toLowerCase() + '_cust' + customerNo;
  const engineer =
    engineerNo === null ? null : 'mock_' + serviceCompany.toLowerCase() + '_eng' + engineerNo;
  const complete = stage === 'CLOSED' || stage === 'READY';
  const maintenance =
    stage === 'WAITING'
      ? null
      : normalizeMaintenanceRecord({
          maintenanceDate: '2026-06-02',
          steps: complete
            ? [{ stepNo: 1, actionText: '对照样例检查并复测定位', resultCode: 'RESOLVED' }]
            : [],
          panels: complete
            ? [{ panelType: 'INITIAL', description: '对准偏移告警，复测可复现' }]
            : [],
        });
  const assets = files.map((kind) => {
    if (kind === 'REPAIR_REQUEST') return makeAsset(key, kind, customer, customerCompany);
    if (!engineer || !maintenance) throw new Error('结构化维修原件必须由已接单工程师保存');
    return makeAsset(key, kind, engineer, serviceCompany);
  });
  const model = suffix.startsWith('YG') ? 'MOCK-LX-320' : 'MOCK-LX-210';
  return {
    key,
    stage,
    customerCompany,
    serviceCompany,
    customer,
    engineer,
    model,
    assets,
    maintenance,
    fault: '对准出现偏移告警（独立 Mock 合成样例）',
    repairUuid: deriveMockDataUuid('s2-repair-request', key),
    intakeUuid: deriveMockDataUuid('s2-repair-intake', key),
  };
}

export const MOCK_REPAIR_SCENARIOS = [
  ticket('XC-01', 'XC', '01', 'XC', null, 'WAITING', ['REPAIR_REQUEST']),
  ticket('XC-02', 'XC', '02', 'XC', '01', 'DRAFT'),
  ticket('XC-03', 'XC', '01', 'XC', '02', 'CLOSED'),
  ticket('YG-01', 'YG', '01', 'YG', null, 'WAITING'),
  ticket('YG-02', 'YG', '02', 'YG', '01', 'READY'),
  ticket('YG-03', 'YG', '01', 'YG', '02', 'CLOSED'),
  ticket('XC-YG-01', 'XC', '02', 'YG', '02', 'DRAFT', ['REPAIR_REQUEST', 'REPAIR_PROCESS']),
] as const;

export type MockRepairScenario = (typeof MOCK_REPAIR_SCENARIOS)[number];
export type MockRepairAsset = MockRepairScenario['assets'][number];

export function mockRepairMissingForClose(spec: MockRepairScenario, equipmentModelId: number) {
  return collectMissingMaintenanceFacts({
    customerFactoryName: spec.customerCompany,
    maintenanceDate: spec.maintenance?.maintenanceDate ?? null,
    equipmentModelId,
    equipmentModelText: null,
    handlingResult: RepairRequestHandlingResult.FIXED,
    steps: spec.maintenance?.steps ?? [],
    faults: spec.maintenance?.panels.map((panel) => ({ branchKind: panel.panelType })) ?? [],
    requireInitialFault: true,
  });
}

export function mockRepairManifest() {
  return MOCK_REPAIR_SCENARIOS.flatMap((spec) =>
    spec.assets.map(({ text: _text, ...metadata }) => ({
      requestNo: spec.key,
      ...metadata,
    })),
  );
}
