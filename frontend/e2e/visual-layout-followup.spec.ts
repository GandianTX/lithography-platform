// e2e/visual-layout-followup.spec.ts

import { expect, test } from '@playwright/test';

import { seedAuthSession } from './helpers/auth-session-seed';
import { handleSessionBootstrapOperation } from './helpers/my-session-identity-mocks';

const longText = '超长连续文本'.repeat(12);
const row = {
  id: 1,
  requestNo: `RR202611210001${longText}`,
  customerNickname: `陈女士${longText}`,
  customerCompanyName: `星河精密制造${longText}`,
  equipmentModel: { id: 47, modelCode: 'LITHO-200', modelName: '光刻机 200 型' },
  errorCode: `E-STAGE-201${longText}`,
  createdAt: '2026-11-21T08:30:00.000Z',
  isAccepted: true,
  acceptedAt: '2026-11-21T08:40:00.000Z',
  latestResolutionStatus: 'RESOLVED',
  acceptanceViewStatus: 'MINE',
  acceptedEngineerNickname: '林工程师',
};
const record = {
  id: 7801,
  sourceType: 'HISTORICAL_CASE',
  repairRequestId: 1,
  title: `曝光异常维修记录${longText}`,
  status: 'DRAFT',
  currentVersionNo: 1,
  maintenanceDate: '2026-11-20',
  updatedAt: '2026-11-21T08:30:00.000Z',
  publishedDocumentId: null,
  syncStatus: { status: 'NOT_NEEDED', message: null, conflictId: null, canResolveConflict: false },
};

test.beforeEach(async ({ page }) => {
  await page.route('**/graphql', async (route) => {
    const { operationName = '' } = route.request().postDataJSON() as { operationName?: string };
    if (await handleSessionBootstrapOperation(page, route, operationName)) return;
    const list = (items: unknown[]) => ({ items, total: items.length, page: 1, pageSize: 10 });
    const data: Record<string, unknown> = {
      EngineerRepairRequests: { engineerRepairRequests: list([row]) },
      EquipmentModels: { equipmentModels: [row.equipmentModel] },
      MyMaintenanceRecordList: { myMaintenanceRecordList: list([record]) },
      MyMaintenanceReports: { myMaintenanceReports: list([record]) },
    };
    if (!(operationName in data)) {
      await route.fulfill({
        status: 200,
        json: { errors: [{ message: `Unexpected ${operationName}` }] },
      });
      return;
    }
    await route.fulfill({ json: { data: data[operationName] } });
  });
  await seedAuthSession(page, 'ENGINEER', { engineerOrganizationId: 910003 });
});

for (const language of ['zh-CN', 'en'] as const) {
  test(`长工单在 ${language} 窄屏不会挤出状态标签`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((value) => localStorage.setItem('ui-language', value), language);
    await page.goto('/engineer');
    const header = page.locator('.data-card-header').filter({ hasText: row.requestNo });
    await expect(header).toBeVisible();
    const bounds = await header.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const extra = element.querySelector('.data-card-extra')!.getBoundingClientRect();
      return {
        right: rect.right,
        extraRight: extra.right,
        viewport: document.documentElement.clientWidth,
        pageWidth: document.documentElement.scrollWidth,
      };
    });
    expect(bounds.extraRight).toBeLessThanOrEqual(bounds.right + 1);
    expect(bounds.pageWidth).toBeLessThanOrEqual(bounds.viewport);
  });

  test(`维修申请 ${language} 窄屏全部范围可见并可选择`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((value) => localStorage.setItem('ui-language', value), language);
    await page.goto('/engineer/repair-requests');
    const scope = page.locator('.engineer-repair-scope');
    const last = scope.getByText(language === 'en' ? 'Accepted by others' : '他人已接单', {
      exact: true,
    });
    await expect(last).toBeVisible();
    const bounds = await last.evaluate((element) => {
      const item = element.getBoundingClientRect();
      const outer = element.closest('.engineer-repair-scope')!.getBoundingClientRect();
      return { right: item.right, outerRight: outer.right };
    });
    expect(bounds.right).toBeLessThanOrEqual(bounds.outerRight + 1);
    await last.click();
    await expect(last.locator('..')).toHaveClass(/ant-segmented-item-selected/);
  });
}

for (const language of ['zh-CN', 'en'] as const) {
  test(`资料记录 ${language} 桌面操作列完整显示并按查看、导出、续填排列`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((value) => localStorage.setItem('ui-language', value), language);
    await page.goto('/engineer/records');
    const actions = page.locator('.my-records-row-actions');
    await expect(actions).toBeVisible();
    const buttons = actions.getByRole('button');
    await expect(buttons).toHaveText(
      language === 'en'
        ? ['View record', 'Export record package', 'Continue editing']
        : ['查看记录', '导出记录包', '继续填写'],
    );
    const bounds = await actions.evaluate((element) => {
      const clip = element.closest('.ant-table-content')!.getBoundingClientRect();
      return Array.from(element.querySelectorAll('button')).map((button) => ({
        right: button.getBoundingClientRect().right,
        clipRight: clip.right,
      }));
    });
    for (const button of bounds) expect(button.right).toBeLessThanOrEqual(button.clipRight + 1);
  });
}

for (const language of ['zh-CN', 'en'] as const) {
  test(`历史维修记录 ${language} 桌面导出操作同排完整显示`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((value) => localStorage.setItem('ui-language', value), language);
    await page.goto('/engineer/maintenance-records');
    const row = page.locator('.ant-table-tbody tr').filter({ hasText: record.title });
    await expect(row).toBeVisible();
    const buttons = row.getByRole('button');
    await expect(buttons).toHaveCount(3);
    const bounds = await buttons.evaluateAll((elements) =>
      elements.map((button) => {
        const rect = button.getBoundingClientRect();
        const table = button.closest('.ant-table-content')!.getBoundingClientRect();
        return { top: rect.top, right: rect.right, tableRight: table.right };
      }),
    );
    for (const button of bounds) {
      expect(Math.abs(button.top - bounds[0].top)).toBeLessThanOrEqual(1);
      expect(button.right).toBeLessThanOrEqual(button.tableRight + 1);
    }
  });
}

test('历史维修记录窄屏只在表格内部横向滚动', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/engineer/maintenance-records');
  const table = page.locator('.ant-table-content');
  await expect(table.getByText(record.title)).toBeVisible();
  const bounds = await table.evaluate((element) => {
    const before = element.scrollLeft;
    element.scrollLeft = element.scrollWidth;
    return {
      before,
      after: element.scrollLeft,
      pageWidth: document.documentElement.scrollWidth,
      viewport: document.documentElement.clientWidth,
    };
  });
  expect(bounds.pageWidth).toBeLessThanOrEqual(bounds.viewport);
  expect(bounds.after).toBeGreaterThan(bounds.before);
  await expect(table.getByRole('button', { name: '导出 PDF' })).toBeVisible();
});

test('窄屏折叠侧栏的展开按钮居中', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/engineer');
  const sidebar = page.locator('.app-sidebar--collapsed');
  const button = sidebar.getByRole('button', { name: '展开导航' });
  await expect(button).toBeVisible();
  const [sidebarBox, buttonBox] = await Promise.all([sidebar.boundingBox(), button.boundingBox()]);
  expect(
    Math.abs(sidebarBox!.x + sidebarBox!.width / 2 - buttonBox!.x - buttonBox!.width / 2),
  ).toBeLessThan(1);
});
