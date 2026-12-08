import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { seedAuthSession } from './helpers/auth-session-seed';
import { captureStableViewport, readPngDimensions } from './helpers/visual-evidence';

// 与 visual-shell.spec.ts 保持一致：壳层验收不依赖业务后端，但访问管理员页时
// 必须给 mapper 一个合法的空 DTO，不能让空响应把已种入的会话误判成失效。
test.beforeEach(async ({ page }) => {
  await page.route('**/graphql', async (route) => {
    const requestBody = route.request().postDataJSON() as { operationName?: string } | null;
    const data =
      requestBody?.operationName === 'AdminUsers'
        ? { adminUsers: { items: [], page: 1, pageSize: 20, total: 0 } }
        : {};

    await route.fulfill({
      body: JSON.stringify({ data }),
      contentType: 'application/json',
      status: 200,
    });
  });
});

async function clickFontScale(page: import('@playwright/test').Page, label: 'S' | 'M' | 'L') {
  const control = page.locator('.app-font-scale-control');
  await control.getByText(label, { exact: true }).click();
  await expect(control.locator('.ant-segmented-item-selected')).toHaveText(label);
}

test('M 档在真实 AppLayout 中匹配 gkj 共享视觉数值', async ({ page }, testInfo) => {
  await page.setViewportSize({ height: 900, width: 1440 });
  await seedAuthSession(page, 'SUPER_ADMIN');
  await page.goto('/dev/shared-ui');
  await page.evaluate(() => document.fonts.ready);

  const snapshot = await page.evaluate(() => {
    const style = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`missing selector: ${selector}`);
      return getComputedStyle(element);
    };
    const pill = style('.status-pill--ok');
    const panel = style('.data-card');
    const title = style('.page-title');
    const description = style('.page-description');
    const nav = style('.app-nav-item');
    const sidebar = style('.app-sidebar');
    const workspace = style('.app-workspace');
    const statLabel = style('.stat-card-label');
    const statValue = style('.stat-card-value');
    const statHint = style('.stat-card-hint');
    const simpleEmpty = style('.empty-state--simple .empty-state-title');
    const eyebrow = style('.page-eyebrow');
    const header = style('.page-header');
    const headerContent = style('.page-header-content');
    const sidebarBrand = style('.app-sidebar-brand');
    const sidebarNav = style('.app-sidebar-nav');
    const sidebarFooter = style('.app-sidebar-footer');
    const userCard = style('.app-user-card');
    const brandLink = document.querySelector<HTMLElement>('.app-sidebar-brand-link')!;
    const collapseButton = document.querySelector<HTMLElement>('.app-sidebar-collapse-button')!;

    return {
      description: {
        color: description.color,
        fontSize: description.fontSize,
        lineHeight: description.lineHeight,
        marginTop: description.marginTop,
        maxWidth: description.maxWidth,
      },
      // 页头 eyebrow：基准为主壳静态页头（10px/700/.18em），非生成页 .atta-eyebrow
      eyebrow: { fontWeight: eyebrow.fontWeight, letterSpacing: eyebrow.letterSpacing },
      header: { gap: header.gap },
      headerContent: { maxWidth: headerContent.maxWidth },
      nav: { color: nav.color, fontSize: nav.fontSize, fontWeight: nav.fontWeight },
      navContainer: { gap: sidebarNav.gap, padding: sidebarNav.padding },
      // 导航描边图标为内联 SVG（属性级契约），AntD 图标 viewBox 不同故被选择器过滤
      navIcons: Array.from(
        document.querySelectorAll<SVGElement>('.app-sidebar-nav svg[viewBox="0 0 24 24"]'),
      ).map((icon) => ({
        stroke: icon.getAttribute('stroke'),
        strokeLinecap: icon.getAttribute('stroke-linecap'),
        strokeLinejoin: icon.getAttribute('stroke-linejoin'),
        strokeWidth: icon.getAttribute('stroke-width'),
        viewBox: icon.getAttribute('viewBox'),
      })),
      panel: {
        backgroundColor: panel.backgroundColor,
        borderRadius: panel.borderRadius,
        boxShadow: panel.boxShadow,
      },
      pill: {
        backgroundColor: pill.backgroundColor,
        color: pill.color,
        fontSize: pill.fontSize,
        lineHeight: pill.lineHeight,
      },
      rootFontSize: getComputedStyle(document.documentElement).fontSize,
      sidebar: {
        backgroundColor: sidebar.backgroundColor,
        borderRightColor: sidebar.borderRightColor,
        boxShadow: sidebar.boxShadow,
        width: sidebar.width,
      },
      title: { color: title.color, fontSize: title.fontSize, lineHeight: title.lineHeight },
      stat: {
        hint: { color: statHint.color, fontSize: statHint.fontSize, marginTop: statHint.marginTop },
        label: {
          color: statLabel.color,
          fontSize: statLabel.fontSize,
          fontWeight: statLabel.fontWeight,
        },
        value: {
          color: statValue.color,
          fontSize: statValue.fontSize,
          fontWeight: statValue.fontWeight,
          lineHeight: statValue.lineHeight,
        },
      },
      simpleEmpty: {
        color: simpleEmpty.color,
        fontSize: simpleEmpty.fontSize,
        fontWeight: simpleEmpty.fontWeight,
      },
      workspace: {
        backgroundColor: workspace.backgroundColor,
        backgroundImage: workspace.backgroundImage,
        paddingTop: workspace.paddingTop,
      },
      brand: {
        buttonLeft: collapseButton.getBoundingClientRect().left,
        linkRight: brandLink.getBoundingClientRect().right,
        nameClientWidth: style('.app-sidebar-brand-name').width,
        nameScrollWidth:
          document.querySelector<HTMLElement>('.app-sidebar-brand-name')!.scrollWidth,
        padding: sidebarBrand.padding,
        minHeight: sidebarBrand.minHeight,
      },
      sidebarFooter: {
        minHeight: sidebarFooter.minHeight,
        padding: sidebarFooter.padding,
      },
      userCard: { gap: userCard.gap },
    };
  });

  expect(snapshot.rootFontSize).toBe('16px');
  // 2026-12-01 紫青成品基准（浏览器计算值）；
  // 字重 500 来自合并基线 b1c497a3（#37 美化提交对齐 12 月 1 日 Demo），覆盖早前 600 基准。
  expect(snapshot.nav).toEqual({
    color: 'rgb(59, 71, 87)',
    fontSize: '14px',
    fontWeight: '500',
  });
  // 侧栏导航区间距随 #37 美化基线更新（gap 5px / padding 16px 12px）
  expect(snapshot.navContainer).toEqual({ gap: '5px', padding: '16px 12px' });
  expect(snapshot.navIcons.length).toBeGreaterThan(0);
  for (const icon of snapshot.navIcons) {
    expect(icon).toEqual({
      stroke: 'currentColor',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeWidth: '2',
      viewBox: '0 0 24 24',
    });
  }
  expect(snapshot.title).toEqual({
    color: 'rgb(11, 18, 32)',
    fontSize: '34px',
    lineHeight: '40.12px',
  });
  expect(snapshot.description).toEqual({
    color: 'rgb(82, 101, 123)',
    fontSize: '15px',
    lineHeight: '26.25px',
    marginTop: '9px',
    maxWidth: '760px',
  });
  // 2026-12-01 Demo：眉题 750/0.13em，文字块-extra 间距 16px
  expect(snapshot.eyebrow).toEqual({ fontWeight: '750', letterSpacing: '1.352px' });
  expect(snapshot.header).toEqual({ gap: '16px' });
  expect(snapshot.headerContent).toEqual({ maxWidth: '820px' });
  expect(snapshot.pill).toEqual({
    // #37 美化基线：成功语义并入信息蓝（--status-info-bg / --status-info-text）
    backgroundColor: 'rgb(219, 234, 254)',
    color: 'rgb(30, 64, 175)',
    fontSize: '14px',
    lineHeight: '21px',
  });
  // 2026-12-01 紫青成品：工作区为 #f5f8fa 纯色底，不再叠加旧渐变与水印。
  expect(snapshot.workspace.backgroundImage).toBe('none');
  expect(snapshot.workspace.backgroundColor).toBe('rgb(245, 248, 250)');
  expect(snapshot.workspace.paddingTop).toBe('32px');
  expect(snapshot.sidebar.width).toBe('210px');
  expect(snapshot.sidebar.backgroundColor).toBe('rgb(255, 255, 255)');
  expect(snapshot.sidebar.borderRightColor).toBe('rgb(227, 232, 238)');
  expect(snapshot.sidebar.boxShadow).toBe('rgba(15, 23, 42, 0.04) 4px 0px 22px 0px');
  expect(snapshot.panel.backgroundColor).toBe('rgb(255, 255, 255)');
  expect(snapshot.panel.borderRadius).toBe('18px');
  // 阴影中段 alpha 由浏览器对 color-mix 计算得 0.118（不同 Chromium 版本对 0.12 的
  // 浮点序列化略有差异），按当前基线浏览器计算值锁定。
  expect(snapshot.panel.boxShadow).toBe(
    'color(srgb 0.0431373 0.0705882 0.12549 / 0.035) 0px 2px 5px 0px, color(srgb 0.0431373 0.0705882 0.12549 / 0.118) 0px 16px 32px -10px, color(srgb 0.0392157 0.145098 0.25098 / 0.14) 0px 30px 60px -22px',
  );
  // 次要文字色随 colors.md 对比度决策（#5b6478，5.93:1）覆盖旧 slate-400
  expect(snapshot.stat).toEqual({
    hint: { color: 'rgb(91, 100, 120)', fontSize: '11px', marginTop: '8px' },
    label: { color: 'rgb(82, 101, 123)', fontSize: '12px', fontWeight: '400' },
    value: { color: 'rgb(10, 37, 64)', fontSize: '30px', fontWeight: '700', lineHeight: '36px' },
  });
  expect(snapshot.simpleEmpty).toEqual({
    color: 'rgb(91, 100, 120)',
    fontSize: '11px',
    fontWeight: '400',
  });
  expect(snapshot.brand.nameScrollWidth).toBeLessThanOrEqual(
    Number.parseFloat(snapshot.brand.nameClientWidth) + 1,
  );
  expect(snapshot.brand.linkRight).toBeLessThan(snapshot.brand.buttonLeft);
  // 品牌区几何与底部用户区（原型 atta-brand-wrap / nav-engineer-card 实测值）
  expect(snapshot.brand.padding).toBe('20px 48px 20px 20px');
  expect(snapshot.brand.minHeight).toBe('88px');
  expect(snapshot.sidebarFooter).toEqual({ minHeight: '87.5px', padding: '14px' });
  expect(snapshot.userCard).toEqual({ gap: '12px' });

  await testInfo.attach('computed-style-M-1440x900.json', {
    body: JSON.stringify(snapshot, null, 2),
    contentType: 'application/json',
  });
  // P2-2 起统一经 captureStableViewport（工作区干净断言 + 滚动复位 + 布局稳定 + 元数据），
  // 语义由 fullPage 整页改为标准视口截图：物理尺寸必须严格等于 1440×900
  const capture1440FileName = 'shared-shell-M-1440x900.png';
  const capture1440Path = testInfo.outputPath(capture1440FileName);
  const capture1440 = await captureStableViewport(page, {
    fileName: capture1440FileName,
    filePath: capture1440Path,
  });
  expect(readPngDimensions(capture1440Path)).toEqual({ height: 900, width: 1440 });
  // 证据 JSON 以 writeFileSync 落盘（testInfo.attach 的 body 在默认 reporter 下不写盘）：
  // 阶段验收需能从磁盘直接核对 JSON 内 gitSha 与 PR head 一致
  const capture1440Json = path.join(testInfo.outputPath(), 'shared-shell-M-1440x900-evidence.json');
  writeFileSync(capture1440Json, JSON.stringify(capture1440, null, 2));
  console.log(`[visual-evidence] ${capture1440Json}`);
});

