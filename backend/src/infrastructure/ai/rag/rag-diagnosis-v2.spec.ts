import { buildRagDiagnosisRequest } from './rag-diagnosis-request';
import { parseRagDiagnosisResponse } from './rag-diagnosis-response';

const id = 'b40be792-0f53-4d0d-8cc4-000000000003';
const context = { catalogVersion: 'LITHO_PARTS_V1' as const };
const fault = {
  version: 2,
  kind: 'FAULT_LOCATE',
  partId: 'reticle_arm',
  stage: 2,
  isFault: true,
  steps: [{ checkCode: 'TRAVEL', outcome: 'FAULT', label: '行程异常' }],
};
const response = (
  animation: unknown,
  schemaVersion = 2,
  requestId = id,
  stage: number | null = 2,
) =>
  parseRagDiagnosisResponse({
    schemaVersion: 2,
    requestId: id,
    stage,
    animationContext: context,
    bytes: new TextEncoder().encode(
      JSON.stringify({
        schemaVersion,
        requestId,
        content: { text: 'AI 判断，仅供排查', animation },
      }),
    ),
  });

describe('AI autonomous protocol v2', () => {
  it('writes only the catalog version on the wire and never accepts injected observations', () => {
    const base = {
      schemaVersion: 2 as const,
      requestId: id,
      question: '试问',
      history: [],
      context: { mode: 'INDEPENDENT' as const, equipmentModelCode: null, stage: 2, fault: null },
    };
    const result = buildRagDiagnosisRequest({ ...base, animationContext: context });
    expect(result.ok && JSON.parse(result.body)).toMatchObject({
      schemaVersion: 2,
      animationContext: context,
    });
    expect(result.ok && JSON.parse(result.body).animationContext).toEqual(context);
    expect(
      buildRagDiagnosisRequest({ ...base, animationContext: { ...context, observations: [] } }).ok,
    ).toBe(false);
    expect(
      buildRagDiagnosisRequest({ ...base, schemaVersion: 1, animationContext: context }).ok,
    ).toBe(false);
  });
  it('accepts fault and nullable stage without evidence IDs', () => {
    expect(response(fault)).toMatchObject({ ok: true, animation: fault });
    expect(response({ ...fault, stage: null }, 2, id, null)).toMatchObject({
      ok: true,
      animation: { stage: null },
    });
  });
  it.each([
    { ...fault, version: 1 },
    { ...fault, partId: 'controller' },
    { ...fault, isFault: 'true' },
    { ...fault, stage: 7 },
    { ...fault, stage: '2' },
    { ...fault, stage: undefined },
    { ...fault, steps: [fault.steps[0], fault.steps[0]] },
    { ...fault, steps: [{ ...fault.steps[0], evidenceId: 'not allowed' }] },
    { ...fault, steps: [{ ...fault.steps[0], outcome: 'UNKNOWN' }] },
    { ...fault, steps: [{ ...fault.steps[0], label: '字'.repeat(121) }] },
  ])('retains only text for malformed animation (%#)', (animation) => {
    const result = response(animation);
    expect(result).toMatchObject({ ok: true, text: 'AI 判断，仅供排查' });
    expect(result).not.toHaveProperty('animation');
  });
  it.each([7, 2, null])('preserves stage %s for all three animation kinds', (stage) => {
    for (const [kind, isFault, steps] of [
      ['PART_LOOKUP', null, []],
      [
        'RULE_OUT',
        false,
        [
          { checkCode: 'HOME_RETURN', outcome: 'NORMAL', label: '回零' },
          { checkCode: 'TRAVEL', outcome: 'NORMAL', label: '行程' },
          { checkCode: 'POSITION_FEEDBACK', outcome: 'NORMAL', label: '定位反馈' },
        ],
      ],
      ['FAULT_LOCATE', true, fault.steps],
    ] as const) {
      const animation = { ...fault, kind, stage, isFault, steps };
      expect(response(animation, 2, id, stage)).toMatchObject({ ok: true, animation });
    }
  });
  it('rejects a cross-version or cross-request envelope instead of saving foreign text', () => {
    expect(response(fault, 1).ok).toBe(false);
    expect(response(fault, 2, 'different-request').ok).toBe(false);
  });
});
