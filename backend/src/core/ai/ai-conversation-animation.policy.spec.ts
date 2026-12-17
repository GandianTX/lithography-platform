import {
  AI_VISUALIZATION_PART_IDS,
  parseAiConversationReply,
} from './ai-conversation-reply.policy';
import {
  collectVerifiedAnimationObservations,
  enabledEngineerAnimationContext,
  localSyntheticAnimationContext,
  parseAiAnimation,
  type AnimationContext,
} from './ai-conversation-animation.policy';
import { parseRagDiagnosisResponse } from '@src/infrastructure/ai/rag/rag-diagnosis-response';

const empty: AnimationContext = { catalogVersion: 'LITHO_PARTS_V1', observations: [] };
const requestId = '11111111-2222-4333-8444-555555555555';
const input = {
  context: empty,
  question: '[动画试点/工作台/故障]',
  workOrder: true,
  endpoint: new URL('http://127.0.0.1:5100/v1/diagnose'),
  enabled: true,
  environment: 'development',
};
const context = localSyntheticAnimationContext(input)!;
const evidence = context.observations.find((item) => item.checkCode === 'POSITION_FEEDBACK')!;
const step = {
  checkCode: 'POSITION_FEEDBACK',
  outcome: 'FAULT',
  evidenceId: evidence.id,
  label: '位置反馈异常',
};
const fault = {
  version: 1,
  stage: 7,
  kind: 'FAULT_LOCATE',
  partId: 'wafer_stage',
  isFault: true,
  steps: [step],
};
const lookup = { ...fault, kind: 'PART_LOOKUP', isFault: null, steps: [] };
const visualization = {
  sceneId: 'LITHO_WORKFLOW_V1',
  stage: 7,
  parts: AI_VISUALIZATION_PART_IDS.map((partId) => ({
    partId,
    display: partId === 'wafer_stage' ? 'WARNING' : 'HIGHLIGHT',
  })),
};

