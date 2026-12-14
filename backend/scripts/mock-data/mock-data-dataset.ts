// scripts/mock-data/mock-data-dataset.ts
//
// 独立 Mock Data 最小数据包（S1-A）：星辰精密 MOCK-XC 的声明式数据集。
// 纯函数模块：只定义稳定键、确定性派生与合成原件内容，不做任何 IO。
// 不复用 seed:mock 的组织/账号体系，不修改任何现有 Seed 或模板。

import { createHash } from 'node:crypto';

/** 数据集版本：跨环境对账用，变更数据集内容时必须递增。 */
export const MOCK_DATA_DATASET_VERSION = 'mock-xc-min-v1';

/**
 * 固定 created_at：账号密码哈希的时间盐与全部样例行的事件时间。
 * 哈希盐必须与 INSERT 的 created_at 同源（见 AccountService.verifyPassword）。
 */
export const MOCK_DATA_CREATED_AT = new Date('2026-06-01T00:00:00.000Z');

/**
 * Mock 数据专用 UUID v5 命名空间（固定常量）。
 * 与 seed:mock 的账号命名空间不同：两套数据集的派生值互不相干。
 */
export const MOCK_DATA_NAMESPACE_UUID = '5d2c93a4-8f17-4c60-b411-92e03d7a58c6';

