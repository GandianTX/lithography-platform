import { createHash } from 'node:crypto';

import {
  buildMockAiQuestion,
  ensureMockAiConversation,
  type MOCK_AI_SCENARIOS,
  type VerifiedMockAiFacts,
  verifyMockAiScenario,
} from './mock-ai-conversation-workflow';
import type { createMockAiJournal } from './mock-ai-conversation-journal';

type Scenario = (typeof MOCK_AI_SCENARIOS)[number];
type RecordData = Record<string, unknown>;
type Journal = ReturnType<typeof createMockAiJournal>;
type Turn = 1 | 2;

interface Target {
  readonly database: string;
  readonly serverUuid: string;
  readonly apiOrigin: string;
  readonly workerMode: 'isolated-mock';
  readonly actor: VerifiedMockAiFacts;
}

interface Deps {
  readonly allowCreate?: boolean;
  // Must independently compare live socket/DB, worker provider, and trusted actor facts.
  readonly verifyTarget: () => Promise<Target>;
  readonly actorToken: (plan: Scenario) => Promise<string>;
  readonly journalFor: (target: Target, key: Scenario['key']) => Journal;
  readonly readPdfText: (bytes: Buffer) => Promise<string>;
  readonly fetch?: typeof fetch;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TURN_FIELDS = 'conversationId questionUuid status contentVersion turnNo';

function obj(x: unknown): RecordData {
  if (x === null || typeof x !== 'object' || Array.isArray(x))
    throw new Error('Mock AI 响应形态不符');
  return Object.fromEntries(Object.entries(x));
}

function int(x: unknown): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x <= 0)
    throw new Error('Mock AI 正整数不符');
  return x;
}

function origin(t: Target): string {
  const u = new URL(t.apiOrigin);
  if (
    !/^lithography_s2e_[a-z0-9_]+_test$/.test(t.database) ||
    !UUID.test(t.serverUuid) ||
    t.workerMode !== 'isolated-mock' ||
    u.protocol !== 'http:' ||
    u.hostname !== '127.0.0.1' ||
    !u.port ||
    u.origin !== t.apiOrigin
  ) {
    throw new Error('Mock AI 必须使用已验证的隔离 API 和受控工作器');
  }
  return u.origin;
}

function sameTarget(a: Target, b: Target): boolean {
  return (
    origin(a) === origin(b) &&
    a.database === b.database &&
    a.serverUuid === b.serverUuid &&
    JSON.stringify(a.actor) === JSON.stringify(b.actor)
  );
}

type FormalCall = (query: string, input: RecordData, field: string) => Promise<unknown>;