describe('authenticated animation evidence', () => {
  it('allows lookup without evidence but never a positive fault or normal finding without matching observations', () => {
    expect(parseAiAnimation(lookup, empty)).toEqual(lookup);
    expect(parseAiAnimation(lookup)).toBeNull();
    expect(parseAiAnimation(fault, context)).toEqual(fault);
    for (const item of [
      { ...fault, version: 2 },
      { ...fault, partId: 'reticle_arm' },
      { ...fault, steps: [{ ...step, checkCode: 'TRAVEL' }] },
      { ...fault, steps: [{ ...step, evidenceId: 'made-up' }] },
      { ...fault, steps: [step, step] },
      { ...fault, kind: 'RULE_OUT', isFault: false },
    ])
      expect(parseAiAnimation(item, context)).toBeNull();
    expect(parseAiAnimation(fault, empty)).toBeNull();
  });

  it('normal rule-out accepts only exactly matched normal observations', () => {
    const normal = context.observations[0];
    const ruleOut = {
      ...fault,
      kind: 'RULE_OUT',
      isFault: false,
      steps: [
        {
          checkCode: normal.checkCode,
          outcome: normal.outcome,
          evidenceId: normal.id,
          label: normal.text,
        },
      ],
    };
    expect(parseAiAnimation(ruleOut, context)).toEqual(ruleOut);
  });

  it('uses only persisted, non-conflicting checks and never includes step notes', () => {
    const recorded = { partId: 'wafer_stage', checkCode: 'POSITION_FEEDBACK', outcome: 'FAULT' };
    const rows = [
      { id: '14', revision: 101, check: recorded },
      { id: '13', revision: 100, check: recorded },
      { id: '12', revision: 99, check: null },
      { id: '11', revision: 98, check: { ...recorded, text: 'private technician note' } },
      { id: '10', revision: 97, check: { ...recorded, checkCode: 'TRAVEL', outcome: 'NORMAL' } },
    ];
    const observations = collectVerifiedAnimationObservations(rows);
    expect(observations).toEqual([
      { id: 'repair-check-14-101', ...recorded, text: '位置反馈实测故障' },
      {
        id: 'repair-check-10-97',
        partId: 'wafer_stage',
        checkCode: 'TRAVEL',
        outcome: 'NORMAL',
        text: '行程实测正常',
      },
    ]);
    const versionedFault = { ...fault, steps: [{ ...step, evidenceId: observations[0].id }] };
    expect(parseAiAnimation(versionedFault, { ...empty, observations })).toEqual(versionedFault);
    const conflicting = collectVerifiedAnimationObservations([
      ...rows,
      { id: '9', revision: 96, check: { ...recorded, outcome: 'NORMAL' } },
      { id: '8', revision: 95, check: recorded },
    ]);
    expect(conflicting).toEqual([observations[1]]);
    expect(parseAiAnimation(versionedFault, { ...empty, observations: conflicting })).toBeNull();
  });

  it('bounds persisted evidence to the v1 capacity after filtering the full set', () => {
    const rows = AI_VISUALIZATION_PART_IDS.map((partId, index) => ({
      id: String(index + 1),
      revision: 100,
      check: { partId, checkCode: 'HOME_RETURN', outcome: 'NORMAL' },
    }));
    expect(collectVerifiedAnimationObservations(rows)).toHaveLength(6);
  });

  it('the temporary stored parser rejects duplicate evidence references just like the live page', () => {
    expect(
      parseAiAnimation(
        {
          ...fault,
          steps: [{ ...step, checkCode: 'HOME_RETURN', outcome: 'NORMAL' }, step],
        },
        undefined,
        true,
      ),
    ).toBeNull();
  });

  it('the loopback fixture never replaces observations already present in the request', () => {
    expect(localSyntheticAnimationContext({ ...input, context })).toBe(context);
  });

  it('the request extension is disabled by default and only enabled for active engineers', () => {
    expect(enabledEngineerAnimationContext(true, undefined)).toBeUndefined();
    expect(enabledEngineerAnimationContext(true, 'false')).toBeUndefined();
    expect(enabledEngineerAnimationContext(false, 'true')).toBeUndefined();
    expect(enabledEngineerAnimationContext(true, 'true')).toEqual(empty);
  });

  it('limits synthetic evidence to exact demo messages and opt-in loopback development work orders', () => {
    expect(context.observations).toHaveLength(3);
    expect(localSyntheticAnimationContext({ ...input, workOrder: false })).toBe(empty);
    expect(localSyntheticAnimationContext({ ...input, context: undefined })).toBeUndefined();
    expect(localSyntheticAnimationContext({ ...input, environment: 'production' })).toBe(empty);
    expect(localSyntheticAnimationContext({ ...input, enabled: false })).toBe(empty);
    expect(
      localSyntheticAnimationContext({ ...input, endpoint: new URL('https://example.test') }),
    ).toBe(empty);
    expect(localSyntheticAnimationContext({ ...input, question: input.question + 'extra' })).toBe(
      empty,
    );
  });

  const payload = (animation?: unknown) => ({
    schemaVersion: 1,
    requestId,
    content: { text: '正文继续显示', visualization, animation },
  });

  it('RAG and direct parsers retain text but suppress unproven WARNING in animation mode', () => {
    const run = (animation: unknown, eligible: AnimationContext | null = empty) => [
      parseRagDiagnosisResponse({
        bytes: Buffer.from(JSON.stringify(payload(animation))),
        requestId,
        animationContext: eligible ?? undefined,
      }),
      parseAiConversationReply(
        JSON.stringify(payload(animation)),
        requestId,
        eligible ?? undefined,
      ),
    ];
    for (const result of run(fault)) {
      expect(result).toMatchObject({
        text: '正文继续显示',
        visualization: {
          parts: expect.arrayContaining([{ partId: 'wafer_stage', display: 'HIGHLIGHT' }]),
        },
      });
      expect(result).not.toHaveProperty('animation');
    }
    for (const result of run(fault, context)) {
      expect(result).toMatchObject({
        animation: fault,
        visualization: {
          parts: expect.arrayContaining([{ partId: 'wafer_stage', display: 'WARNING' }]),
        },
      });
    }
    for (const result of run({ ...fault, stage: 6 }, context)) {
      expect(result).not.toHaveProperty('animation');
      expect(result).toMatchObject({
        visualization: {
          stage: 7,
          parts: expect.arrayContaining([{ partId: 'wafer_stage', display: 'HIGHLIGHT' }]),
        },
      });
    }
    for (const raw of [undefined, null]) {
      for (const result of run(raw))
        expect(result).toMatchObject({
          visualization: {
            parts: expect.arrayContaining([{ partId: 'wafer_stage', display: 'HIGHLIGHT' }]),
          },
        });
      for (const result of run(raw, null))
        expect(result).toMatchObject({
          visualization: {
            parts: expect.arrayContaining([{ partId: 'wafer_stage', display: 'WARNING' }]),
          },
        });
    }
  });

  it.each(AI_VISUALIZATION_PART_IDS)('validates all three v1 animations for %s', (partId) => {
    const makeContext = (mode: string) =>
      localSyntheticAnimationContext({ ...input, question: `[动画试点/${partId}/${mode}]` })!;
    const normal = makeContext('排查');
    const confirmed = makeContext('故障');
    const steps = ({ observations }: AnimationContext) =>
      observations.map(({ checkCode, outcome, id, text }) => ({
        checkCode,
        outcome,
        evidenceId: id,
        label: text,
      }));
    expect(parseAiAnimation({ ...lookup, partId }, empty)?.partId).toBe(partId);
    const negative = { ...fault, partId, kind: 'RULE_OUT', isFault: false, steps: steps(normal) };
    const positive = { ...fault, partId, steps: steps(confirmed) };
    expect(parseAiAnimation(negative, normal)).toEqual(negative);
    expect(parseAiAnimation(positive, confirmed)).toEqual(positive);
    expect(parseAiAnimation(positive, empty)).toBeNull();
  });
});
