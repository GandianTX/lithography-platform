import { createHash } from 'node:crypto';

export const MOCK_AI_DATASET = 'mock-ai-conversations-v1';

export type AiScenarioKey = 'MOCK-S2E-AI-XC-01' | 'MOCK-S2E-AI-YG-01';

export const MOCK_AI_SCENARIOS = [
  {
    key: 'MOCK-S2E-AI-XC-01',
    loginName: 'mock_xc_eng01',
    organizationCode: 'MOCK-XC',
    requestNo: null,
    turns: ['独立会话：记录合成检查现象', '独立会话：复核合成读数'],
  },
  {
    key: 'MOCK-S2E-AI-YG-01',
    loginName: 'mock_yg_eng02',
    organizationCode: 'MOCK-YG',
    requestNo: 'MOCK-RR-S2-YG-03',
    turns: ['工单会话：记录合成排查步骤', '工单会话：复核合成记录'],
  },
] as const;

type Scenario = (typeof MOCK_AI_SCENARIOS)[number];

export function buildMockAiQuestion(scenario: AiScenarioKey, turn: 1 | 2) {
  const plan = MOCK_AI_SCENARIOS.find((candidate) => candidate.key === scenario);
  if (!plan || (turn !== 1 && turn !== 2)) throw new Error('未知 Mock AI 问题');
  // Synthetic fixture ID in the public API's required v4 wire shape, not a security token.
  const bytes = createHash('sha256')
    .update(JSON.stringify([MOCK_AI_DATASET, scenario, turn]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const questionUuid = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return { questionUuid, question: '[合成 Mock] ' + plan.key + ' ' + plan.turns[turn - 1] };
}

export interface VerifiedMockAiFacts {
  readonly loginName: string;
  readonly role: string;
  readonly organizationCode: string;
  readonly request: {
    readonly id: number;
    readonly number: string;
    readonly serviceOrganizationCode: string;
  } | null;
}

export function verifyMockAiScenario(plan: Scenario, actual: VerifiedMockAiFacts): number | null {
  if (
    actual.loginName !== plan.loginName ||
    actual.role !== 'ENGINEER' ||
    actual.organizationCode !== plan.organizationCode
  ) {
    throw new Error('Mock AI 工程师身份或公司不符');
  }
  if (plan.requestNo === null && actual.request === null) return null;
  if (
    plan.requestNo === null ||
    actual.request === null ||
    actual.request.number !== plan.requestNo ||
    actual.request.serviceOrganizationCode !== plan.organizationCode ||
    !Number.isSafeInteger(actual.request.id) ||
    actual.request.id <= 0
  ) {
    throw new Error('Mock AI 关联工单事实不符');
  }
  return actual.request.id;
}

export type MockAiReservation =
  { readonly kind: 'CREATING' } | { readonly kind: 'BOUND'; readonly conversationId: number };

interface MockAiCreateDeps {
  readonly read: () => Promise<MockAiReservation | null>;
  readonly replace: (before: MockAiReservation | null, after: MockAiReservation) => Promise<void>;
  readonly verify: () => Promise<VerifiedMockAiFacts>;
  readonly create: (requestId: number | null) => Promise<{ readonly id: number }>;
  // Read authenticated detail and verify owner scope + linked request, not just matching numeric ID.
  readonly verifyConversation: (id: number, requestId: number | null) => Promise<boolean>;
}

/** createAiConversation does not accept a deduplication key. Never replay an ambiguous creation. */
export async function ensureMockAiConversation(plan: Scenario, deps: MockAiCreateDeps) {
  const requestId = verifyMockAiScenario(plan, await deps.verify());
  const marker = await deps.read();
  if (marker?.kind === 'CREATING') throw new Error('会话创建结果待核对，不自动重复创建');
  if (marker?.kind === 'BOUND') {
    if (
      !Number.isSafeInteger(marker.conversationId) ||
      marker.conversationId <= 0 ||
      !(await deps.verifyConversation(marker.conversationId, requestId))
    ) {
      throw new Error('Mock AI 已存在会话与已验证归属不符');
    }
    return marker.conversationId;
  }
  const pending = { kind: 'CREATING' } as const;
  await deps.replace(null, pending);
  const { id } = await deps.create(requestId);
  if (!Number.isSafeInteger(id) || id <= 0 || !(await deps.verifyConversation(id, requestId))) {
    throw new Error('Mock AI 会话创建回执或归属不符');
  }
  await deps.replace(pending, { kind: 'BOUND', conversationId: id });
  return id;
}
