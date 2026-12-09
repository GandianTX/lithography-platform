// src/features/ai-conversation/ui/fault-card-layout.spec.ts

import { describe, expect, it } from 'vitest';

import { connectFaultCard, placeFaultCard } from './fault-card-layout';

const stage = { width: 326, height: 345 };
const preferred = { x: 131, y: 10, width: 186, height: 124 };
const marker = { x: 236, y: 134, radius: 19 };

describe('故障卡避让', () => {
  it('右上没有投影冲突时保持首选位置', () => {
    expect(placeFaultCard({ ...preferred, height: 68 }, stage, marker, [])).toEqual({
      ...preferred,
      height: 68,
    });
  });

  it('选择更近的空位并保住故障件投影，即使定位环本身已避开', () => {
    const card = placeFaultCard(preferred, stage, { ...marker, y: 180 }, [{ x: 209, y: 120 }]);
    expect(card.y).toBe(10);
    expect(card.x + card.width).toBe(205);
    expect(connectFaultCard(card, marker)).toEqual({ x: 205, y: 122, side: 'right' });
  });

  it('舞台中无侧移空间时选择垂直避让', () => {
    const card = placeFaultCard(preferred, stage, { ...marker, x: 170, y: 116 }, []);
    expect(card.y).toBe(139);
    expect(connectFaultCard(card, { x: 170, y: 116 })).toEqual({ x: 170, y: 139, side: 'top' });
  });

  it('舞台过小时退化为有限坐标，且不把卡推出舞台', () => {
    const tight = { width: 186, height: 128 };
    const card = placeFaultCard(
      { ...preferred, x: 0, y: 2 },
      tight,
      { ...marker, x: 95, y: 64 },
      [],
    );
    expect(card).toEqual({ x: 0, y: 2, width: 186, height: 124 });
  });
});
