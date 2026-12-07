// e2e/local-backup-medium-layout.spec.ts

import { expect, test } from '@playwright/test';

import { seedAuthSession } from './helpers/auth-session-seed';
import { installLocalRuntimeMocks } from './helpers/task09-local-runtime-mocks';

test('英文备份设置在中等视口不造成页面横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.addInitScript(() => localStorage.setItem('ui-language', 'en'));
  await seedAuthSession(page, 'ENGINEER');
  await installLocalRuntimeMocks(page);
  await page.goto('/local-backup');
  const descriptions = page.locator('.ant-descriptions-bordered').first();
  await expect(descriptions).toBeVisible();
  const bounds = await descriptions.evaluate((element) => ({
    viewport: document.documentElement.clientWidth,
    pageWidth: document.documentElement.scrollWidth,
    right: element.getBoundingClientRect().right,
    tableRight: element.querySelector('table')!.getBoundingClientRect().right,
  }));
  expect(bounds.pageWidth).toBeLessThanOrEqual(bounds.viewport);
  expect(bounds.tableRight).toBeLessThanOrEqual(bounds.right + 1);
});
