import { describe, expect, it, vi } from 'vitest';

import type { DiagnosticAnimation } from '../domain/ai-diagnostic-animation';
import { AI_PART_GEOMETRIES } from '../domain/litho-geometry';

import {
  getDiagnosticAnimationDuration,
  paintDiagnosticAnimation,
  resolveDiagnosticFrame,
} from './diagnostic-animation-painter';
import { DIAGNOSTIC_MOTION_PROFILES, diagnosticLocalPoint } from './diagnostic-motion-profiles';

const colors = {
  scan: 'blue',
  fault: 'red',
  verified: 'green',
  labelBackground: 'navy',
  labelText: 'white',
};
const view = { width: 350, height: 320, angle: -0.39, zoom: 0.9 };
const baseStep = {
  checkCode: 'HOME_RETURN',
  outcome: 'NORMAL',
  label: '正常',
  evidenceId: 'E1',
} as const;
const alarmStep = {
  checkCode: 'POSITION_FEEDBACK',
  outcome: 'FAULT',
  label: '已核实异常',
  evidenceId: 'E2',
} as const;

function painter() {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    clip: vi.fn(),
    setLineDash: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    fillText: vi.fn(),
    fillRect: vi.fn(),
  };
}

const kinds = ['PART_LOOKUP', 'RULE_OUT', 'FAULT_LOCATE'] as const;

describe('single Canvas renderer, complete diagnosis animation catalog', () => {
  const cases = AI_PART_GEOMETRIES.flatMap((part) =>
    kinds.map((kind) => ({ label: `${part.partId} / ${kind}`, part, kind })),
  );

  it.each(cases)('renders $label', ({ part, kind }) => {
    const lookup = kind === 'PART_LOOKUP';
    const failed = kind === 'FAULT_LOCATE';
    const event: DiagnosticAnimation = {
      version: 1,
      partId: part.partId,
      kind,
      isFault: lookup ? null : failed,
      stage: 4,
      steps: lookup ? [] : failed ? [baseStep, alarmStep] : [baseStep],
    };
    const mock = painter();
    const ctx = mock as unknown as CanvasRenderingContext2D;
    const paint = (elapsed: number, reduced = false) =>
      paintDiagnosticAnimation(ctx, part, view, event, elapsed, reduced, colors, true, part.partId);
    const early = paint(120);
    const moving = paint(790);
    const end = getDiagnosticAnimationDuration(event);
    const final = paint(end, true);
    expect(Number.isFinite(final.marker.x) && Number.isFinite(final.marker.y)).toBe(true);
    expect(moving.marker).not.toEqual(early.marker);
    expect(mock.save.mock.calls).toHaveLength(mock.restore.mock.calls.length);
    expect(resolveDiagnosticFrame(event, 120).locked).toBe(false);
    expect(resolveDiagnosticFrame(event, end).locked).toBe(failed);
    expect(final.phase).toBe(lookup ? 'IDENTIFIED' : failed ? 'FAULT' : 'COMPLETE');
    if (lookup) expect(mock.fillText.mock.calls.some(([text]) => text === part.partId)).toBe(true);
    if (failed) expect(final.step).toBe('POSITION_FEEDBACK');
  });

  it('uses a distinguishable local path for each component', () => {
    const paths = Object.values(DIAGNOSTIC_MOTION_PROFILES).map((profile) =>
      JSON.stringify([-0.7, -0.2, 0.5].map((x) => diagnosticLocalPoint(profile, x, true))),
    );
    expect(new Set(paths).size).toBe(11);
  });
});
