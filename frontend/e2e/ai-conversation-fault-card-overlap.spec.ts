// e2e/ai-conversation-fault-card-overlap.spec.ts

import { expect, type Page, test } from '@playwright/test';

import { buildParts, createMockState, installGraphQLMock } from './helpers/ai-conversation-mocks';
import { seedAuthSession } from './helpers/auth-session-seed';

test.use({ deviceScaleFactor: 1 });

const LONG_ZH =
  '激光定位信号持续偏离设定位置，需要先核对定位环偏移方向并观察反馈。然后检查安装是否松动、连接端口是否可靠，记录校正前后信号的变化，准备交由工程师复核再恢复运行。';
const LONG_EN =
  'The positioning signal remains offset from the nominal response. Check the mounting alignment and review the diagnostic history before recording a new baseline.';

async function openFault(
  page: Page,
  {
    width = 390,
    part = 'positioning_laser',
    lang = 'zh-CN',
    answer = LONG_ZH,
    reducedMotion = false,
    compactStage = false,
  }: {
    width?: number;
    part?: string;
    lang?: 'zh-CN' | 'en';
    answer?: string;
    reducedMotion?: boolean;
    compactStage?: boolean;
  } = {},
) {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
  await seedAuthSession(page, 'ENGINEER');
  await page.addInitScript((language) => {
    localStorage.setItem('ui-language', language);
    // 捕获实际绘画命令，不用另一套投影公式或人为移动 DOM。
    type Point = [number, number];
    const paths = new WeakMap<CanvasRenderingContext2D, Point[]>();
    const faces = new WeakMap<
      CanvasRenderingContext2D,
      Array<{ color: string; points: Point[] }>
    >();
    const context = CanvasRenderingContext2D.prototype;
    const { arc, beginPath, bezierCurveTo, clearRect, lineTo, moveTo, stroke } = context;
    context.clearRect = function (...args) {
      faces.set(this, []);
      this.canvas.dataset.issue25TestPaintedWidth = String(args[2]);
      clearRect.apply(this, args);
    };
    context.beginPath = function () {
      paths.set(this, []);
      beginPath.call(this);
    };
    context.moveTo = function (...args) {
      paths.get(this)?.push(args);
      moveTo.apply(this, args);
    };
    context.lineTo = function (...args) {
      paths.get(this)?.push(args);
      lineTo.apply(this, args);
    };
    context.stroke = function (...args: [] | [Path2D]) {
      const points = paths.get(this);
      if (points?.length === 4 && this.globalAlpha === 1 && typeof this.strokeStyle === 'string') {
        faces.get(this)?.push({ color: this.strokeStyle, points });
      }
      Reflect.apply(stroke, this, args);
    };
    context.arc = function (...args) {
      if (args[2] === 18) {
        this.canvas.dataset.issue25TestMarker = JSON.stringify(args.slice(0, 3));
        // 已锁定面与定位环共用故障描边色；收集实际画出的部件和支架四边形。
        const targetFaces =
          faces.get(this)?.filter(({ color }) => color === this.strokeStyle) ?? [];
        this.canvas.dataset.issue25TestPart = JSON.stringify(
          targetFaces.map(({ points }) => points),
        );
      }
      arc.apply(this, args);
    };
    context.bezierCurveTo = function (...args) {
      if (this.getLineDash().join() === '4,5') {
        this.canvas.dataset.issue25TestEndpoint = JSON.stringify(args.slice(4));
      }
      bezierCurveTo.apply(this, args);
    };
  }, lang);
  const state = createMockState();
  state.statusQueue = [
    {
      status: 'SUCCEEDED',
      answerText: answer,
      visualization: {
        sceneId: 'LITHO_WORKFLOW_V1',
        stage: 2,
        parts: buildParts('NORMAL', { [part]: 'WARNING' }),
      },
    },
  ];
  await installGraphQLMock(page, state);
  await page.goto('/engineer/ai');
  if (compactStage) {
    // 历史反例可用舞台约 345px 高；固定其布局输入，不改投影、响应或卡片。
    await page.addStyleTag({ content: '.ai-scene-canvas { flex: 0 0 345px; }' });
  }
  await page
    .getByRole('textbox', { name: lang === 'en' ? 'AI question' : 'AI 提问', exact: true })
    .fill('定位信号异常 / Positioning signal');
  await page
    .getByRole('button', { name: lang === 'en' ? 'Send' : '发送问题', exact: true })
    .click();
  const card = page.locator('.ai-fault-card');
  await expect(card).toHaveAttribute('data-locked', 'true', { timeout: 15_000 });
  await expect(card.locator('span')).toHaveText(
    answer.length > 80 ? answer.slice(0, 80) + '…' : answer,
  );
  const canvas = page.locator('.ai-scene-canvas canvas');
  await canvas.scrollIntoViewIfNeeded();
  await card.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  return canvas;
}

