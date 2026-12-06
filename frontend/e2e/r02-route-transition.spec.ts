import { expect, test } from '@playwright/test';

import { seedAuthSession } from './helpers/auth-session-seed';

test('侧栏导航离场 160ms、背景停留 80ms，入场清除覆盖最晚 1150ms', async ({ page }) => {
  test.setTimeout(30_000);
  await page.route('**/graphql', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"data":{}}' });
  });
  await page.goto('/');
  await seedAuthSession(page, 'ENGINEER');
  await page.evaluate(() => {
    localStorage.setItem('ui-language', 'zh-CN');
    localStorage.setItem('font-scale', 'standard');
  });
  await page.goto('/engineer');

  const target = page.getByRole('link', { name: /账号设置/ }).first();
  await expect(target).toBeVisible();

  await page.evaluate(() => {
    type Sample = { t: number; state: string | null };
    const events: Sample[] = [];
    const start = performance.now();
    const main = document.querySelector('.app-main');
    const record = () =>
      events.push({
        t: Math.round(performance.now() - start),
        state: main?.getAttribute('data-route-transition') ?? null,
      });
    record();
    new MutationObserver(record).observe(main!, {
      attributes: true,
      attributeFilter: ['data-route-transition'],
    });
    (window as unknown as { __r02Samples: Sample[] }).__r02Samples = events;
  });

  await target.click();
  await page.waitForTimeout(1800);

  const samples = await page.evaluate(
    () =>
      (window as unknown as { __r02Samples: Array<{ t: number; state: string | null }> })
        .__r02Samples,
  );
  const leaving = samples.find((s) => s.state === 'leaving');
  const dwell = samples.find((s) => s.state === 'dwell');
  const enteringStart = samples.find((s) => s.state === 'entering');
  const enteringEnd = samples.find(
    (s, index) => s.state === null && index > samples.indexOf(enteringStart!),
  );
  expect(leaving, '应观察到 leaving 状态').toBeTruthy();
  expect(dwell, '应观察到 80ms 背景停留状态').toBeTruthy();
  expect(enteringStart, '应观察到 entering 状态').toBeTruthy();
  expect(enteringEnd, '应观察到入场清除事件').toBeTruthy();

  const leaveToDwell = dwell!.t - leaving!.t;
  const dwellToEnter = enteringStart!.t - dwell!.t;
  const enteringDuration = enteringEnd!.t - enteringStart!.t;
  console.log(
    `R02_TIMING leaveToDwell=${leaveToDwell}ms dwellToEnter=${dwellToEnter}ms enteringDuration=${enteringDuration}ms events=${samples.length}`,
  );
  expect(leaveToDwell).toBeGreaterThanOrEqual(150);
  expect(leaveToDwell).toBeLessThanOrEqual(220);
  expect(dwellToEnter).toBeGreaterThanOrEqual(60);
  expect(dwellToEnter).toBeLessThanOrEqual(110);
  expect(enteringDuration).toBeGreaterThanOrEqual(1140);
  expect(enteringDuration).toBeLessThanOrEqual(1250);
});
