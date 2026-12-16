import type { DiagnosticAnimation } from '../domain/ai-diagnostic-animation';
import {
  type AiPartGeometry,
  type AiProjectionOptions,
  projectAiVertex,
} from '../domain/litho-geometry';

import { DIAGNOSTIC_MOTION_PROFILES, diagnosticLocalPoint } from './diagnostic-motion-profiles';

const INSPECTION_MS = 1700;
const LOOKUP_MS = 2400;
const FAILURE_MS = 2050;
const FAILURE_MARK_MS = 780;
export type DiagnosticAnimationColors = {
  scan: string;
  fault: string;
  verified: string;
  labelBackground: string;
  labelText: string;
};
type Point = { x: number; y: number };

export function getDiagnosticAnimationDuration(event: DiagnosticAnimation): number {
  return event.kind === 'PART_LOOKUP'
    ? LOOKUP_MS
    : event.kind === 'FAULT_LOCATE'
      ? Math.max(
          0,
          event.steps.findIndex(({ outcome }) => outcome === 'FAULT'),
        ) *
          INSPECTION_MS +
        FAILURE_MS
      : Math.max(1, event.steps.length) * INSPECTION_MS;
}

export function resolveDiagnosticFrame(event: DiagnosticAnimation, elapsed: number) {
  const duration = getDiagnosticAnimationDuration(event);
  if (event.kind === 'PART_LOOKUP') {
    return {
      phase: elapsed < 1450 ? 'SCAN' : 'IDENTIFIED',
      index: 0,
      local: elapsed,
      locked: false,
    };
  }
  const faultIndex = event.steps.findIndex(({ outcome }) => outcome === 'FAULT');
  const index = Math.min(
    event.steps.length - 1,
    Math.floor(elapsed / INSPECTION_MS),
    faultIndex < 0 ? event.steps.length - 1 : faultIndex,
  );
  const local = elapsed - index * INSPECTION_MS;
  if (event.kind === 'FAULT_LOCATE' && index === faultIndex) {
    return {
      phase: local < FAILURE_MARK_MS ? 'APPROACH' : 'FAULT',
      index,
      local,
      locked: local >= FAILURE_MARK_MS,
    };
  }
  return {
    phase: elapsed >= duration ? 'COMPLETE' : local >= 1350 ? 'CHECKED' : 'CHECKING',
    index,
    local,
    locked: false,
  };
}

const ease = (x: number): number => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};

