import { isAiPartId, type AiPartId } from './litho-geometry';

/** Animation accepts bounded, declarative results only; Canvas owns all geometry/timing. */
const CHECKS = ['HOME_RETURN', 'TRAVEL', 'POSITION_FEEDBACK'] as const;
export type DiagnosticCheckCode = (typeof CHECKS)[number];
export type DiagnosticAnimationStep = {
  checkCode: DiagnosticCheckCode;
  outcome: 'NORMAL' | 'FAULT' | 'UNKNOWN';
  evidenceId: string;
  label: string;
};
export type DiagnosticAnimation = {
  version: 1;
  kind: 'PART_LOOKUP' | 'RULE_OUT' | 'FAULT_LOCATE';
  partId: AiPartId;
  isFault: boolean | null;
  stage: number | null;
  steps: DiagnosticAnimationStep[];
};

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function parseDiagnosticAnimation(value: unknown): DiagnosticAnimation | null {
  const event = record(value);
  if (event === null || event.version !== 1) return null;
  const { kind, partId, isFault, stage } = event;
  if (
    stage !== null &&
    (typeof stage !== 'number' || !Number.isInteger(stage) || stage < 1 || stage > 10)
  )
    return null;
  if (!isAiPartId(partId)) return null;
  if (kind !== 'PART_LOOKUP' && kind !== 'RULE_OUT' && kind !== 'FAULT_LOCATE') return null;
  if (!Array.isArray(event.steps) || event.steps.length > CHECKS.length) return null;

  const steps: DiagnosticAnimationStep[] = [];
  for (const raw of event.steps) {
    const step = record(raw);
    if (step === null) return null;
    const { outcome, label, evidenceId } = step;
    const checkCode = CHECKS.find((code) => code === step.checkCode);
    if (
      checkCode === undefined ||
      (outcome !== 'NORMAL' && outcome !== 'FAULT' && outcome !== 'UNKNOWN') ||
      typeof label !== 'string' ||
      label.trim().length === 0 ||
      label.length > 120 ||
      typeof evidenceId !== 'string' ||
      evidenceId.trim().length === 0 ||
      evidenceId.length > 120 ||
      steps.some(
        (previous) => previous.checkCode === checkCode || previous.evidenceId === evidenceId,
      )
    )
      return null;
    steps.push({ checkCode, outcome, evidenceId, label });
  }
  if (
    kind === 'PART_LOOKUP'
      ? isFault !== null || steps.length !== 0
      : kind === 'RULE_OUT'
        ? isFault !== false || steps.length === 0 || steps.some((step) => step.outcome !== 'NORMAL')
        : isFault !== true || !steps.some((step) => step.outcome === 'FAULT')
  )
    return null;
  // Each discriminant above validates its exact isFault value.
  return {
    version: 1,
    stage,
    kind,
    partId,
    isFault: kind === 'PART_LOOKUP' ? null : kind === 'FAULT_LOCATE',
    steps,
  };
}
