// e2e/delivered-pages-eyebrow.spec.ts
//
// 已交付业务页「蓝色英文眉题」参数化覆盖（第三轮修复：负责人指出证据只有少数
// 页面截图，未逐页核对）。本 spec 用仓库内确定性 GraphQL mock + 预置会话逐页
// 断言：① `.page-eyebrow` 文案与页面语义对应；② 颜色为基准蓝 #2563eb（computed
// style，防「有眉题但不是蓝色」的退化）。眉题覆盖清单见 PR 描述与
// frontend/docs/gkj-visual-baseline.md 第 2 节。
//
// 排除（非交付业务页）：登录页（未登录壳外页面，原型即无页头眉题）、
// shared-ui-gallery 开发验收页、error-preview / labs / sandbox 等开发工具页。
// 数据态说明：列表与详情查询均在 mock 登记表内（详情页返回 id 同源的最小
// fixture：资料 501 / 申请 901；账号设置返回最小就绪态，避免空 data 触发
// mapper 失败关闭的「未分类错误」控制台报错），页面渲染就绪态；工程师详情等
// 个别页面在空 data 下也能渲染页头，不受影响。

import { expect, test } from '@playwright/test';

import { installAdminDocumentKbGraphqlMocks } from './helpers/admin-document-kb-mocks';
import { seedAuthSession, type SeededAuthSessionRole } from './helpers/auth-session-seed';

const EYEBROW_BLUE = 'color(srgb 0.307922 0.314196 0.789176)'; // 2026-12-01 Demo --eyebrow-text

type EyebrowCase = {
  eyebrow: string;
  path: string;
  role: SeededAuthSessionRole;
  /** 预置会话事实：管理员路由准入按等级 + 可信公司判定，缺省不放行 */
  facts?: {
    adminLevel?: number | null;
    adminOrganizationId?: number | null;
  };
  /** true = 该页面已下线，改为断言 404 与无页头，而不是跳过。 */
  retired?: boolean;
};

const ADMIN_FACTS = { adminLevel: 1, adminOrganizationId: 910003 } as const;

const CASES: readonly EyebrowCase[] = [
  { eyebrow: 'Account Settings', path: '/account/settings', role: 'SUPER_ADMIN' },
  { eyebrow: 'User Management', facts: ADMIN_FACTS, path: '/admin/users', role: 'SUPER_ADMIN' },
  {
    eyebrow: 'Knowledge Management',
    facts: ADMIN_FACTS,
    path: '/admin/document-database',
    role: 'SUPER_ADMIN',
  },
  {
    // 2026-11-27 更名轮：reference documents → maintenance record library
    eyebrow: 'Maintenance Record Library',
    facts: ADMIN_FACTS,
    path: '/reference-documents',
    role: 'SUPER_ADMIN',
  },
  {
    // /reference-documents/new 路由已在任务 07 收口时下线（改为受控上传/修订通道），
    // 断言真实 404，不能再以“无页头可断言”为由跳过。
    retired: true,
    eyebrow: 'Page not found',
    facts: ADMIN_FACTS,
    path: '/reference-documents/new',
    role: 'SUPER_ADMIN',
  },
  {
    eyebrow: 'Maintenance Record Detail',
    facts: ADMIN_FACTS,
    path: '/reference-documents/501',
    role: 'SUPER_ADMIN',
  },
  { eyebrow: 'Repair Requests', path: '/engineer/repair-requests', role: 'ENGINEER' },
  { eyebrow: 'Repair Request Detail', path: '/engineer/repair-requests/901', role: 'ENGINEER' },
  // 客户四页（PR5 整合工作台）：首页 / 创建 / 列表 / 详情四个 URL 复用同一
  // CustomerRepairWorkspace 与同一固定页头（eyebrow 恒为 Customer Workspace、
  // 标题恒为「客户页面」）；ENGINEER / SUPER_ADMIN 的角色主页仍为开发期占位
  //（PR6 归属），故本清单暂不收录。
  { eyebrow: 'Customer Workspace', path: '/customer', role: 'CUSTOMER' },
  { eyebrow: 'Customer Workspace', path: '/customer/repair-requests', role: 'CUSTOMER' },
  { eyebrow: 'Customer Workspace', path: '/customer/repair-requests/new', role: 'CUSTOMER' },
  { eyebrow: 'Customer Workspace', path: '/customer/repair-requests/901', role: 'CUSTOMER' },
];

