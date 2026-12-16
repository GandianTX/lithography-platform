import {
  AI_CONVERSATION_STAGE_MIN,
  AI_CONVERSATION_STAGE_MAX,
} from './ai-conversation-request.policy';

import { isAiVisualizationPartId, type AiVisualizationPartId } from './ai-visualization-parts';

export type AnimationPartId = AiVisualizationPartId;
export type AnimationCheckCode = 'HOME_RETURN' | 'TRAVEL' | 'POSITION_FEEDBACK';
export type AnimationOutcome = 'NORMAL' | 'FAULT' | 'UNKNOWN';
export type AnimationKind = 'PART_LOOKUP' | 'RULE_OUT' | 'FAULT_LOCATE';

export type AnimationObservation = Readonly<{
  id: string;
  partId: AnimationPartId;
  checkCode: AnimationCheckCode;
  outcome: AnimationOutcome;
  text: string;
}>;

export type AnimationContext = Readonly<{
  catalogVersion: 'LITHO_PARTS_V1';
  observations: readonly AnimationObservation[];
}>;

export function enabledEngineerAnimationContext(
  engineer: boolean,
  pilot: string | undefined,
): AnimationContext | undefined {
  return engineer && pilot === 'true'
    ? { catalogVersion: 'LITHO_PARTS_V1', observations: [] }
    : undefined;
}

export type AiConversationAnimation = Readonly<{
  version: 1;
  stage: number | null;
  kind: AnimationKind;
  partId: AnimationPartId;
  isFault: boolean | null;
  steps: readonly Readonly<{
    checkCode: AnimationCheckCode;
    outcome: AnimationOutcome;
    evidenceId: string;
    label: string;
  }>[];
}>;

const checkCodes = ['HOME_RETURN', 'TRAVEL', 'POSITION_FEEDBACK'] as const;
const checkSet = new Set<unknown>(checkCodes);
const outcomes = new Set<unknown>(['NORMAL', 'FAULT', 'UNKNOWN']);
const record = (input: unknown): Record<string, unknown> | null =>
  input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;

export function isAnimationContext(input: unknown): input is AnimationContext {
  const context = record(input);
  if (
    !context ||
    context.catalogVersion !== 'LITHO_PARTS_V1' ||
    Object.keys(context).length !== 2 ||
    !Array.isArray(context.observations) ||
    context.observations.length > 6
  )
    return false;
  const seen = new Set<string>();
  return context.observations.every((raw: unknown) => {
    const o = record(raw);
    if (
      !o ||
      Object.keys(o).length !== 5 ||
      typeof o.id !== 'string' ||
      !o.id.trim() ||
      o.id.length > 120 ||
      seen.has(o.id) ||
      !isAiVisualizationPartId(o.partId) ||
      !checkSet.has(o.checkCode) ||
      !outcomes.has(o.outcome) ||
      typeof o.text !== 'string' ||
      !o.text.trim() ||
      o.text.length > 120
    )
      return false;
    seen.add(o.id);
    return true;
  });
}

