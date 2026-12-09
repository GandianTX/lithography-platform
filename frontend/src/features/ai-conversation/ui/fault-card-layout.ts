// src/features/ai-conversation/ui/fault-card-layout.ts

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Rect = Point & Size;

const SAFE_GAP = 4;
const STAGE_INSET = 4;
const CORNER_INSET = 12;

function intersectionArea(a: Rect, b: Rect): number {
  return (
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  );
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

/** 保持 V44 右上首选；冲突时在可用舞台里找离首选最近的避让位置。 */
export function placeFaultCard(
  preferred: Rect,
  stage: Size,
  marker: Point & { radius: number },
  partOutline: readonly Point[],
): Rect {
  const ring = {
    x: marker.x - marker.radius - SAFE_GAP,
    y: marker.y - marker.radius - SAFE_GAP,
    width: (marker.radius + SAFE_GAP) * 2,
    height: (marker.radius + SAFE_GAP) * 2,
  };
  const minX = Math.min(ring.x, ...partOutline.map(({ x }) => x - SAFE_GAP));
  const minY = Math.min(ring.y, ...partOutline.map(({ y }) => y - SAFE_GAP));
  const maxX = Math.max(ring.x + ring.width, ...partOutline.map(({ x }) => x + SAFE_GAP));
  const maxY = Math.max(ring.y + ring.height, ...partOutline.map(({ y }) => y + SAFE_GAP));
  const target = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  if (intersectionArea(preferred, target) === 0) return preferred;

  const { width, height } = preferred;
  const insetX = Math.min(STAGE_INSET, Math.max(0, (stage.width - width) / 2));
  const insetY = Math.min(STAGE_INSET, Math.max(0, (stage.height - height) / 2));
  const candidates = [
    { x: preferred.x, y: minY - height },
    { x: minX - width, y: preferred.y },
    { x: maxX, y: preferred.y },
    { x: preferred.x, y: maxY },
  ].map(({ x, y }) => ({
    x: clamp(x, insetX, stage.width - width - insetX),
    y: clamp(y, insetY, stage.height - height - insetY),
    width,
    height,
  }));

  // 极小舞台可能没有完全空闲的位置；此时优先保住定位环，再最小化其余遮挡。
  const distance = ({ x, y }: Point) => (x - preferred.x) ** 2 + (y - preferred.y) ** 2;
  return candidates.reduce((best, next) => {
    const bestOverlap = intersectionArea(best, target);
    const nextOverlap = intersectionArea(next, target);
    const ringDelta = intersectionArea(next, ring) - intersectionArea(best, ring);
    return (ringDelta || nextOverlap - bestOverlap || distance(next) - distance(best)) < 0
      ? next
      : best;
  });
}

export type FaultCardConnection = Point & { side: 'left' | 'right' | 'top' | 'bottom' };

export function connectFaultCard(card: Rect, marker: Point): FaultCardConnection {
  const right = card.x + card.width;
  const bottom = card.y + card.height;
  if (marker.x <= card.x || marker.x >= right) {
    const inset = Math.min(CORNER_INSET, card.height / 2);
    const fromLeft = marker.x <= card.x;
    return {
      x: fromLeft ? card.x : right,
      y: clamp(marker.y, card.y + inset, bottom - inset),
      side: fromLeft ? 'left' : 'right',
    };
  }

  const inset = Math.min(CORNER_INSET, card.width / 2);
  const fromTop = marker.y <= card.y + card.height / 2;
  return {
    x: clamp(marker.x, card.x + inset, right - inset),
    y: fromTop ? card.y : bottom,
    side: fromTop ? 'top' : 'bottom',
  };
}
