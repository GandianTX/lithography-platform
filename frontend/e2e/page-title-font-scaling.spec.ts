// e2e/page-title-font-scaling.spec.ts

import { expect, type Page, test } from '@playwright/test';

import { installAdminDocumentKbGraphqlMocks } from './helpers/admin-document-kb-mocks';
import { seedAuthSession } from './helpers/auth-session-seed';
import { handleSessionBootstrapOperation } from './helpers/my-session-identity-mocks';
import { installReferenceLibraryMocks } from './helpers/reference-document-mocks';

const targets = [
  { name: '公共页头', path: '/engineer', role: 'ENGINEER', selector: '.page-title' },
  {
    name: '知识库',
    path: '/admin/document-database',
    role: 'SUPER_ADMIN',
    selector: '.page-header--kb .page-title',
  },
  {
    name: '资料库',
    path: '/reference-documents',
    role: 'ENGINEER',
    selector: '.page-header--reference-library .page-title',
  },
  {
    name: '账号设置',
    path: '/account/settings',
    role: 'ENGINEER',
    selector: '.page-stack--account-settings .page-title',
  },
] as const;

async function installBasicMocks(page: Page) {
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON() as { operationName?: string };
    const operation = body.operationName ?? '';
    if (await handleSessionBootstrapOperation(page, route, operation)) return;
    const data: Record<string, unknown> = {
      EngineerRepairRequests: {
        engineerRepairRequests: { items: [], total: 0, page: 1, pageSize: 10 },
      },
      MyAccountSettings: {
        myAccountSettings: {
          adminLevel: null,
          companyName: null,
          contactEmail: null,
          loginEmail: 'engineer@example.invalid',
          loginName: 'engineer',
          nickname: '测试工程师',
          phone: null,
          realName: null,
          role: 'ENGINEER',
          status: 'ACTIVE',
          trustedCompanyName: null,
          updatedAt: '2026-11-21T08:30:00.000Z',
        },
      },
    };
    if (!(operation in data)) {
      await route.fulfill({ json: { errors: [{ message: `Unexpected ${operation}` }] } });
      return;
    }
    await route.fulfill({ json: { data: data[operation] } });
  });
}

for (const viewport of [
  { name: '桌面', width: 1440, height: 900, standardSize: 28.8 },
  { name: '窄屏', width: 390, height: 844, standardSize: 25 },
]) {
  for (const target of targets) {
    test(`${target.name} ${viewport.name} S→M→L→M 按比例缩放且无整页横滚`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      if (target.name === '知识库') await installAdminDocumentKbGraphqlMocks(page);
      else if (target.name === '资料库') await installReferenceLibraryMocks(page);
      else await installBasicMocks(page);
      await seedAuthSession(page, target.role, {
        ...(target.role === 'SUPER_ADMIN'
          ? { adminLevel: 1, adminOrganizationId: 910003 }
          : { engineerOrganizationId: 910003 }),
      });
      await page.goto(target.path);
      const title = page.locator(target.selector);
      await expect(title).toBeVisible();
      if (viewport.width < 760) {
        await page.getByRole('button', { name: '展开导航' }).click();
      }
      const control = page.locator('.app-font-scale-control');
      for (const [label, factor] of [
        ['S', 0.875],
        ['M', 1],
        ['L', 1.125],
        ['M', 1],
      ] as const) {
        await control.getByText(label, { exact: true }).click();
        await expect(control.locator('.ant-segmented-item-selected')).toHaveText(label);
        await expect
          .poll(async () =>
            parseFloat(await title.evaluate((element) => getComputedStyle(element).fontSize)),
          )
          .toBeCloseTo(viewport.standardSize * factor, 1);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
      }
    });
  }
}