/** 确定性派生 UUID v5（与 seed-mock 的 deriveSeedAccountUuid 同形，独立命名空间）。 */
export function deriveMockDataUuid(kind: string, stableName: string): string {
  const hex = MOCK_DATA_NAMESPACE_UUID.replace(/-/g, '');
  const namespace = Buffer.from(hex, 'hex');
  const name = Buffer.from(`${kind}:${stableName}`, 'utf8');
  const digest = createHash('sha1')
    .update(Buffer.concat([namespace, name]))
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const out = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

/** 确定性派生存储引用：与 stored_file.storage_reference 的 32hex 白名单形态一致。 */
export function deriveMockStorageReference(stableKey: string): string {
  const digest = createHash('sha256')
    .update(`lithography-mock-data-reference:v1\n${stableKey}`, 'utf8')
    .digest('hex');
  return `${digest.slice(0, 32)}.txt`;
}

export type MockDataRole = 'CUSTOMER' | 'ENGINEER';

export interface MockDataOrganizationSpec {
  readonly code: string;
  readonly name: string;
  readonly shortName: string;
  readonly kind: 'PEER';
  readonly status: 'ACTIVE';
  readonly isServiceProvider: true;
  readonly isManagedCompany: false;
  readonly remark: string;
}

export interface MockDataAccountSpec {
  readonly loginName: string;
  readonly loginEmail: string;
  readonly role: MockDataRole;
  readonly realName: string;
  readonly nickname: string;
  readonly accountUuid: string;
}

export interface MockDataEquipmentModelSpec {
  readonly code: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly enabled: true;
}

export interface MockDataRepairRequestSpec {
  readonly requestNo: string;
  readonly repairRecordUuid: string;
  readonly intakeRecordUuid: string;
  readonly errorCode: string;
  readonly faultDescription: string;
  readonly contentMd: string;
}

export interface MockDataOriginalFileSpec {
  readonly fileId: string;
  readonly uploadContextId: string;
  readonly storageReference: string;
  readonly originalFilename: string;
  readonly mimeType: 'text/plain';
  readonly content: string;
}

export interface MockDataDataset {
  readonly datasetVersion: typeof MOCK_DATA_DATASET_VERSION;
  readonly organization: MockDataOrganizationSpec;
  readonly accounts: readonly MockDataAccountSpec[];
  readonly equipmentModel: MockDataEquipmentModelSpec;
  readonly repairRequest: MockDataRepairRequestSpec;
  readonly originalFile: MockDataOriginalFileSpec;
}

/** 合成报修原件正文：小型、纯文本、不含敏感信息；内容确定性，SHA-256 稳定。 */
function buildOriginalFileContent(requestNo: string, modelCode: string): string {
  return [
    '星辰精密 Mock 报修原件（合成样例，非真实设备数据）',
    `工单编号: ${requestNo}`,
    `型号编码: ${modelCode}`,
    '故障现象: 曝光对准偏移告警（演示样例）',
    '本文件由独立 Mock Data 装载器生成，仅用于隔离环境验收演示。',
    '不含客户敏感信息、凭据或真实设备数据。',
    '',
  ].join('\n');
}

const MOCK_XC_ORGANIZATION: MockDataOrganizationSpec = {
  code: 'MOCK-XC',
  name: '星辰精密',
  shortName: '星辰精密',
  kind: 'PEER',
  status: 'ACTIVE',
  isServiceProvider: true,
  isManagedCompany: false,
  remark: '独立 Mock Data 最小数据包（S1-A）；由 mock-data 装载器按稳定键创建。',
};

const MOCK_XC_ACCOUNTS: readonly MockDataAccountSpec[] = [
  {
    loginName: 'mock_xc_cust01',
    loginEmail: 'mock_xc_cust01@mock-xc.example',
    role: 'CUSTOMER',
    realName: '许晴',
    nickname: '许晴',
    accountUuid: deriveMockDataUuid('account', 'mock_xc_cust01'),
  },
  {
    loginName: 'mock_xc_eng01',
    loginEmail: 'mock_xc_eng01@mock-xc.example',
    role: 'ENGINEER',
    realName: '林峻',
    nickname: '林峻',
    accountUuid: deriveMockDataUuid('account', 'mock_xc_eng01'),
  },
];

const MOCK_XC_EQUIPMENT_MODEL: MockDataEquipmentModelSpec = {
  code: 'MOCK-LX-210',
  name: '星轨 LX-210 步进式光刻机',
  sortOrder: 210,
  enabled: true,
};

const MOCK_XC_REPAIR_REQUEST: MockDataRepairRequestSpec = {
  requestNo: 'MOCK-RR-XC-0001',
  repairRecordUuid: deriveMockDataUuid('repair-request', 'MOCK-RR-XC-0001'),
  intakeRecordUuid: deriveMockDataUuid('repair-intake', 'MOCK-RR-XC-0001'),
  errorCode: 'MOCK-ERR-ALIGN-01',
  faultDescription: '曝光对准出现偏移告警，重复定位后仍复现（Mock 合成演示样例）。',
  contentMd: [
    '# 报修内容（Mock 合成样例）',
    '',
    '- 设备型号：MOCK-LX-210（星轨 LX-210 步进式光刻机）',
    '- 错误代码：MOCK-ERR-ALIGN-01',
    '- 故障描述：曝光对准出现偏移告警，重复定位后仍复现。',
    '- 本工单为独立 Mock Data 最小数据包的演示工单，状态待接单。',
    '',
  ].join('\n'),
};

const MOCK_XC_ORIGINAL_FILE: MockDataOriginalFileSpec = {
  fileId: deriveMockDataUuid('stored-file', 'MOCK-RR-XC-0001-original'),
  uploadContextId: deriveMockDataUuid('upload-context', 'MOCK-RR-XC-0001'),
  storageReference: deriveMockStorageReference('MOCK-RR-XC-0001-original'),
  originalFilename: 'mock-rr-xc-0001-report-original.txt',
  mimeType: 'text/plain',
  content: buildOriginalFileContent('MOCK-RR-XC-0001', 'MOCK-LX-210'),
};

/** S1-A 最小数据包：仅星辰精密（MOCK-XC）的客户+工程师+型号+1 张待接单工单+1 份原件。 */
export const MOCK_XC_DATASET: MockDataDataset = {
  datasetVersion: MOCK_DATA_DATASET_VERSION,
  organization: MOCK_XC_ORGANIZATION,
  accounts: MOCK_XC_ACCOUNTS,
  equipmentModel: MOCK_XC_EQUIPMENT_MODEL,
  repairRequest: MOCK_XC_REPAIR_REQUEST,
  originalFile: MOCK_XC_ORIGINAL_FILE,
};

/** 合成原件的字节事实（确定性）：byte_size 与 checksum_sha256。 */
export interface MockOriginalFileBytes {
  readonly byteSize: number;
  readonly sha256: string;
}

export function computeMockOriginalFileBytes(content: string): MockOriginalFileBytes {
  const buffer = Buffer.from(content, 'utf8');
  return {
    byteSize: buffer.byteLength,
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}

export function computeMockOriginalFileBytesForDataset(
  dataset: MockDataDataset,
): MockOriginalFileBytes {
  return computeMockOriginalFileBytes(dataset.originalFile.content);
}

/** 客户账号固定为数据集第一个 CUSTOMER（报修提交人）。 */
export function getMockCustomerAccount(dataset: MockDataDataset): MockDataAccountSpec {
  const customer = dataset.accounts.find((account) => account.role === 'CUSTOMER');
  if (!customer) {
    throw new Error('Mock 数据集缺少客户账号');
  }
  return customer;
}

/** 工程师账号固定为数据集第一个 ENGINEER。 */
export function getMockEngineerAccount(dataset: MockDataDataset): MockDataAccountSpec | null {
  return dataset.accounts.find((account) => account.role === 'ENGINEER') ?? null;
}