async function probe(page: Page) {
  return page.locator('.ai-scene-canvas canvas').evaluate((canvas: HTMLCanvasElement) => {
    const card = canvas.parentElement?.querySelector('.ai-fault-card');
    const ringRaw = canvas.dataset.issue25TestMarker;
    const endpointRaw = canvas.dataset.issue25TestEndpoint;
    const partRaw = canvas.dataset.issue25TestPart;
    if (!card || !ringRaw || !endpointRaw || !partRaw)
      throw new Error('缺少卡片、定位环或连线的绘制数据');
    const stage = canvas.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    const [x, y, radius] = JSON.parse(ringRaw) as [number, number, number];
    const [endX, endY] = JSON.parse(endpointRaw) as [number, number];
    const left = rect.left - stage.left;
    const top = rect.top - stage.top;
    const right = rect.right - stage.left;
    const bottom = rect.bottom - stage.top;
    const dx = Math.max(left - x, 0, x - right);
    const dy = Math.max(top - y, 0, y - bottom);
    return {
      card: { left, top, right, bottom, width: rect.width, height: rect.height },
      ring: { x, y, radius },
      partFaces: JSON.parse(partRaw) as Array<Array<[number, number]>>,
      endpoint: { x: endX, y: endY },
      clearance: Math.hypot(dx, dy) - radius,
      angle: Number(canvas.dataset.cameraAngle),
      zoom: Number(canvas.dataset.cameraZoom),
      width: stage.width,
      paintedWidth: Number(canvas.dataset.issue25TestPaintedWidth),
      height: stage.height,
    };
  });
}

function expectClear(result: Awaited<ReturnType<typeof probe>>) {
  const { card, ring, endpoint, width, height } = result;
  expect(result.clearance, JSON.stringify(result)).toBeGreaterThanOrEqual(0);
  expect(card.left).toBeGreaterThanOrEqual(-0.5);
  expect(card.top).toBeGreaterThanOrEqual(-0.5);
  expect(card.right).toBeLessThanOrEqual(width + 0.5);
  expect(card.bottom).toBeLessThanOrEqual(height + 0.5);

  expect(result.partFaces.length).toBeGreaterThan(0);
  for (const points of result.partFaces) {
    expect(
      card.right <= Math.min(...points.map(([x]) => x)) + 0.5 ||
        card.left >= Math.max(...points.map(([x]) => x)) - 0.5 ||
        card.bottom <= Math.min(...points.map(([, y]) => y)) + 0.5 ||
        card.top >= Math.max(...points.map(([, y]) => y)) - 0.5,
      '故障卡不遮挡部件或所属支架的屏幕投影',
    ).toBe(true);
  }

  // 断言实际画出的线贴在朝向定位环的那条卡边，而不只是落在画布里。
  if (ring.x <= card.left) expect(endpoint.x).toBeCloseTo(card.left, 0);
  else if (ring.x >= card.right) expect(endpoint.x).toBeCloseTo(card.right, 0);
  else if (ring.y < (card.top + card.bottom) / 2) expect(endpoint.y).toBeCloseTo(card.top, 0);
  else expect(endpoint.y).toBeCloseTo(card.bottom, 0);
  expect(endpoint.x).toBeGreaterThanOrEqual(card.left - 0.5);
  expect(endpoint.x).toBeLessThanOrEqual(card.right + 0.5);
  expect(endpoint.y).toBeGreaterThanOrEqual(card.top - 0.5);
  expect(endpoint.y).toBeLessThanOrEqual(card.bottom + 0.5);
}

test('Issue #25：390×844 中文长回答不遮挡激光定位环', async ({ page }, testInfo) => {
  await openFault(page, { compactStage: true });
  const result = await probe(page);
  await testInfo.attach('baseline-or-candidate-geometry', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
  expect(result.card.height).toBeGreaterThan(110);
  expectClear(result);
});

for (const entry of [
  { name: '320×844 中文长回答', width: 320 },
  {
    name: '390×844 英文长回答（减少动态）',
    lang: 'en' as const,
    answer: LONG_EN,
    reducedMotion: true,
  },
  { name: '390×844 投影镜头长回答', part: 'projection_lens' },
  { name: '390×844 默认舞台中文长回答', defaultStage: true },
  { name: '390×844 中文短回答保留 V44 右上', answer: '检查定位信号。', preferred: true },
]) {
  test(entry.name, async ({ page }) => {
    await openFault(page, { ...entry, compactStage: !entry.defaultStage });
    const result = await probe(page);
    expectClear(result);
    if (entry.preferred) {
      expect(result.card.top).toBeCloseTo(10, 0);
      expect(result.width - result.card.right).toBeCloseTo(9, 0);
    }
  });
}

test('缩放、旋转和跨断点 resize 后重新计算短卡与引线', async ({ page }) => {
  const canvas = await openFault(page, { compactStage: true, reducedMotion: true });
  const start = await probe(page);
  expectClear(start);
  await canvas.press('ArrowRight');
  await canvas.press('Equal');
  await expect.poll(async () => (await probe(page)).angle).toBeGreaterThan(start.angle);
  await expect.poll(async () => (await probe(page)).zoom).toBeGreaterThan(start.zoom);
  const moved = await probe(page);
  expect(moved.ring).not.toEqual(start.ring);
  expectClear(moved);
  await page.setViewportSize({ width: 700, height: 844 });
  // DOM 先改变尺寸，ResizeObserver 再安排画布下一帧；只读取和新 DOM 同宽的绘制。
  await expect.poll(async () => (await probe(page)).paintedWidth).toBeGreaterThan(start.width);
  const wide = await probe(page);
  expect(wide.paintedWidth).toBeCloseTo(wide.width, 0);
  expect(wide.card.width).toBeCloseTo(226, 0);
  expectClear(wide);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await probe(page)).paintedWidth).toBeCloseTo(start.width, 0);
  const narrow = await probe(page);
  expect(narrow.card.width).toBeCloseTo(186, 0);
  expectClear(narrow);
});
