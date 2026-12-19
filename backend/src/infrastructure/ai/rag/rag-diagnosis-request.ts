// src/infrastructure/ai/rag/rag-diagnosis-request.ts
// RAG 诊断请求的白名单构造与本地校验（S2.2 / RAG-A01）。
//
// 只做纯函数处理：不读配置、不发请求、不写日志。
// 线上信封固定补齐 schemaVersion 与 sceneId，fault 按八字段键序给齐并补 null。

import {
  RAG_DIAGNOSIS_ERROR_CODES,
  RAG_DIAGNOSIS_FAULT_FIELD_MAX_UNITS,
  RAG_DIAGNOSIS_FAULT_KEYS,
  RAG_DIAGNOSIS_HISTORY_ITEM_MAX_UNITS,
  RAG_DIAGNOSIS_HISTORY_LIMIT,
  RAG_DIAGNOSIS_QUESTION_MAX_UNITS,
  RAG_DIAGNOSIS_REQUEST_MAX_BYTES,
  RAG_DIAGNOSIS_SCENE_ID,
  RAG_DIAGNOSIS_SCHEMA_VERSION,
  RAG_DIAGNOSIS_STAGE_MAX,
  RAG_DIAGNOSIS_STAGE_MIN,
  type RagDiagnosisContextMode,
  type RagDiagnosisErrorCode,
  type RagDiagnosisHistoryItem,
  type RagDiagnosisInput,
} from '@usecases/common/ports/rag-diagnosis-client.contract';

/** fault 八字段固定键序 */
export type RagDiagnosisFaultKey = (typeof RAG_DIAGNOSIS_FAULT_KEYS)[number];

export type RagDiagnosisWireFault = Readonly<Record<RagDiagnosisFaultKey, string | null>>;

import {
  isAnimationContext,
  isAutonomousAnimationContext,
  type ProtocolAnimationContext,
} from '@src/core/ai/ai-conversation-animation.policy';

export type RagDiagnosisRequestEnvelope = Readonly<{
  animationContext?: ProtocolAnimationContext;
  schemaVersion: 1 | 2;
  requestId: string;
  sceneId: typeof RAG_DIAGNOSIS_SCENE_ID;
  question: string;
  history: readonly RagDiagnosisHistoryItem[];
  context: Readonly<{
    mode: RagDiagnosisContextMode;
    equipmentModelCode: string | null;
    stage: number | null;
    fault: RagDiagnosisWireFault | null;
  }>;
}>;

export type RagDiagnosisRequestBuildResult =
  | Readonly<{
      ok: true;
      envelope: RagDiagnosisRequestEnvelope;
      body: string;
      byteLength: number;
    }>
  | Readonly<{
      ok: false;
      code: RagDiagnosisErrorCode;
    }>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 未知字段必须在本层拒绝（V1.1 A01）：根输入、context、history 项、fault 均按白名单校验。
// 根输入由调用方提供 requestId／question／history／context，schemaVersion 与 sceneId 由客户端注入。
const ROOT_INPUT_KEYS: ReadonlySet<string> = new Set([
  'requestId',
  'question',
  'history',
  'context',
  'animationContext',
  'schemaVersion',
]);
const CONTEXT_KEYS: ReadonlySet<string> = new Set(['mode', 'equipmentModelCode', 'stage', 'fault']);
const HISTORY_ITEM_KEYS: ReadonlySet<string> = new Set(['role', 'text']);
const FAULT_KEYS: ReadonlySet<string> = new Set(RAG_DIAGNOSIS_FAULT_KEYS);

