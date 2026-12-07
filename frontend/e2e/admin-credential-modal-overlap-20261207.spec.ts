// e2e/admin-credential-modal-overlap-20261207.spec.ts

/**
 * U01/C01/C04 浏览器复核（mock-only，默认 playwright.config.ts）：
 *
 * 二级管理员凭据弹窗「核对并填写原因」步骤在 1440×900 与 390×844 下，
 * 原因 TextArea 的字数计数（antd v6 悬挂式 .ant-input-data-count）与
 * Modal footer「确认重置」等按钮矩形无交叠（真实 getBoundingClientRect 测量，
 * 非像素猜测）；选择目标 / 校验错误 / 上一步 / 处理中路径不受本次样式修复影响。
 *
 * 证据写入 .local/visual-followup-20261207/（截图 + 测量 JSON），不随仓库提交。
 */

import { expect, type Page, type Route, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { seedAuthSession } from './helpers/auth-session-seed';
import { captureStableViewport } from './helpers/visual-evidence';

const EVIDENCE_DIR = path.resolve(
  process.cwd(),
  '..',
  '.local',
  'visual-followup-20261207',
  'admin-credential-modal',
);

type GraphQLPayload = {
  operationName?: string;
  variables?: Record<string, unknown>;
};

const unregisteredOperations: string[] = [];

const ADMIN_USER_ROW = {
  id: 910001,
  loginName: 'level2_admin_a',
  loginEmail: 'level2_a@example.com',
  nickname: '二级管理员甲',
  companyName: '林氏精密制造',
  contactEmail: 'contact-a@example.com',
  phone: '13800000001',
  role: 'ENGINEER',
  status: 'ACTIVE',
  createdAt: '2026-09-01T08:00:00.000Z',
  updatedAt: '2026-09-01T08:00:00.000Z',
};

const BOUND_LEVEL_TWO_ITEMS = [
  {
    accountId: 910002,
    accountDisabled: false,
    companyName: '林氏精密制造',
    companyStatus: 'ACTIVE',
    loginName: 'level2_admin_a',
    nickname: '二级管理员甲',
    organizationCode: 'ORG-900001',
    organizationId: 900001,
  },
  {
    accountId: 910003,
    accountDisabled: true,
    companyName: '林氏精密制造',
    companyStatus: 'ACTIVE',
    loginName: 'level2_admin_b',
    nickname: '二级管理员乙（停用）',
    organizationCode: 'ORG-900001',
    organizationId: 900001,
  },
];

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

async function installRoutes(page: Page) {
  await page.route('**/graphql', async (route) => {
    const payload = route.request().postDataJSON() as GraphQLPayload;
    const operationName = payload.operationName ?? '';

    if (operationName === 'MySessionIdentity') {
      await fulfillData(route, {
        mySessionIdentity: {
          accountId: 900201,
          role: 'SUPER_ADMIN',
          adminLevel: 1,
          adminOrganizationId: 900001,
          customerOrganizationId: null,
          engineerOrganizationId: null,
          registrationOrganizationId: null,
          restriction: 'NONE',
        },
      });
      return;
    }

    if (operationName === 'AdminUsers') {
      await fulfillData(route, {
        adminUsers: {
          items: [ADMIN_USER_ROW],
          total: 1,
          page: 1,
          pageSize: 20,
        },
      });
      return;
    }

    if (operationName === 'AdminBoundLevelTwoAdmins') {
      await fulfillData(route, {
        adminBoundLevelTwoAdmins: {
          items: BOUND_LEVEL_TWO_ITEMS,
          page: 1,
          pageSize: 20,
          total: BOUND_LEVEL_TWO_ITEMS.length,
        },
      });
      return;
    }

    unregisteredOperations.push(operationName || '(missing operationName)');
    await fulfillGraphQLError(route, 'BAD_USER_INPUT', `未登记 operation：${operationName}`);
  });
}

test.beforeEach(() => {
  unregisteredOperations.length = 0;
});

test.afterEach(() => {
  expect(unregisteredOperations, '存在未登记的业务请求').toEqual([]);
});

/** 打开凭据弹窗并进入「核对并填写原因」步骤 */
async function openConfirmingStep(page: Page) {
  await page.goto('/admin/users');
  await expect(page.getByRole('button', { name: '二级管理员凭据' })).toBeVisible();
  await page.getByRole('button', { name: '二级管理员凭据' }).click();

  // 选择目标步骤：候选表格就绪后选择第一个（未停用）候选
  await expect(page.getByText('林氏精密制造').first()).toBeVisible();
  await page
    .getByRole('button', { name: /^选\s*择$/ })
    .first()
    .click();

  // 核对步骤：原因 TextArea 与 footer「确认重置」出现
  await expect(page.getByText(/^重置原因/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^确\s*认\s*重\s*置$/ })).toBeVisible();
}