test('导航 hover/active、三种状态底色和 S/M/L 往返均在真实浏览器生效', async ({
  page,
}, testInfo) => {
  // 本用例含多次真实页面导航与 reload，在 dev server 串行门禁中需要独立预算。
  test.setTimeout(40_000);
  await page.setViewportSize({ height: 768, width: 1366 });
  await seedAuthSession(page, 'SUPER_ADMIN');
  await page.goto('/dev/shared-ui');

  const nav = page.getByRole('navigation', { name: '主导航' });
  const link = nav.getByRole('link', { name: '账号设置' });
  await link.hover();
  await expect(link).toHaveCSS('background-color', 'color(srgb 0.938823 0.935686 1)');
  await expect(link).toHaveCSS('color', 'rgb(11, 18, 32)');
  await link.click();
  await page.mouse.move(0, 0);
  await expect(link).toHaveClass(/app-nav-item--active/);
  await expect(link).toHaveCSS('background-color', 'color(srgb 0.914353 0.909961 1)');
  await expect(link).toHaveCSS('color', 'rgb(11, 18, 32)');

  // active+hover（验收报告 20260916 P1）：悬停已激活项不得丢失 active 视觉
  await link.hover();
  await expect(link).toHaveClass(/app-nav-item--active/);
  await expect(link).toHaveCSS('background-color', 'color(srgb 0.914353 0.909961 1)');
  await expect(link).toHaveCSS('color', 'rgb(11, 18, 32)');
  await page.mouse.move(0, 0);

  await page.goto('/dev/shared-ui');
  // 状态胶囊底色随 #37 美化基线对齐 Tailwind 语义色：ok→信息蓝、warn→琥珀、critical→浅红
  // （消除绿色状态视觉；旧紫青三色已被基线覆盖）
  await expect(page.locator('.status-pill--ok').first()).toHaveCSS(
    'background-color',
    'rgb(219, 234, 254)',
  );
  await expect(page.locator('.status-pill--warn').first()).toHaveCSS(
    'background-color',
    'rgb(254, 243, 199)',
  );
  await expect(page.locator('.status-pill--critical').first()).toHaveCSS(
    'background-color',
    'color(srgb 0.986274 0.914902 0.914902)',
  );

  const measure = () =>
    page.evaluate(() => ({
      antd: getComputedStyle(document.querySelector('.ant-segmented-item-label')!).fontSize,
      nav: getComputedStyle(document.querySelector('.app-nav-item')!).fontSize,
      pill: getComputedStyle(document.querySelector('.status-pill')!).fontSize,
      root: getComputedStyle(document.documentElement).fontSize,
    }));

  expect(await measure()).toEqual({ antd: '14px', nav: '14px', pill: '14px', root: '16px' });
  await clickFontScale(page, 'S');
  expect(await measure()).toEqual({ antd: '12px', nav: '14px', pill: '12.25px', root: '14px' });
  await page.reload();
  expect((await measure()).root).toBe('14px');
  await clickFontScale(page, 'M');
  expect(await measure()).toEqual({ antd: '14px', nav: '14px', pill: '14px', root: '16px' });
  await clickFontScale(page, 'L');
  expect(await measure()).toEqual({ antd: '16px', nav: '14px', pill: '15.75px', root: '18px' });
  await page.reload();
  expect((await measure()).root).toBe('18px');
  await clickFontScale(page, 'M');
  expect(await measure()).toEqual({ antd: '14px', nav: '14px', pill: '14px', root: '16px' });
  await page.reload();
  expect((await measure()).root).toBe('16px');
  for (const viewport of [
    { height: 900, width: 1440 },
    { height: 768, width: 1366 },
  ]) {
    await page.setViewportSize(viewport);
    await clickFontScale(page, 'L');
    const layout = await page.evaluate(() => {
      const name = document.querySelector<HTMLElement>('.app-sidebar-brand-name')!;
      const button = document.querySelector<HTMLElement>('.app-sidebar-collapse-button')!;
      const logout = document.querySelector<HTMLElement>('.app-sidebar-footer button')!;
      return {
        brandTruncated: name.scrollWidth > name.clientWidth,
        overlaps: name.getBoundingClientRect().right > button.getBoundingClientRect().left,
        logoutBottom: logout.getBoundingClientRect().bottom,
        scrollWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
      };
    });
    expect(layout).toEqual({
      brandTruncated: false,
      logoutBottom: expect.any(Number),
      overlaps: false,
      scrollWidth: layout.viewportWidth,
      viewportWidth: layout.viewportWidth,
    });
    expect(layout.logoutBottom).toBeLessThanOrEqual(viewport.height);
    await clickFontScale(page, 'M');
  }
  // P2-2 起统一经 captureStableViewport（工作区干净断言 + 滚动复位 + 布局稳定 + 元数据），
  // 语义由 fullPage 整页改为标准视口截图：物理尺寸必须严格等于 1366×768
  const capture1366FileName = 'shared-shell-M-1366x768.png';
  const capture1366Path = testInfo.outputPath(capture1366FileName);
  const capture1366 = await captureStableViewport(page, {
    fileName: capture1366FileName,
    filePath: capture1366Path,
  });
  expect(readPngDimensions(capture1366Path)).toEqual({ height: 768, width: 1366 });
  const capture1366Json = path.join(testInfo.outputPath(), 'shared-shell-M-1366x768-evidence.json');
  writeFileSync(capture1366Json, JSON.stringify(capture1366, null, 2));
  console.log(`[visual-evidence] ${capture1366Json}`);
});
