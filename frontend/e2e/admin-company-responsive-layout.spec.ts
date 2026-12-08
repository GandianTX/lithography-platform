// e2e/admin-company-responsive-layout.spec.ts

import { expect, test } from '@playwright/test';

import { seedAuthSession } from './helpers/auth-session-seed';

const identity = {
  accountId: 900201,
  adminLevel: 1,
  adminOrganizationId: 910003,
  customerOrganizationId: null,
  engineerOrganizationId: null,
  registrationOrganizationId: null,
  restriction: 'NONE',
  role: 'SUPER_ADMIN',
};

const company = {
  id: 910001,
  organizationCode: 'ORG-A',
  name: '星河精密制造',
  shortName: '星河',
  contactName: '陈女士',
  contactPhone: '13800000000',
  contactEmail: 'chen@example.invalid',
  address: '',
  remark: '',
  isServiceProvider: false,
  isManagedCompany: true,
  kind: 'CLIENT',
  status: 'ACTIVE',
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-21T08:30:00.000Z',
};

test.beforeEach(async ({ page }) => {
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string };
    const data =
      operationName === 'MySessionIdentity'
        ? { mySessionIdentity: identity }
        : operationName === 'AdminCompanyList'
          ? { adminOrganizationList: { items: [company], total: 1, page: 1, pageSize: 20 } }
          : operationName === 'AdminCompanyAdminBinding'
            ? {
                adminCompanyAdminBinding: {
                  organizationId: company.id,
                  organizationCode: company.organizationCode,
                  companyName: company.name,
                  isManagedCompany: true,
                  companyStatus: 'ACTIVE',
                  status: 'BOUND',
                  reason: null,
                  boundAccountId: 101,
                  boundLoginNameMasked: 'ad***',
                  candidateCount: 1,
                  accountDisabled: false,
                },
              }
            : {};
    await route.fulfill({ json: { data } });
  });
  await seedAuthSession(page, 'SUPER_ADMIN', {
    adminLevel: 1,
    adminOrganizationId: 910003,
  });
});

test('窄屏搜索框可见可输入，表格可滚动到操作列', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/companies');
  const search = page.getByPlaceholder('搜索公司全称 / 编号 / 简称');
  await expect(search).toBeVisible();
  const box = await search.boundingBox();
  expect(box?.width).toBeGreaterThan(100);
  await search.fill('星河');
  await expect(search).toHaveValue('星河');

  const table = page.locator('.admin-companies-table-wrap .ant-table-content');
  await expect(table.getByText('星河精密制造')).toBeVisible();
  await table.evaluate((element) => (element.scrollLeft = element.scrollWidth));
  await expect(table.getByRole('button', { name: '编辑' })).toBeVisible();
});

test('桌面操作列不覆盖相邻公司信息', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/companies');
  const table = page.locator('.admin-companies-table-wrap .ant-table-content');
  await expect(table.getByText('星河精密制造')).toBeVisible();
  await expect(table.locator('.ant-table-cell-fix-right')).toHaveCount(0);
  await table.evaluate((element) => (element.scrollLeft = element.scrollWidth));
  await expect(table.getByRole('button', { name: '编辑' })).toBeVisible();
});