/** Received animation is not an observation. Positives require exact trusted matches from this request. */
export function parseAiAnimation(
  input: unknown,
  context?: AnimationContext,
  fromStore = false,
  staticStage?: number | null,
): AiConversationAnimation | null {
  const candidate = record(input);
  if (!candidate || candidate.version !== 1 || (!isAnimationContext(context) && !fromStore))
    return null;
  const { kind, partId, isFault, stage, steps: rawSteps } = candidate;
  if (
    stage !== null &&
    (typeof stage !== 'number' ||
      !Number.isInteger(stage) ||
      stage < AI_CONVERSATION_STAGE_MIN ||
      stage > AI_CONVERSATION_STAGE_MAX ||
      (typeof staticStage === 'number' && stage !== staticStage))
  )
    return null;
  if (
    !isAiVisualizationPartId(partId) ||
    (kind !== 'PART_LOOKUP' && kind !== 'RULE_OUT' && kind !== 'FAULT_LOCATE') ||
    !Array.isArray(rawSteps) ||
    rawSteps.length > checkCodes.length
  )
    return null;
  if (kind === 'PART_LOOKUP') {
    return isFault === null && rawSteps.length === 0
      ? { version: 1, kind, partId, isFault, stage, steps: [] }
      : null;
  }
  if (rawSteps.length === 0 || isFault !== (kind === 'FAULT_LOCATE')) return null;
  const seenChecks = new Set<string>();
  const seenEvidenceIds = new Set<string>();
  const steps: AiConversationAnimation['steps'][number][] = [];
  for (const rawStep of rawSteps) {
    const step = record(rawStep);
    if (
      !step ||
      !checkSet.has(step.checkCode) ||
      !outcomes.has(step.outcome) ||
      typeof step.evidenceId !== 'string' ||
      !step.evidenceId.trim() ||
      step.evidenceId.length > 120 ||
      typeof step.label !== 'string' ||
      !step.label.trim() ||
      step.label.length > 120 ||
      seenChecks.has(step.checkCode as string) ||
      seenEvidenceIds.has(step.evidenceId)
    )
      return null;
    const { checkCode, outcome, evidenceId, label } = step;
    if (
      !fromStore &&
      !context?.observations.some(
        (o) =>
          o.id === evidenceId &&
          o.partId === partId &&
          o.checkCode === checkCode &&
          o.outcome === outcome,
      )
    )
      return null;
    if (kind === 'RULE_OUT' && outcome !== 'NORMAL') return null;
    seenChecks.add(checkCode as string);
    seenEvidenceIds.add(evidenceId);
    steps.push({
      checkCode: checkCode as AnimationCheckCode,
      outcome: outcome as AnimationOutcome,
      evidenceId,
      label: label.trim(),
    });
  }
  if (kind === 'FAULT_LOCATE' && !steps.some((step) => step.outcome === 'FAULT')) return null;
  return { version: 1, kind, partId, isFault, stage, steps };
}

/** This fixture is never called for a real endpoint or a customer request. */
export function localSyntheticAnimationContext(input: {
  context?: AnimationContext;
  question: string;
  workOrder: boolean;
  endpoint: URL;
  enabled: boolean;
  environment: string | undefined;
}): AnimationContext | undefined {
  if (
    !input.context ||
    input.context.observations.length !== 0 ||
    !input.workOrder ||
    !input.enabled ||
    input.environment !== 'development' ||
    !['127.0.0.1', '[::1]'].includes(input.endpoint.hostname)
  )
    return input.context;
  const demo = /^\[动画试点\/([^/]+)\/(查询|排查|故障)\]$/u.exec(input.question.trim());
  if (!demo || demo[2] === '查询') return input.context;
  const partId =
    demo[1] === '工作台' ? 'wafer_stage' : demo[1] === '掩模板手臂' ? 'reticle_arm' : demo[1];
  if (!isAiVisualizationPartId(partId)) return input.context;
  const descriptions = { HOME_RETURN: '回零', TRAVEL: '行程', POSITION_FEEDBACK: '位置反馈' };
  return {
    catalogVersion: 'LITHO_PARTS_V1',
    observations: checkCodes.map((checkCode) => ({
      id: `synthetic-${partId}-${checkCode.toLowerCase()}`,
      partId,
      checkCode,
      outcome: demo[2] === '故障' && checkCode === 'POSITION_FEEDBACK' ? 'FAULT' : 'NORMAL',
      text: `演示合成证据：${demo[1]}${descriptions[checkCode]}`,
    })),
  };
}

/** Legacy mode keeps static warnings. In animation mode a red lock needs this turn's verified fault. */
export function animationSafeVisualization<
  P extends { readonly partId: string; readonly display: string },
  V extends { readonly parts: readonly P[] },
>(
  visual: V | null,
  context: AnimationContext | undefined,
  animation: AiConversationAnimation | null,
): V | null {
  if (!visual || !context) return visual;
  return {
    ...visual,
    parts: visual.parts.map((part) =>
      part.display === 'WARNING' &&
      !(animation?.kind === 'FAULT_LOCATE' && animation.partId === part.partId)
        ? { ...part, display: 'HIGHLIGHT' }
        : part,
    ),
  };
}
