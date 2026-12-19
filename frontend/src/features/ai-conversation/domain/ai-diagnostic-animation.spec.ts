import { describe, expect, it } from 'vitest';

import { parseDiagnosticAnimation } from './ai-diagnostic-animation';
import { AI_PART_IDS } from './litho-geometry';

const lookup = {
  version: 1,
  kind: 'PART_LOOKUP',
  partId: 'wafer_stage',
  isFault: null,
  stage: 7,
  steps: [],
};
const normal = { checkCode: 'HOME_RETURN', outcome: 'NORMAL', evidenceId: 'E1', label: '回零正常' };
const fault = {
  checkCode: 'POSITION_FEEDBACK',
  outcome: 'FAULT',
  evidenceId: 'E2',
  label: '定位反馈异常',
};

describe('AI diagnostic animation ingress', () => {
  it.each([1, 10, null])('keeps an explicit stage %s', (stage) => {
    expect(parseDiagnosticAnimation({ ...lookup, stage })?.stage).toBe(stage);
  });

  it.each([undefined, '7', 0, 11, Number.NaN, 3.1, false])(
    'rejects invalid or missing stage %s',
    (stage) => {
      expect(parseDiagnosticAnimation({ ...lookup, stage })).toBeNull();
    },
  );

  it.each(AI_PART_IDS)('accepts three distinct validated kinds on %s', (partId) => {
    expect(parseDiagnosticAnimation({ ...lookup, partId })?.kind).toBe('PART_LOOKUP');
    expect(
      parseDiagnosticAnimation({
        ...lookup,
        partId,
        kind: 'RULE_OUT',
        isFault: false,
        steps: [normal],
      })?.steps,
    ).toEqual([normal]);
    expect(
      parseDiagnosticAnimation({
        ...lookup,
        partId,
        kind: 'FAULT_LOCATE',
        isFault: true,
        steps: [normal, fault],
      })?.steps,
    ).toEqual([normal, fault]);
  });

  it('does not mark unverified or contradictory conclusions', () => {
    expect(parseDiagnosticAnimation({ ...lookup, partId: 'unknown_part' })).toBeNull();
    expect(
      parseDiagnosticAnimation({ ...lookup, kind: 'FAULT_LOCATE', isFault: true, steps: [normal] }),
    ).toBeNull();
    expect(
      parseDiagnosticAnimation({
        ...lookup,
        kind: 'FAULT_LOCATE',
        isFault: true,
        steps: [{ ...fault, evidenceId: '' }],
      }),
    ).toBeNull();
    expect(
      parseDiagnosticAnimation({
        ...lookup,
        kind: 'RULE_OUT',
        isFault: false,
        steps: [normal, normal],
      }),
    ).toBeNull();
    expect(
      parseDiagnosticAnimation({ ...lookup, kind: 'RULE_OUT', isFault: false, steps: [fault] }),
    ).toBeNull();
    expect(parseDiagnosticAnimation(null)).toBeNull();
  });
});

describe('autonomous v2 renderer contract', () => {
  const animation = {
    version: 2,
    kind: 'RULE_OUT',
    partId: 'wafer_stage',
    stage: null,
    isFault: false,
    steps: [{ checkCode: 'HOME_RETURN', outcome: 'NORMAL', label: '回零暂可排除' }],
  };
  it('accepts v2 without evidence, never applies that exception to v1', () => {
    expect(parseDiagnosticAnimation(animation)).toEqual(animation);
    expect(parseDiagnosticAnimation({ ...animation, version: 1 })).toBeNull();
  });
  it('rejects an unsupported component, duplicate check and invented evidence field', () => {
    expect(parseDiagnosticAnimation({ ...animation, partId: 'controller' })).toBeNull();
    expect(
      parseDiagnosticAnimation({ ...animation, steps: [...animation.steps, ...animation.steps] }),
    ).toBeNull();
    expect(
      parseDiagnosticAnimation({
        ...animation,
        steps: [{ ...animation.steps[0], evidenceId: 'old' }],
      }),
    ).toBeNull();
  });
});