const INVALID_INPUT: RagDiagnosisRequestBuildResult = {
  ok: false,
  code: RAG_DIAGNOSIS_ERROR_CODES.INVALID_INPUT,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every((key) => allowed.has(key));

const normalizeOptionalText = (value: unknown): string | null | undefined => {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const normalizeHistory = (value: unknown): readonly RagDiagnosisHistoryItem[] | null => {
  if (!Array.isArray(value) || value.length > RAG_DIAGNOSIS_HISTORY_LIMIT) {
    return null;
  }
  const history: RagDiagnosisHistoryItem[] = [];
  for (const item of value) {
    if (!isRecord(item) || !hasOnlyKeys(item, HISTORY_ITEM_KEYS)) {
      return null;
    }
    const role: unknown = item.role;
    if (role !== 'USER' && role !== 'ASSISTANT') {
      return null;
    }
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (text.length < 1 || text.length > RAG_DIAGNOSIS_HISTORY_ITEM_MAX_UNITS) {
      return null;
    }
    history.push({ role, text });
  }
  return history;
};

const normalizeStage = (value: unknown): number | null | undefined => {
  if (value === null || value === undefined) {
    return null;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < RAG_DIAGNOSIS_STAGE_MIN ||
    value > RAG_DIAGNOSIS_STAGE_MAX
  ) {
    return undefined;
  }
  return value;
};

const normalizeFault = (value: unknown): RagDiagnosisWireFault | null | undefined => {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value) || !hasOnlyKeys(value, FAULT_KEYS)) {
    return undefined;
  }

  const fault: Record<string, string | null> = {};
  for (const key of RAG_DIAGNOSIS_FAULT_KEYS) {
    const normalized = normalizeOptionalText(value[key]);
    if (normalized === undefined) {
      return undefined;
    }
    if (normalized !== null && normalized.length > RAG_DIAGNOSIS_FAULT_FIELD_MAX_UNITS) {
      return undefined;
    }
    fault[key] = normalized;
  }
  return fault as RagDiagnosisWireFault;
};

const normalizeContext = (value: unknown): RagDiagnosisRequestEnvelope['context'] | null => {
  if (!isRecord(value) || !hasOnlyKeys(value, CONTEXT_KEYS)) {
    return null;
  }
  const mode: unknown = value.mode;
  if (mode !== 'INDEPENDENT' && mode !== 'WORK_ORDER') {
    return null;
  }
  const stage = normalizeStage(value.stage);
  if (stage === undefined) {
    return null;
  }
  const equipmentModelCode = normalizeOptionalText(value.equipmentModelCode);
  if (equipmentModelCode === undefined) {
    return null;
  }
  const fault = normalizeFault(value.fault);
  if (fault === undefined) {
    return null;
  }
  return { mode, equipmentModelCode, stage, fault };
};

/**
 * 构造线上请求信封并序列化。
 *
 * 校验失败返回 `INVALID_INPUT`，调用方据此保证零网络请求。
 */
export function buildRagDiagnosisRequest(input: RagDiagnosisInput): RagDiagnosisRequestBuildResult {
  if (!isRecord(input) || !hasOnlyKeys(input, ROOT_INPUT_KEYS)) {
    return INVALID_INPUT;
  }

  // 标准 UUID 原样发送：前后带空白不属于可归一化输入，发请求前直接拒绝。
  const rawRequestId: unknown = input.requestId;
  if (
    typeof rawRequestId !== 'string' ||
    rawRequestId !== rawRequestId.trim() ||
    !UUID_PATTERN.test(rawRequestId)
  ) {
    return INVALID_INPUT;
  }
  const requestId = rawRequestId;

  const question = typeof input.question === 'string' ? input.question.trim() : '';
  if (question.length < 1 || question.length > RAG_DIAGNOSIS_QUESTION_MAX_UNITS) {
    return INVALID_INPUT;
  }

  const history = normalizeHistory(input.history);
  if (history === null) {
    return INVALID_INPUT;
  }

  const context = normalizeContext(input.context);
  if (context === null) {
    return INVALID_INPUT;
  }

  const schemaVersion = input.schemaVersion ?? RAG_DIAGNOSIS_SCHEMA_VERSION;
  if (schemaVersion !== 1 && schemaVersion !== 2) return INVALID_INPUT;
  if (
    input.animationContext !== undefined &&
    !(schemaVersion === 2
      ? isAutonomousAnimationContext(input.animationContext)
      : isAnimationContext(input.animationContext))
  )
    return INVALID_INPUT;

  const envelope: RagDiagnosisRequestEnvelope = {
    schemaVersion,
    requestId,
    sceneId: RAG_DIAGNOSIS_SCENE_ID,
    question,
    history,
    context,
    ...(input.animationContext ? { animationContext: input.animationContext } : {}),
  };

  const body = JSON.stringify(envelope);
  const byteLength = Buffer.byteLength(body, 'utf8');
  if (byteLength > RAG_DIAGNOSIS_REQUEST_MAX_BYTES) {
    return INVALID_INPUT;
  }

  return { ok: true, envelope, body, byteLength };
}