/** Project every primitive from the selected model part; no model-supplied positions or motion. */
export function paintDiagnosticAnimation(
  ctx: CanvasRenderingContext2D,
  geometry: AiPartGeometry,
  view: AiProjectionOptions,
  event: DiagnosticAnimation,
  elapsed: number,
  reduced: boolean,
  color: DiagnosticAnimationColors,
  zh: boolean,
  partName: string,
): { marker: Point; phase: string; step: string } {
  const { phase, index, local, locked } = resolveDiagnosticFrame(event, elapsed);
  const check = event.steps[index];
  const profile = DIAGNOSTIC_MOTION_PROFILES[event.partId];
  const scanX = profile.scan === 'X';
  const project = (u: number, v: number, lift = 0): Point =>
    projectAiVertex(
      {
        x: geometry.x + u * geometry.width * 0.46,
        y: geometry.y + geometry.height + 0.025 + lift * geometry.height,
        z: geometry.z + v * geometry.depth * 0.46,
      },
      view,
    );
  const line = (...pts: Point[]) => {
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.stroke();
  };
  const ring = (p: Point, size: number) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
    ctx.stroke();
  };
  const dot = (p: Point, size = 3) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
    ctx.fill();
  };
  const cross = (p: Point, size = 7) => {
    line({ x: p.x - size, y: p.y }, { x: p.x + size, y: p.y });
    line({ x: p.x, y: p.y - size }, { x: p.x, y: p.y + size });
  };
  const ink = (stroke: string) => {
    ctx.strokeStyle = stroke;
    ctx.fillStyle = stroke;
  };
  const targetLabel = (text: string, p: Point) => {
    ctx.save();
    ctx.font = '600 11px system-ui,sans-serif';
    const box = ctx.measureText(text).width + 10;
    const x = Math.max(3, Math.min(view.width - box - 3, p.x + 9));
    const y = Math.max(14, Math.min(view.height - 6, p.y - 9));
    ctx.fillStyle = color.labelBackground;
    ctx.fillRect(x, y - 13, box, 17);
    ctx.fillStyle = color.labelText;
    ctx.fillText(text, x + 5, y);
    ctx.restore();
  };
  const board = (left: number, right: number, top: number, bottom: number) => {
    const pts = [
      project(left, top),
      project(right, top),
      project(right, bottom),
      project(left, bottom),
    ];
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
  };
  let marker = project(0, 0);
  ctx.save();
  ctx.lineWidth = 1.75;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ink(color.scan);

  if (event.kind === 'PART_LOOKUP') {
    board(-1, 1, -1, 1);
    ctx.globalAlpha = 0.65;
    ctx.stroke();
    ctx.globalAlpha = 1;
    if (phase === 'SCAN') {
      const wave = -1 + 2 * Math.min(1, local / 1450);
      ctx.save();
      board(-1, 1, -1, 1);
      ctx.clip();
      if (scanX) {
        board(wave - 0.38, wave, -1, 1);
        marker = project(wave, 0);
      } else {
        board(-1, 1, wave - 0.36, wave);
        marker = project(0, wave);
      }
      ctx.globalAlpha = 0.28;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 2.6;
      if (scanX) line(project(wave, -1), project(wave, 1));
      else line(project(-1, wave), project(1, wave));
      ctx.restore();
    } else {
      cross(marker, 5);
      dot(marker, 3);
      targetLabel(partName, marker);
    }
  } else if (check !== undefined) {
    const confirmed = check.outcome === 'NORMAL' && (phase === 'CHECKED' || phase === 'COMPLETE');
    const fault = event.kind === 'FAULT_LOCATE' && check.outcome === 'FAULT';
    const travel = check.checkCode === 'TRAVEL';
    const feedback = check.checkCode === 'POSITION_FEEDBACK';
    const progress = reduced ? 1 : ease(local / (fault ? 700 : 1300));
    const x0 = feedback ? -0.58 : -0.83;
    const x1 = feedback ? 0.44 : travel ? 0.83 : 0;
    const x = fault
      ? x0 + (x1 - x0) * progress * 0.61
      : travel
        ? x0 + (x1 - x0) * Math.sin(progress * Math.PI)
        : x0 + (x1 - x0) * progress;
    const move = (u: number): Point => project(...diagnosticLocalPoint(profile, u, feedback));
    const goal = move(x1);
    marker = move(x);
    ctx.globalAlpha = 0.7;
    ctx.setLineDash([4, 4]);
    line(...Array.from({ length: 17 }, (_, i) => move(x0 + ((x1 - x0) * i) / 16)));
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ink(locked ? color.fault : confirmed ? color.verified : color.scan);
    cross(goal);
    if (profile.motion === 'pivot') {
      const pivot = project(-0.86, 0);
      dot(pivot, 3);
      line(pivot, marker);
    } else if (profile.motion === 'beam' || profile.motion === 'lens') {
      line(project(0, 0), marker);
      ring(goal, 9);
    } else if (profile.motion === 'slot') {
      for (const slot of [-0.6, -0.3, 0, 0.3, 0.6]) line(project(-0.45, slot), project(0.45, slot));
    } else if (profile.motion === 'vacuum') {
      for (const u of [-0.44, 0.44]) for (const v of [-0.44, 0.44]) ring(project(u, v), 3);
    } else if (travel) {
      const from = move(x0);
      const to = move(x1);
      const theta = Math.atan2(to.y - from.y, to.x - from.x);
      line({ x: to.x - 7 * Math.cos(theta - 0.53), y: to.y - 7 * Math.sin(theta - 0.53) }, to, {
        x: to.x - 7 * Math.cos(theta + 0.53),
        y: to.y - 7 * Math.sin(theta + 0.53),
      });
    }
    dot(marker, 4);
    ring(marker, locked ? 10 : 6);
    if (locked && !reduced && local < FAILURE_MARK_MS + 345) {
      const wave = (local - FAILURE_MARK_MS) / 345;
      ctx.globalAlpha = 0.85 * (1 - wave);
      ring(marker, 10 + 17 * wave);
      ctx.globalAlpha = 1;
    }
    const checkName = zh
      ? feedback
        ? '定位反馈'
        : travel
          ? profile.zh
          : '回零'
      : feedback
        ? 'Position feedback'
        : travel
          ? profile.en
          : 'Homing';
    targetLabel(
      locked ? (zh ? '未到位' : 'Off target') : checkName + (confirmed ? ' ✓' : ''),
      goal,
    );
  }
  ctx.restore();
  return { marker, phase, step: check?.checkCode ?? '' };
}