/**
 * 测量原因计数与弹窗 footer 全部按钮的矩形关系：
 * 计数悬挂在输入框下方，若 footer 按钮与其相交即为遮挡缺陷（U01）。
 */
async function measureCountVsFooter(page: Page) {
  return page.evaluate(() => {
    const count = document.querySelector('.ant-input-data-count');
    const footer = document.querySelector('.ant-modal-footer');

    if (!(count instanceof HTMLElement) || !(footer instanceof HTMLElement)) {
      return { countFound: false as const, footerFound: false as const };
    }

    const countRect = count.getBoundingClientRect();
    const buttonRects = Array.from(footer.querySelectorAll('button')).map((button) => {
      const rect = button.getBoundingClientRect();
      return {
        text: (button.textContent ?? '').trim(),
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        top: rect.top,
      };
    });

    const overlaps = buttonRects.filter(
      (rect) =>
        countRect.left < rect.right &&
        countRect.right > rect.left &&
        countRect.top < rect.bottom &&
        countRect.bottom > rect.top,
    );

    return {
      countFound: true as const,
      countRect: { bottom: countRect.bottom, top: countRect.top },
      footerFound: true as const,
      overlaps,
    };
  });
}

for (const viewport of [
  { height: 900, label: '1440x900', width: 1440 },
  { height: 844, label: '390x844', width: 390 },
]) {
  test(`C04 ${viewport.label}：凭据原因计数与 footer 按钮无交叠`, async ({ page }) => {
    await page.setViewportSize({ height: viewport.height, width: viewport.width });
    await seedAuthSession(page, 'SUPER_ADMIN', {
      adminLevel: 1,
      adminOrganizationId: 900001,
    });
    await installRoutes(page);

    await openConfirmingStep(page);

    // 计数元素真实存在且处于输入框下方悬挂位（修复前提）
    const measurement = await measureCountVsFooter(page);
    expect(measurement.countFound, '未找到字数计数元素').toBe(true);
    expect(measurement.footerFound, '未找到 Modal footer').toBe(true);

    // U01 核心断言：计数与任何 footer 按钮矩形无交叠
    expect(measurement.overlaps).toEqual([]);

    // 选择目标 → 核对 → 上一步往返不破坏布局（相邻区域自检）
    await page.getByRole('button', { name: /^上\s*一\s*步$/ }).click();
    await expect(
      page.locator('.ant-modal').getByText(BOUND_LEVEL_TWO_ITEMS[0].loginName),
    ).toBeVisible();
    await page
      .getByRole('button', { name: /^选\s*择$/ })
      .first()
      .click();
    await expect(page.getByRole('button', { name: /^确\s*认\s*重\s*置$/ })).toBeVisible();
    const reMeasurement = await measureCountVsFooter(page);
    expect(reMeasurement.overlaps).toEqual([]);

    // 截图 + 测量 JSON 证据
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await captureStableViewport(page, {
      fileName: `credential-confirming-${viewport.label}`,
      filePath: path.join(EVIDENCE_DIR, `credential-confirming-${viewport.label}.png`),
    });
    writeFileSync(
      path.join(EVIDENCE_DIR, `credential-measure-${viewport.label}.json`),
      JSON.stringify({ measurement: reMeasurement, viewport }, null, 2),
    );
  });
}

test('C04 空白原因拦截提交：校验错误区与 footer 不交叠', async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1440 });
  await seedAuthSession(page, 'SUPER_ADMIN', {
    adminLevel: 1,
    adminOrganizationId: 900001,
  });
  await installRoutes(page);

  await openConfirmingStep(page);

  // 空白原因直接确认：错误提示在弹窗内出现，不关闭弹窗
  await page.getByRole('button', { name: /^确\s*认\s*重\s*置$/ }).click();
  await expect(page.getByText('请填写重置原因。')).toBeVisible();

  // 错误 Alert 不与 footer 按钮相交（同口径测量）
  const alertOverlap = await page.evaluate(() => {
    const alert = document.querySelector('.ant-modal .ant-alert');
    const footer = document.querySelector('.ant-modal-footer');

    if (!(alert instanceof HTMLElement) || !(footer instanceof HTMLElement)) {
      return 'missing';
    }

    const alertRect = alert.getBoundingClientRect();
    return Array.from(footer.querySelectorAll('button')).some((button) => {
      const rect = button.getBoundingClientRect();
      return (
        alertRect.left < rect.right &&
        alertRect.right > rect.left &&
        alertRect.top < rect.bottom &&
        alertRect.bottom > rect.top
      );
    });
  });
  expect(alertOverlap).toBe(false);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await captureStableViewport(page, {
    fileName: 'credential-validation-error-1440x900',
    filePath: path.join(EVIDENCE_DIR, 'credential-validation-error-1440x900.png'),
  });
});
