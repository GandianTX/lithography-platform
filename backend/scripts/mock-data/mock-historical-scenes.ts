import { createHash } from 'node:crypto';

export const HISTORICAL_VERSION = 'mock-historical-records-v1';
export const historicalActors = [
  {
    login: 'mock_xc_eng01',
    company: 'MOCK-XC',
    prefix: 'HIS-XC-E1',
    model: 'MOCK-LX-210',
    topics: ['定位偏移', '平台回零', '标尺读数'],
  },
  {
    login: 'mock_xc_eng02',
    company: 'MOCK-XC',
    prefix: 'HIS-XC-E2',
    model: 'MOCK-LX-320',
    topics: ['冷却流量', '腔体温漂', '换热复测'],
  },
  {
    login: 'mock_yg_eng01',
    company: 'MOCK-YG',
    prefix: 'HIS-YG-E1',
    model: 'MOCK-LX-210',
    topics: ['光源衰减', '曝光均匀性', '照度复测'],
  },
  {
    login: 'mock_yg_eng02',
    company: 'MOCK-YG',
    prefix: 'HIS-YG-E2',
    model: 'MOCK-LX-320',
    topics: ['真空波动', '载台振动', '密封复测'],
  },
] as const;

export type HistoricalActor = (typeof historicalActors)[number];
export type HistoricalOriginal = Readonly<{
  filename: string;
  mime: 'text/plain';
  text: string;
  byteSize: number;
  sha256: string;
}>;
export const historicalSha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

function original(key: string, topic: string): HistoricalOriginal {
  const text =
    key +
    ' | 合成维修原件，不含真实设备或客户数据\n主题：' +
    topic +
    '\n虚构测点 A：修复前 12，复测 4。仅供流程演示。\n';
  return {
    filename: key.toLowerCase() + '.txt',
    mime: 'text/plain',
    text,
    byteSize: Buffer.byteLength(text),
    sha256: historicalSha256(text),
  };
}

const variants = ['D1', 'D2', 'F1'] as const;
export const historicalScenes = historicalActors.flatMap((actor) =>
  variants.map((variant, index) => {
    const key = actor.prefix + '-' + variant;
    const topic = actor.topics[index];
    return {
      key,
      actor,
      variant,
      topic,
      title: key + ' 合成案例：' + topic,
      original: variant === 'D1' ? null : original(key, topic),
    };
  }),
);
export type HistoricalScene = (typeof historicalScenes)[number];

export function historicalDraft(scene: HistoricalScene, equipmentModelId: number) {
  const common = {
    title: scene.title,
    customerFactoryName: '虚构测试厂 ' + scene.actor.company,
    maintenanceDate: '2026-06-05',
    equipmentModelId,
    faults: [{ branchKind: 'INITIAL', description: '合成告警：' + scene.topic }],
  };
  if (scene.variant === 'D1') return common;
  const saved = {
    ...common,
    steps: [
      {
        stepCode: 'mock-check-01',
        actionText: '核对合成基准并复测' + scene.topic,
        resultCode: 'RESOLVED',
      },
    ],
  };
  return scene.variant === 'D2' ? saved : { ...saved, handlingResult: 'FIXED' };
}

export function checkHistoricalBytes(spec: HistoricalOriginal, bytes: Uint8Array) {
  if (bytes.length !== spec.byteSize || historicalSha256(bytes) !== spec.sha256) {
    throw new Error('合成原件字节或 SHA-256 不符');
  }
}