function buildTransport(api: string, target: Target, token: string, deps: Deps): FormalCall {
  const net = deps.fetch ?? fetch;
  return async function call(query: string, input: RecordData, field: string): Promise<unknown> {
    const current = await deps.verifyTarget();
    if (!sameTarget(target, current)) throw new Error('Mock AI 隔离目标或角色发生变化');
    const response = await net(api + '/graphql', {
      method: 'POST',
      redirect: 'error',
      headers: new Headers([
        ['authorization', 'Bearer ' + token],
        ['content-type', 'application/json'],
      ]),
      body: JSON.stringify({ query, variables: { input } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Mock AI 请求失败；不自动重发');
    const reply = obj(await response.json());
    if (Array.isArray(reply.errors) && reply.errors.length)
      throw new Error('Mock AI 正式接口拒绝；不自动重发');
    return obj(reply.data)[field];
  };
}
function buildPdfExport(
  call: FormalCall,
  plan: Scenario,
  conversationId: number,
  readPdfText: Deps['readPdfText'],
) {
  return async function exportPdf(
    contentVersion: number,
    lastMessageSeq: number,
    included: Turn[],
  ) {
    int(contentVersion);
    int(lastMessageSeq);
    if (included.length === 0 || new Set(included).size !== included.length)
      throw new Error('必须显式核对固定版包含的合成轮次');
    const r = obj(
      await call(
        'mutation E($input:ExportAiConversationInput!){exportAiConversation(input:$input){format mimeType contentVersion lastMessageSeq byteSize contentBase64}}',
        { conversationId, contentVersion, format: 'PDF' },
        'exportAiConversation',
      ),
    );
    const encoded = r.contentBase64;
    if (
      r.format !== 'PDF' ||
      r.mimeType !== 'application/pdf' ||
      r.contentVersion !== contentVersion ||
      r.lastMessageSeq !== lastMessageSeq ||
      typeof encoded !== 'string' ||
      encoded.length > 20_000_000
    ) {
      throw new Error('固定版 PDF 响应与预期范围不符');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (
      bytes.length <= 0 ||
      bytes.length !== r.byteSize ||
      bytes.toString('base64') !== encoded ||
      bytes.subarray(0, 5).toString() !== '%PDF-'
    ) {
      throw new Error('固定版 PDF 字节不合法');
    }
    const normalized = (await readPdfText(bytes)).normalize('NFKC').replace(/\s+/g, '');
    for (const turn of [1, 2] as const) {
      // The scenario and UUID are checked by GraphQL. Check the unique question body in the
      // localized print view (fallback CJK fonts need not preserve the ASCII fixture label).
      const marker = plan.turns[turn - 1].normalize('NFKC').replace(/\s+/g, '');
      if (normalized.includes(marker) !== included.includes(turn))
        throw new Error('固定版 PDF 混入或丢失问题正文');
    }
    return {
      contentVersion,
      lastMessageSeq,
      byteSize: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  };
}
export async function openMockAiApi(plan: Scenario, deps: Deps) {
  const target = await deps.verifyTarget();
  const api = origin(target);
  // Validate actor and linked request before credentials are read or journal files created.
  verifyMockAiScenario(plan, target.actor);
  const journal = deps.journalFor(target, plan.key);
  if (!(deps.allowCreate ?? false) && (await journal.read())?.kind !== 'BOUND')
    throw new Error('请先用显式创建操作完成会话登记');
  const token = await deps.actorToken(plan);
  if (!token) throw new Error('Mock AI 缺少获准工程师会话');
  const call = buildTransport(api, target, token, deps);

  async function detail(id: number): Promise<RecordData> {
    return obj(
      await call(
        'query D($input:AiConversationIdInput!){myAiConversation(input:$input){id requestId requestNo contentVersion messages{role questionUuid messageSeq text} turns{questionUuid analysisStatus turnNo}}}',
        { conversationId: id },
        'myAiConversation',
      ),
    );
  }

  const conversationId = await ensureMockAiConversation(plan, {
    ...journal,
    verify: () => Promise.resolve(target.actor),
    create: async (requestId) => {
      if (!(deps.allowCreate ?? false)) throw new Error('本次操作不允许创建会话');
      const r = obj(
        await call(
          'mutation C($input:CreateAiConversationInput!){createAiConversation(input:$input){id requestId requestNo}}',
          requestId === null ? {} : { requestId },
          'createAiConversation',
        ),
      );
      if (r.requestId !== requestId || (requestId !== null && r.requestNo !== plan.requestNo))
        throw new Error('Mock AI 会话回执引用不符');
      return { id: int(r.id) };
    },
    verifyConversation: async (id, requestId) => {
      const d = await detail(id);
      return (
        d.id === id &&
        d.requestId === requestId &&
        (requestId === null || d.requestNo === plan.requestNo)
      );
    },
  });

  return {
    conversationId,
    detail: () => detail(conversationId),
    ...buildTurnActions(call, plan, conversationId),
    exportPdf: buildPdfExport(call, plan, conversationId, deps.readPdfText),
  };
}

function buildTurnActions(call: FormalCall, plan: Scenario, conversationId: number) {
  function turnReceipt(raw: unknown, expected: string): RecordData {
    const r = obj(raw);
    if (
      r.conversationId !== conversationId ||
      r.questionUuid !== expected ||
      !['PENDING', 'RUNNING', 'FAILED', 'SUCCEEDED'].includes(String(r.status))
    ) {
      throw new Error('Mock AI 轮次回执不符');
    }
    int(r.contentVersion);
    int(r.turnNo);
    return r;
  }

  async function status(turn: Turn) {
    const { questionUuid, question } = buildMockAiQuestion(plan.key, turn);
    const r = turnReceipt(
      await call(
        'query Q($input:AiQuestionStatusInput!){aiQuestionStatus(input:$input){' +
          TURN_FIELDS +
          ' questionText failureReason answer{role text messageSeq contentVersion}}}',
        { conversationId, questionUuid },
        'aiQuestionStatus',
      ),
      questionUuid,
    );
    if (r.questionText !== question) throw new Error('Mock AI 回显正文漂移');
    const answer = r.answer === null ? null : obj(r.answer);
    if (r.status === 'SUCCEEDED') {
      if (
        !answer ||
        answer.role !== 'ASSISTANT' ||
        typeof answer.text !== 'string' ||
        !answer.text.trim()
      )
        throw new Error('Mock AI 成功状态缺少已保存回答');
    } else if (answer !== null) {
      throw new Error('Mock AI 未成功状态不应带有成功回答');
    }
    if (r.status === 'FAILED' && (typeof r.failureReason !== 'string' || !r.failureReason.trim()))
      throw new Error('Mock AI 失败状态缺少真实原因');
    return { status: String(r.status), version: int(r.contentVersion), turnNo: int(r.turnNo) };
  }

  async function submit(turn: Turn) {
    const input = buildMockAiQuestion(plan.key, turn);
    return turnReceipt(
      await call(
        'mutation Q($input:SubmitAiQuestionInput!){submitAiQuestion(input:$input){' +
          TURN_FIELDS +
          ' messageSeq replayed}}',
        { conversationId, ...input },
        'submitAiQuestion',
      ),
      input.questionUuid,
    );
  }

  async function retry(turn: Turn, expectedFailedVersion: number) {
    const before = await status(turn);
    if (before.status !== 'FAILED' || before.version !== expectedFailedVersion)
      throw new Error('仅能重试已验明的失败版本');
    const { questionUuid } = buildMockAiQuestion(plan.key, turn);
    const r = turnReceipt(
      await call(
        'mutation R($input:RetryAiQuestionInput!){retryAiQuestion(input:$input){' +
          TURN_FIELDS +
          ' messageSeq replayed}}',
        { conversationId, questionUuid },
        'retryAiQuestion',
      ),
      questionUuid,
    );
    if (r.turnNo !== before.turnNo || int(r.contentVersion) <= before.version)
      throw new Error('重试未保持原轮次且推进版本');
    return r;
  }

  return { status, submit, retry };
}
