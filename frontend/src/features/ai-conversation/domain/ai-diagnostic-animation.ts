import { type AiPartId, isAiPartId } from './litho-geometry';

/** Animation accepts bounded, declarative results only; Canvas owns all geometry/timing. */
const CHECKS = ['HOME_RETURN', 'TRAVEL', 'POSITION_FEEDBACK'] as const;
export type DiagnosticCheckCode = (typeof CHECKS)[number];
export type VerifiedAnimationStep = {
  checkCode: DiagnosticCheckCode;
  outcome: 'NORMAL' | 'FAULT' | 'UNKNOWN';
  evidenceId: string;
  label: string;
};
type VerifiedDiagnosticAnimation = {
  version: 1;
  kind: 'PART_LOOKUP' | 'RULE_OUT' | 'FAULT_LOCATE';
  partId: AiPartId;
  isFault: boolean | null;
  stage: number | null;
  steps: VerifiedAnimationStep[];
};

export type AutonomousDiagnosticAnimation = Omit<
  VerifiedDiagnosticAnimation,
  'version' | 'partId' | 'steps'
> & {
  version: 2;
  partId: 'wafer_stage' | 'reticle_arm';
  steps: Array<
    Omit<VerifiedAnimationStep, 'evidenceId' | 'outcome'> & { outcome: 'NORMAL' | 'FAULT' }
  >;
};
export type DiagnosticAnimation = VerifiedDiagnosticAnimation | AutonomousDiagnosticAnimation;
export type DiagnosticAnimationStep = DiagnosticAnimation['steps'][number];

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function parseDiagnosticAnimation(value: unknown): DiagnosticAnimation | null {
  const event = record(value);
  if (event?.version === 2) return parseAutonomousDiagnosticAnimation(event);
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

  const steps: VerifiedAnimationStep[] = [];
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

function parseAutonomousDiagnosticAnimation(
  event: Record<string, unknown>,
): AutonomousDiagnosticAnimation | null {
  const { kind, partId, stage, isFault, steps: rawSteps } = event;
  if (
    Object.keys(event).length !== 6 ||
    (kind !== 'PART_LOOKUP' && kind !== 'RULE_OUT' && kind !== 'FAULT_LOCATE') ||
    (partId !== 'wafer_stage' && partId !== 'reticle_arm') ||
    (stage !== null &&
      (typeof stage !== 'number' || !Number.isInteger(stage) || stage < 1 || stage > 10)) ||
    !Array.isArray(rawSteps) ||
    rawSteps.length > 3
  )
    return null;
  const steps: AutonomousDiagnosticAnimation['steps'] = [];
  for (const raw of rawSteps) {
    const step = record(raw);
    const checkCode = CHECKS.find((code) => code === step?.checkCode);
    if (
      !step ||
      Object.keys(step).length !== 3 ||
      !checkCode ||
      (step.outcome !== 'NORMAL' && step.outcome !== 'FAULT') ||
      typeof step.label !== 'string' ||
      !step.label.trim() ||
      step.label.length > 120 ||
      steps.some((item) => item.checkCode === checkCode)
    )
      return null;
    steps.push({ checkCode, outcome: step.outcome, label: step.label.trim() });
  }
  if (
    kind === 'PART_LOOKUP'
      ? isFault !== null || steps.length !== 0
      : kind === 'RULE_OUT'
        ? isFault !== false || steps.length === 0 || steps.some((step) => step.outcome !== 'NORMAL')
        : isFault !== true || !steps.some((step) => step.outcome === 'FAULT')
  )
    return null;
  return {
    version: 2,
    kind,
    partId,
    stage,
    isFault: kind === 'PART_LOOKUP' ? null : kind === 'FAULT_LOCATE',
    steps,
  };
}