for (const item of CASES) {
  test(`眉题覆盖：${item.path} → ${item.eyebrow}`, async ({ page }) => {
    await installAdminDocumentKbGraphqlMocks(page);
    if (item.path.startsWith('/engineer/repair-requests/')) {
      await page.route('**/graphql', async (route) => {
        const body = route.request().postDataJSON() as { operationName?: string } | null;
        if (body?.operationName === 'MyWorkOrderSummary') {
          return route.fulfill({
            body: JSON.stringify({
              errors: [{ message: '当前工单暂无总结资格', extensions: { code: 'FORBIDDEN' } }],
            }),
            contentType: 'application/json',
            status: 200,
          });
        }
        const engineerDetail = {
          id: 901,
          requestNo: 'RR20260901090001A1B2C3',
          equipmentModel: { id: 47, modelCode: 'LITHO-200', modelName: '光刻机 200 型' },
          errorCode: 'E-201',
          faultDescription: '设备报 E-201 故障码，无法继续曝光作业。',
          contentMd: '## 故障现象\n\n设备报 E-201 故障码。',
          createdAt: '2026-09-01 09:00:00',
          isAccepted: true,
          acceptedAt: '2026-09-01 10:00:00',
          latestResolutionStatus: 'RESOLVED',
          customerNickname: '客户甲',
          customerCompanyName: '示例精工有限公司',
          acceptanceViewStatus: 'MINE',
          acceptedEngineerNickname: '林工程师',
          closureStatus: 'CLOSED',
          closedAt: '2026-09-01 10:30:00',
          closureReason: '已完成处理',
          handlingResult: 'RESOLVED',
          handlingStatus: 'COMPLETED',
          processEntries: [],
          maintenance: null,
          maintenanceSteps: [],
          maintenanceFaultPanels: [],
          intake: {
            intakeId: 1,
            faultDescription: '设备报 E-201 故障码，无法继续曝光作业。',
            customerFile: null,
            analysis: null,
          },
          canEditMaintenance: true,
          responses: [],
        };
        const data: Record<string, unknown> | undefined = {
          EngineerRepairRequest: { engineerRepairRequest: engineerDetail },
          EngineerRepairRequestRevisionHistory: { engineerRepairRequestRevisionHistory: [] },
          MyWorkOrderSummaryCandidates: {
            myWorkOrderSummaryCandidates: { items: [], total: 0, page: 1, pageSize: 20 },
          },
        }[body?.operationName ?? ''] as Record<string, unknown> | undefined;
        if (data === undefined) return route.fallback();
        return route.fulfill({
          body: JSON.stringify({ data }),
          contentType: 'application/json',
          status: 200,
        });
      });
    }
    // 眉题断言的基准是英文，固定界面语言，避免依赖运行环境的 navigator.language
    await page.addInitScript(() => window.localStorage.setItem('ui-language', 'en'));
    await seedAuthSession(page, item.role, item.facts);
    await page.goto(item.path);

    if (item.retired) {
      await expect(
        page.getByRole('heading', { name: 'Page not found' }),
        '已下线旧入口应真实返回 404',
      ).toBeVisible();
      await expect(page.locator('.page-eyebrow'), '404 页面不应带业务页眉题').toHaveCount(0);
      return;
    }

    const eyebrow = page.locator('.page-eyebrow');
    await expect(eyebrow, '页面应渲染语义对应的英文眉题').toHaveText(item.eyebrow);
    const color = await eyebrow.evaluate((el) => getComputedStyle(el).color);
    expect(color, '眉题应为基准蓝 #2563eb').toBe(EYEBROW_BLUE);
  });
}
