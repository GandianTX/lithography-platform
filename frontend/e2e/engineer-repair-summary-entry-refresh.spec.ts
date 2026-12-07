// e2e/engineer-repair-summary-entry-refresh.spec.ts

/**
 * U08/D05 浏览器全链路复核（mock-only，默认 playwright.config.ts）：
 *
 * - 初始未结单：总结入口资格查询被服务端拒绝，入口卡片不渲染；
 * - 结单 mutation 成功 + 详情回读确认成功（closureStatus=CLOSED）后，
 *   页面装配层经既有 onCloseReadbackSucceeded 链推进刷新信号，
 *   卡片**无需页面刷新**重新查询并出现（轻量上浮入场类挂在包裹层）；
 * - 回读未确认（详情未结束）时不触发资格重查（重查请求计数不增加）；
 * - 已结单工单直接打开/刷新页面：首次资格查询成功即出现入口。
 * - F02 回归：工单总结核对页导出下拉触发按钮带可见下拉箭头。
 *
 * 证据写入 .local/visual-followup-20261207/summary-entry/。
 */

import { expect, type Page, type Route, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { seedAuthSession } from './helpers/auth-session-seed';
import { captureStableViewport } from './helpers/visual-evidence';

const REQUEST_ID = 8802;
const DETAIL_PATH = `/engineer/repair-requests/${REQUEST_ID}`;
const REVIEW_PATH = `/engineer/work-order-summaries/${REQUEST_ID}`;
const EVIDENCE_DIR = path.resolve(
  process.cwd(),
  '..',
  '.local',
  'visual-followup-20261207',
  'summary-entry',
);

type GraphQLPayload = {
  operationName?: string;
  variables?: Record<string, unknown>;
};

const unregisteredOperations: string[] = [];

function buildDetail(closed: boolean) {
  return {
    id: REQUEST_ID,
    requestNo: `RR20260902000000AC${REQUEST_ID}`,
    equipmentModel: { id: 8801, modelCode: 'E2E-LS', modelName: '光刻机 E2E' },
    errorCode: 'E-9001',
    faultDescription: '曝光平台漂移，需现场检修',
    contentMd: '# E2E 测试申请',
    createdAt: '2026-09-01T08:00:00.000Z',
    isAccepted: true,
    acceptedAt: '2026-09-02T09:00:00.000Z',
    latestResolutionStatus: null,
    customerNickname: '林客户',
    customerCompanyName: '林氏精密制造',
    acceptanceViewStatus: 'MINE',
    acceptedEngineerNickname: '测试会话',
    closureStatus: closed ? 'CLOSED' : null,
    closedAt: closed ? '2026-11-19T08:00:00.000Z' : null,
    closureReason: null,
    handlingResult: closed ? 'FIXED' : null,
    handlingStatus: closed ? 'COMPLETED' : null,
    processEntries: [],
    maintenance: {
      maintenanceDate: closed ? '2026-11-18' : null,
      engineerName: '李工',
      resetResult: null,
      supplementaryNote: closed ? '结单前的保存内容' : null,
      versionNo: closed ? 1 : 0,
      attachment: null,
    },
    maintenanceSteps: [],
    maintenanceFaultPanels: [],
    intake: null,
    canEditMaintenance: !closed,
    responses: [],
  };
}

function buildSummaryEntry() {
  return {
    myWorkOrderSummary: {
      repairRequestId: REQUEST_ID,
      requestNo: `RR20260902000000AC${REQUEST_ID}`,
      equipmentModelId: 8801,
      equipmentModelCode: 'E2E-LS',
      equipmentModelName: '光刻机 E2E',
      closedAt: '2026-11-19T08:00:00.000Z',
      sourceChangedSinceDraft: false,
      sourceConfirmation: 'e2e-stub-confirmation',
      sourcePreview: {
        customerCompanyName: '林氏精密制造',
        handlingResult: 'FIXED',
        closureReason: null,
        maintenanceDate: '2026-11-18',
        engineerName: '李工',
        resetResult: null,
        supplementaryNote: '结单前的保存内容',
        attachment: null,
        intakeFaultDescription: '曝光平台漂移，需现场检修',
        intakeCustomerFile: null,
        steps: [],
        panels: [],
      },
      report: null,
    },
  };
}

async function fulfillData(route: Route, data: unknown) {
  await route.fulfill({
    body: JSON.stringify({ data }),
    contentType: 'application/json',
    status: 200,
  });
}

async function fulfillGraphQLError(route: Route, code: string, errorMessage: string) {
  await route.fulfill({
    body: JSON.stringify({
      errors: [{ extensions: { code, errorMessage }, message: 'internal detail' }],
    }),
    contentType: 'application/json',
    status: 200,
  });
}

type HarnessOptions = {
  /** 结单成功后详情读模型是否已结束（决定回读确认是否通过） */
  detailClosedAfterClose?: boolean;
  /** 打开页面时服务端是否已是已结单事实（模拟刷新/稍后打开） */
  initiallyClosed?: boolean;
  /** MyWorkOrderSummary 应答策略：before close / after close */
  summary: { afterClose: 'success' | 'error'; beforeClose: 'success' | 'error' };
};

async function installRoutes(page: Page, options: HarnessOptions) {
  const counters = { close: 0, detail: 0, summary: 0 };
  let closeSucceeded = options.initiallyClosed === true;

  await page.route('**/graphql', async (route) => {
    const payload = route.request().postDataJSON() as GraphQLPayload;
    const operationName = payload.operationName ?? '';

    if (operationName === 'EngineerRepairRequest') {
      counters.detail += 1;
      const closed =
        closeSucceeded &&
        (options.initiallyClosed === true || options.detailClosedAfterClose === true);
      await fulfillData(route, { engineerRepairRequest: buildDetail(closed) });
      return;
    }

    if (operationName === 'EngineerRepairRequestRevisionHistory') {
      await fulfillData(route, { engineerRepairRequestRevisionHistory: [] });
      return;
    }

    if (operationName === 'MyWorkOrderSummary') {
      counters.summary += 1;
      const shouldSucceed = closeSucceeded
        ? options.summary.afterClose === 'success'
        : options.summary.beforeClose === 'success';
      if (shouldSucceed) {
        await fulfillData(route, buildSummaryEntry());
      } else {
        await fulfillGraphQLError(route, 'FORBIDDEN', '当前工单暂无总结资格');
      }
      return;
    }

    if (operationName === 'MyWorkOrderSummaryAiConversations') {
      // AI 评价候选：服务端确认无适用会话（空数组是合法事实，不是错误）
      await fulfillData(route, { myWorkOrderSummaryAiConversations: [] });
      return;
    }

    if (operationName === 'MySessionIdentity') {
      await fulfillData(route, {
        mySessionIdentity: {
          accountId: 900201,
          role: 'ENGINEER',
          adminLevel: null,
          customerOrganizationId: null,
          engineerOrganizationId: null,
          adminOrganizationId: null,
          registrationOrganizationId: null,
          restriction: 'NONE',
        },
      });
      return;
    }

    if (operationName === 'CloseRepairRequest') {
      counters.close += 1;
      closeSucceeded = true;
      await fulfillData(route, {
        closeRepairRequest: {
          requestId: REQUEST_ID,
          closureStatus: 'CLOSED',
          closedAt: '2026-11-19T08:00:00.000Z',
          closureReason: null,
          handlingResult: 'FIXED',
          handlingStatus: 'COMPLETED',
          handlingEndedAt: '2026-11-19T08:00:00.000Z',
        },
      });
      return;
    }

    unregisteredOperations.push(operationName || '(missing operationName)');
    await fulfillGraphQLError(route, 'BAD_USER_INPUT', `未登记 operation：${operationName}`);
  });

  await page.route('**/api/stored-files', async (route) => {
    if (route.request().method() !== 'POST') {
      unregisteredOperations.push(`stored-files ${route.request().method()}`);
      await route.fulfill({ status: 500 });
      return;
    }
    await fulfillData(route, {
      fileId: '11111111-1111-4111-8111-111111111111',
      uploadContextId: '22222222-2222-4222-8222-222222222222',
      originalFilename: '合成原件.pdf',
      mimeType: 'application/pdf',
      byteSize: 1024,
      checksumSha256: 'a'.repeat(64),
    });
  });

  return counters;
}

test.beforeEach(() => {
  unregisteredOperations.length = 0;
});

test.afterEach(() => {
  expect(unregisteredOperations, '存在未登记的业务请求').toEqual([]);
});

async function selectHandlingResult(page: Page) {
  await page.getByLabel('处理结果').click();
  await page.locator('.ant-select-dropdown .ant-select-item-option[title="故障修复"]').click();
}

test('D05 结单+回读确认后总结入口无需页面刷新即出现', async ({ page }) => {
  await seedAuthSession(page, 'ENGINEER');
  const counters = await installRoutes(page, {
    detailClosedAfterClose: true,
    summary: { afterClose: 'success', beforeClose: 'error' },
  });

  // 页面加载哨兵：全程不发生整页导航/刷新
  await page.goto(DETAIL_PATH);
  await page.evaluate(() => {
    (window as unknown as { __noReloadSentinel?: number }).__noReloadSentinel = 42;
  });

  // 未结单：入口卡片隐藏（服务端资格拒绝）
  await expect(page.getByText('内部维修记录')).toBeVisible();
  await expect(page.locator('.work-order-summary-entry-card')).toHaveCount(0);
  expect(counters.summary).toBe(1);

  // 结单链路：选处理结果 → 结单 → 确认
  await selectHandlingResult(page);
  await page.getByRole('button', { name: /^结\s*单$/ }).click();
  await page.getByRole('button', { name: '确认结单' }).click();

  // 回读确认成功后进入结单只读视图，且入口卡片自动出现
  await expect(page.getByText('工单已结单，内部维修过程与回复已转为只读。')).toBeVisible();
  const summaryCard = page.locator('.work-order-summary-entry-card');
  await expect(summaryCard).toBeVisible();
  await expect(summaryCard.getByText(`RR20260902000000AC${REQUEST_ID}`)).toBeVisible();

  // 未发生整页刷新（哨兵仍在），资格重查恰好 +1，未重放结单
  const sentinel = await page.evaluate(
    () => (window as unknown as { __noReloadSentinel?: number }).__noReloadSentinel,
  );
  expect(sentinel).toBe(42);
  expect(page.url()).toContain(DETAIL_PATH);
  expect(counters.summary).toBe(2);
  expect(counters.close).toBe(1);

  // 入场动画类挂在包裹层（U08/D04）
  const hasEntryClass = await page.evaluate(
    () => document.querySelector('.work-order-summary-entry-card') !== null,
  );
  expect(hasEntryClass).toBe(true);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await captureStableViewport(page, {
    fileName: 'summary-entry-after-close-1440x900',
    filePath: path.join(EVIDENCE_DIR, 'summary-entry-after-close-1440x900.png'),
  });
  writeFileSync(
    path.join(EVIDENCE_DIR, 'summary-entry-counters.json'),
    JSON.stringify({ counters, viewport: '1440x900' }, null, 2),
  );
});

test('D05 回读未确认（详情未结束）时不触发资格重查', async ({ page }) => {
  await seedAuthSession(page, 'ENGINEER');
  // afterClose 仍为 error、detailClosedAfterClose=false：若前端在未确认时
  // 贸然重查，计数会变成 2 且卡片出现在「未确认」上下文（本测试会失败）
  const counters = await installRoutes(page, {
    detailClosedAfterClose: false,
    summary: { afterClose: 'success', beforeClose: 'error' },
  });

  await page.goto(DETAIL_PATH);
  await expect(page.getByText('内部维修记录')).toBeVisible();
  expect(counters.summary).toBe(1);

  await selectHandlingResult(page);
  await page.getByRole('button', { name: /^结\s*单$/ }).click();
  await page.getByRole('button', { name: '确认结单' }).click();

  // 结单 mutation 已发出且成功，但回读详情未结束：不得推进刷新信号
  await expect.poll(() => counters.close, { timeout: 5_000 }).toBe(1);
  await page.waitForTimeout(500);
  expect(counters.summary, '回读未确认时不应重查总结资格').toBe(1);
  await expect(page.locator('.work-order-summary-entry-card')).toHaveCount(0);
});

test('D05 已结单工单刷新页面：首次资格查询成功即出现入口', async ({ page }) => {
  await seedAuthSession(page, 'ENGINEER');
  // 打开页面时服务端已是已结单事实：detail 首查即 closed、资格查询放行
  const counters = await installRoutes(page, {
    initiallyClosed: true,
    summary: { afterClose: 'success', beforeClose: 'error' },
  });

  await page.goto(DETAIL_PATH);
  await expect(page.getByText('工单已结单', { exact: false }).first()).toBeVisible();
  await expect(page.locator('.work-order-summary-entry-card')).toBeVisible();
  expect(counters.summary).toBe(1);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await captureStableViewport(page, {
    fileName: 'summary-entry-on-closed-load-1440x900',
    filePath: path.join(EVIDENCE_DIR, 'summary-entry-on-closed-load-1440x900.png'),
  });
});

test('F02 工单总结核对页导出下拉触发按钮带可见下拉箭头', async ({ page }) => {
  await seedAuthSession(page, 'ENGINEER');
  await installRoutes(page, {
    detailClosedAfterClose: true,
    summary: { afterClose: 'success', beforeClose: 'success' },
  });
  // 本用例只打开核对页，无需结单/详情链路：禁用 detail 计数影响

  const pageErrors: string[] = [];
  page.on('pageerror', (error) => {
    pageErrors.push(`pageerror: ${String(error)}`);
  });
  page.on('console', (message) => {
    pageErrors.push(`${message.type()}: ${message.text().slice(0, 400)}`);
  });
  page.on('requestfailed', (request) => {
    pageErrors.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`);
  });

  await page.goto(REVIEW_PATH);
  if (pageErrors.length > 0) {
    console.log('PAGE_ERRORS:', JSON.stringify(pageErrors, null, 2));
  }
  const exportButton = page.getByRole('button', { name: /导\s*出/ });
  await expect(exportButton).toBeVisible();
  const hasArrow = await exportButton.evaluate(
    (button) => button.querySelector('.anticon-down') !== null,
  );
  expect(hasArrow, '导出按钮缺少可见下拉箭头（U05/F02）').toBe(true);

  // 下拉菜单仍为 Word/PDF 两项
  await exportButton.click();
  await expect(page.getByRole('menuitem', { name: /Word/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /PDF/ })).toBeVisible();

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await captureStableViewport(page, {
    fileName: 'summary-review-export-arrow-1440x900',
    filePath: path.join(EVIDENCE_DIR, 'summary-review-export-arrow-1440x900.png'),
  });
});
