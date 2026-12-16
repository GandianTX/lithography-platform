import { AI_VISUALIZATION_PART_IDS, type AiVisualizationPartId } from './ai-visualization-parts';
import {
  type AiConversationAnimation,
  type AnimationContext,
  type AnimationKind,
} from './ai-conversation-animation.policy';
import { parseAiConversationReply } from './ai-conversation-reply.policy';
import { buildAiConversationRequest } from './ai-conversation-request.policy';
import { buildRagDiagnosisRequest } from '@src/infrastructure/ai/rag/rag-diagnosis-request';
import { parseRagDiagnosisResponse } from '@src/infrastructure/ai/rag/rag-diagnosis-response';

const requestId = '13a50428-2e91-4cec-8a0b-539dbeac50a6';
const kinds = ['PART_LOOKUP', 'RULE_OUT', 'FAULT_LOCATE'] as const;
const stages = [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
const empty: AnimationContext = { catalogVersion: 'LITHO_PARTS_V1', observations: [] };
const fixture = (partId: AiVisualizationPartId, kind: AnimationKind, stage: number | null) => {
  const context: AnimationContext = {
    ...empty,
    observations:
      kind === 'PART_LOOKUP'
        ? []
        : [
            { id: 'E1', partId, checkCode: 'HOME_RETURN', outcome: 'NORMAL', text: '回零正常' },
            { id: 'E2', partId, checkCode: 'TRAVEL', outcome: 'NORMAL', text: '行程正常' },
            {
              id: 'E3',
              partId,
              checkCode: 'POSITION_FEEDBACK',
              outcome: kind === 'FAULT_LOCATE' ? 'FAULT' : 'NORMAL',
              text: '已核实的反馈',
            },
          ],
  };
  const animation: AiConversationAnimation = {
    version: 1,
    partId,
    kind,
    stage,
    isFault: kind === 'PART_LOOKUP' ? null : kind === 'FAULT_LOCATE',
    steps: context.observations.map(({ id, text, checkCode, outcome }) => ({
      evidenceId: id,
      label: text,
      checkCode,
      outcome,
    })),
  };
  return { context, animation };
};
const staticView = (partId: string, stage: number | null) => ({
  sceneId: 'LITHO_WORKFLOW_V1',
  stage,
  parts: AI_VISUALIZATION_PART_IDS.map((id) => ({
    partId: id,
    display: id === partId ? 'WARNING' : 'NORMAL',
  })),
});
const packet = (animation: unknown, visualization: unknown = null) => ({
  schemaVersion: 1,
  requestId,
  content: { text: '正文保留', animation, visualization },
});
function both(raw: string, context?: AnimationContext) {
  const http = parseRagDiagnosisResponse({
    bytes: Buffer.from(raw),
    requestId,
    animationContext: context,
  });
  let direct: unknown;
  try {
    const { visualizationDegraded: _ignored, ...reply } = parseAiConversationReply(
      raw,
      requestId,
      context,
    );
    direct = { ok: true, ...reply };
  } catch {
    direct = { ok: false };
  }
  expect(http).toEqual(direct);
  return http;
}

describe('AI JSON v1 HTTP / direct-provider differential contract', () => {
  const points = AI_VISUALIZATION_PART_IDS.flatMap((partId) =>
    kinds.flatMap((kind) => stages.map((stage) => ({ partId, kind, stage }))),
  );
  it.each(points)('agrees on $partId / $kind / phase $stage', ({ partId, kind, stage }) => {
    const { context, animation } = fixture(partId, kind, stage);
    const visual = staticView(partId, stage);
    const raw = JSON.stringify(packet(animation, visual));
    const result = both(raw, context);
    expect(result).toMatchObject({
      ok: true,
      animation,
      text: '正文保留',
      visualization: {
        parts: expect.arrayContaining([
          { partId, display: kind === 'FAULT_LOCATE' ? 'WARNING' : 'HIGHLIGHT' },
        ]),
      },
    });
    if (kind !== 'PART_LOOKUP') {
      for (const c of [
        empty,
        {
          ...context,
          observations: context.observations.map((o) => ({
            ...o,
            partId: partId === 'controller' ? ('reticle_arm' as const) : ('controller' as const),
          })),
        },
        { ...context, observations: context.observations.slice(0, -1) },
      ]) {
        const noAnimation = both(raw, c);
        expect(noAnimation).not.toHaveProperty('animation');
        expect(noAnimation).toMatchObject({
          text: '正文保留',
          visualization: { parts: expect.arrayContaining([{ partId, display: 'HIGHLIGHT' }]) },
        });
      }
    }
  });

  const { context, animation } = fixture('controller', 'FAULT_LOCATE', 7);
  it.each([
    ['unknown part', { ...animation, partId: '011' }],
    ['unknown kind', { ...animation, kind: 'OTHER' }],
    ['wrong version', { ...animation, version: '1' }],
    ['missing stage', { ...animation, stage: undefined }],
    ['invalid stage', { ...animation, stage: 11 }],
    ['numeric string stage', { ...animation, stage: '7' }],
    ['contradictory isFault', { ...animation, isFault: false }],
    ['missing steps', { ...animation, steps: undefined }],
    ['duplicate check', { ...animation, steps: [animation.steps[0], animation.steps[0]] }],
    ['false evidence id', { ...animation, steps: [{ ...animation.steps[0], evidenceId: 'fake' }] }],
    ['false outcome', { ...animation, steps: [{ ...animation.steps[1], outcome: 'FAULT' }] }],
    [
      'extra-long UTF-16 label',
      { ...animation, steps: [{ ...animation.steps[2], label: '🚧'.repeat(61) }] },
    ],
    ['explicit null', null],
    ['omitted animation', undefined],
  ])('retains text but not an unverified warning for %s', (_name, input) => {
    const result = both(JSON.stringify(packet(input, staticView('controller', 7))), context);
    expect(result).not.toHaveProperty('animation');
    expect(result).toMatchObject({
      text: '正文保留',
      visualization: {
        parts: expect.arrayContaining([{ partId: 'controller', display: 'HIGHLIGHT' }]),
      },
    });
  });

  it('keeps a valid animation when independently malformed static data is discarded', () => {
    expect(
      both(
        JSON.stringify(packet(animation, { ...staticView('controller', 7), parts: [] })),
        context,
      ),
    ).toEqual({ ok: true, text: '正文保留', animation, visualization: null });
  });

  it('uses null stage without guessing, and discards conflicting explicit stages', () => {
    const v = staticView('controller', 8);
    expect(both(JSON.stringify(packet({ ...animation, stage: null }, v)), context)).toMatchObject({
      animation: { stage: null },
      visualization: { stage: 8 },
    });
    expect(both(JSON.stringify(packet(animation, v)), context)).not.toHaveProperty('animation');
  });

  it.each([
    '{',
    'null',
    JSON.stringify({ ...packet(null), schemaVersion: 2 }),
    JSON.stringify({ ...packet(null), requestId: 'other-turn' }),
    JSON.stringify({ ...packet(null), content: { text: ' ' } }),
    JSON.stringify({ ...packet(null), content: { text: '⚠'.repeat(12001) } }),
  ])('rejects bad envelopes or uncorrelated text', (raw) => {
    expect(both(raw, context)).toEqual({ ok: false });
  });

  it('builds stable wire context across a 12-message history, preserving zero and omitting customer notes', () => {
    const req = buildAiConversationRequest({
      questionUuid: requestId,
      question: '还是上次那个部件吗？',
      history: Array.from({ length: 14 }, (_, i) => ({
        role: i % 2 === 0 ? 'USER' : 'ASSISTANT',
        text: '历史第' + i + '条',
      })),
      mode: 'WORK_ORDER',
      stage: 9,
      fault: { gpibStatus: '0' },
      animationContext: empty,
    });
    const wire = buildRagDiagnosisRequest({
      requestId: req.requestId,
      question: req.question,
      history: req.history.map(({ role, content }) => ({ role, text: content })),
      context: req.context,
      animationContext: req.animationContext,
    });
    expect(wire.ok).toBe(true);
    if (!wire.ok) throw Error('expected wire request');
    expect(JSON.parse(wire.body)).toMatchObject({
      requestId,
      history: [
        { role: 'USER', text: '历史第2条' },
        ...Array.from({ length: 11 }, (_, i) => ({
          role: i % 2 === 0 ? 'ASSISTANT' : 'USER',
          text: '历史第' + (i + 3) + '条',
        })),
      ],
      context: {
        mode: 'WORK_ORDER',
        stage: 9,
        fault: { gpibStatus: '0', description: null, action: null },
      },
      animationContext: empty,
    });
  });
  it('checks request limits, optional observations and independent sessions', () => {
    const request = {
      requestId,
      question: '中'.repeat(2000),
      history: Array.from({ length: 12 }, () => ({
        role: 'USER' as const,
        text: '🧪'.repeat(1000),
      })),
      context: { mode: 'INDEPENDENT' as const, equipmentModelCode: null, stage: null, fault: null },
    };
    const plain = buildRagDiagnosisRequest(request);
    expect(plain).toMatchObject({ ok: true, envelope: { context: request.context } });
    if (plain.ok) expect(plain.envelope).not.toHaveProperty('animationContext');
    const observations = [
      ...context.observations,
      ...context.observations.map((o) => ({ ...o, id: o.id + '-B' })),
    ];
    expect(
      buildRagDiagnosisRequest({ ...request, animationContext: { ...empty, observations } }).ok,
    ).toBe(true);
    for (const candidate of [
      { ...request, question: request.question + '字' },
      { ...request, question: '  ' },
      { ...request, requestId: requestId + ' ' },
      { ...request, history: [...request.history, request.history[0]] },
      { ...request, history: [{ role: 'USER' as const, text: '🧪'.repeat(1000) + '字' }] },
      { ...request, context: { ...request.context, stage: 0 } },
      {
        ...request,
        animationContext: {
          ...empty,
          observations: [...observations, { ...observations[0], id: 'seventh' }],
        },
      },
      {
        ...request,
        animationContext: { ...empty, observations: [observations[0], observations[0]] },
      },
    ]) {
      expect(buildRagDiagnosisRequest(candidate)).toEqual({ ok: false, code: 'INVALID_INPUT' });
    }
  });
});
