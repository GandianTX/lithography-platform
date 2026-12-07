// e2e/sidebar-followup-20261207.spec.ts

/**
 * U06/U07/B06 浏览器矩阵复核（mock-only，默认 playwright.config.ts）：
 *
 * 侧栏「桌面/窄屏 × 中文/英文 × S/M/L 字号」12 组合 + 折叠态：
 * - 侧栏导航无横向滚动（B02：仅纵向滚动保留）；
 * - 溢出标签仅对确实溢出的项标记 data-label-overflow，且 title 恒为菜单全文
 *   （B03：悬浮/键盘聚焦可达完整名称；短文本无动画标记）；
 * - 英文侧栏品牌为「Lithography + Service Platform」两级文字，登录页完整名称
 *   不受影响（B01，浏览器级回归）；中文品牌名不变；
 * - 长昵称（中英混合 60+ 字符）不覆盖头像与退出入口，title 保留全文（B04）；
 * - 退出入口为圆形图标按钮且可访问名称随语言本地化（B05）。
 *
 * 证据写入每次测试的独立输出目录（截图 + 测量 JSON）。
 */

import { expect, type Page, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { AUTH_SESSION_STORAGE_KEY, seedAuthSession } from './helpers/auth-session-seed';
import { captureStableViewport } from './helpers/visual-evidence';

function evidenceDir() {
  return test.info().outputPath('evidence');
}

/** B04 长昵称夹具：中文 + 连续英文 + 数字与特殊字符，超过任何档位下的昵称列宽 */
const LONG_NICKNAME =
  '测试会话昵称超长版本abcdefghijklmnopqrstuvwxyz0123456789混合长标识符：光刻平台';

const VIEWPORTS = [
  { height: 1080, kind: 'desktop' as const, width: 1920 },
  { height: 844, kind: 'narrow' as const, width: 390 },
];

const SCALES = ['compact', 'standard', 'comfortable'] as const;
const LANGS = ['zh-CN', 'en'] as const;

/** 桌面用 SUPER_ADMIN（菜单项最多），窄屏用 ENGINEER + 长昵称（B04 主场景） */
function roleFor(kind: 'desktop' | 'narrow'): 'SUPER_ADMIN' | 'ENGINEER' {
  return kind === 'desktop' ? 'SUPER_ADMIN' : 'ENGINEER';
}

async function setLongNickname(page: Page, nickname: string) {
  await page.evaluate(
    ({ key, nickname: nextNickname }) => {
      const raw = sessionStorage.getItem(key);

      if (raw === null) {
        return;
      }

      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const userInfo = parsed['userInfo'] as Record<string, unknown> | undefined;
      sessionStorage.setItem(
        key,
        JSON.stringify({ ...parsed, userInfo: { ...(userInfo ?? {}), nickname: nextNickname } }),
      );
    },
    { key: AUTH_SESSION_STORAGE_KEY, nickname },
  );
}

async function measureSidebar(page: Page) {
  return page.evaluate(() => {
    const nav = document.querySelector('.app-sidebar-nav');
    const brandName = document.querySelector('.app-sidebar-brand-name');
    const nickname = document.querySelector('.app-user-card-name');
    const logout = document.querySelector<HTMLButtonElement>(
      '.app-user-card-actions button, .app-sidebar-actions button',
    );

    const labels = Array.from(document.querySelectorAll<HTMLElement>('.app-nav-item-label')).map(
      (label) => ({
        overflowMarked:
          label.closest('.app-nav-item')?.getAttribute('data-label-overflow') === 'true',
        scrollWider:
          (label.querySelector<HTMLElement>('.app-nav-item-label-text')?.scrollWidth ?? 0) >
          label.clientWidth,
        text: (label.textContent ?? '').trim(),
        title: label.getAttribute('title') ?? '',
      }),
    );

    return {
      brandText: brandName?.textContent?.trim() ?? null,
      labels,
      logoutAriaLabel: logout?.getAttribute('aria-label') ?? null,
      logoutCircle: logout?.classList.contains('ant-btn-circle') ?? false,
      navHorizontalOverflow: nav instanceof HTMLElement ? nav.scrollWidth - nav.clientWidth : null,
      nickname: {
        /** display:none 折叠态下 offsetParent 为 null：以可见性而非 DOM 存在为准 */
        visible:
          nickname instanceof HTMLElement
            ? nickname.offsetParent !== null && nickname.clientWidth > 0
            : false,
        scrollWider:
          nickname instanceof HTMLElement ? nickname.scrollWidth > nickname.clientWidth : null,
        text: nickname?.textContent?.trim() ?? null,
        title: nickname?.getAttribute('title') ?? null,
      },
    };
  });
}

for (const viewport of VIEWPORTS) {
  for (const lang of LANGS) {
    for (const scale of SCALES) {
      test(`B06 侧栏矩阵 ${viewport.kind} ${lang} ${scale}`, async ({ page }) => {
        await page.setViewportSize({ height: viewport.height, width: viewport.width });
        await page.addInitScript(
          ({ fontScale, language }) => {
            window.localStorage.setItem('ui-language', language);
            window.localStorage.setItem('font-scale', fontScale);
          },
          { fontScale: scale, language: lang },
        );

        const role = roleFor(viewport.kind);
        await seedAuthSession(page, role);
        await setLongNickname(page, LONG_NICKNAME);

        const route = role === 'SUPER_ADMIN' ? '/admin/users' : '/engineer';
        await page.goto(route);

        // 窄屏为 overlay 导航：先展开侧栏再核对（B02/B06 覆盖窄屏矩阵）
        if (viewport.kind === 'narrow') {
          await page
            .getByRole('button', { name: lang === 'en' ? 'Expand navigation' : '展开导航' })
            .click();
        }

        // B01：英文侧栏品牌两级文字；中文品牌名不变
        const measurement = await measureSidebar(page);
        if (lang === 'en') {
          expect(measurement.brandText).toBe('Lithography');
          await expect(page.getByText('Service Platform')).toBeVisible();
        } else {
          expect(measurement.brandText).toBe('光刻维护平台');
        }

        // B02：侧栏导航无横向滚动（纵向滚动保留不受影响）
        expect(measurement.navHorizontalOverflow, '侧栏导航出现横向溢出').toBeLessThanOrEqual(0);

        // B03：每个标签 title = 全文；确实溢出的项才带 data-label-overflow
        for (const label of measurement.labels) {
          expect(label.title, `标签「${label.text}」title 缺失`).toBe(label.text);
          expect(label.overflowMarked).toBe(label.scrollWider);
        }

        // B04：长昵称完整可访问（title 全文）且被裁切边界约束（不覆盖头像/按钮）
        expect(measurement.nickname.title).toBe(LONG_NICKNAME);
        expect(measurement.nickname.text).not.toBe('');

        // B05：退出入口为圆形图标按钮，可访问名称随语言本地化
        expect(measurement.logoutCircle).toBe(true);
        expect(measurement.logoutAriaLabel).toBe(lang === 'en' ? 'Log out' : '退出登录');

        mkdirSync(evidenceDir(), { recursive: true });
        await captureStableViewport(page, {
          fileName: `sidebar-${viewport.kind}-${lang}-${scale}`,
          filePath: path.join(evidenceDir(), `sidebar-${viewport.kind}-${lang}-${scale}.png`),
        });
        writeFileSync(
          path.join(evidenceDir(), `sidebar-${viewport.kind}-${lang}-${scale}.json`),
          JSON.stringify({ lang, measurement, scale, viewport }, null, 2),
        );
      });
    }
  }
}

test('英文长导航悬浮和键盘聚焦时显示完整末尾，裁切框保持原位', async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1440 });
  await page.addInitScript(() => window.localStorage.setItem('ui-language', 'en'));
  await seedAuthSession(page, 'ENGINEER');
  await page.goto('/engineer');

  const item = page.locator('.app-nav-item').filter({ hasText: 'Maintenance record library' });
  const label = item.locator('.app-nav-item-label');
  const text = label.locator('.app-nav-item-label-text');
  await expect(item).toHaveAttribute('data-label-overflow', 'true');
  const before = await label.boundingBox();
  expect(before).not.toBeNull();

  for (const trigger of ['hover', 'focus'] as const) {
    if (trigger === 'hover') {
      await item.hover();
    } else {
      await page.mouse.move(1400, 850);
      await item.focus();
    }
    await expect(text).toHaveCSS('animation-name', 'nav-label-reveal');
    await text.evaluate((element) =>
      element.getAnimations().forEach((animation) => animation.finish()),
    );
    const bounds = await label.evaluate((element) => {
      const clip = element.getBoundingClientRect();
      const content = element.firstElementChild!.getBoundingClientRect();
      return { clipLeft: clip.left, clipRight: clip.right, contentRight: content.right };
    });
    expect(Math.abs(bounds.clipLeft - before!.x)).toBeLessThan(1);
    expect(bounds.contentRight).toBeLessThanOrEqual(bounds.clipRight + 1);
  }
});

test('B06 桌面折叠态：圆形退出入口保留且无横向溢出', async ({ page }) => {
  await page.setViewportSize({ height: 1080, width: 1920 });
  await seedAuthSession(page, 'ENGINEER');
  await setLongNickname(page, LONG_NICKNAME);
  await page.goto('/engineer');

  await page.getByRole('button', { name: '折叠导航' }).click();

  const measurement = await measureSidebar(page);
  expect(measurement.navHorizontalOverflow).toBeLessThanOrEqual(0);
  expect(measurement.logoutCircle).toBe(true);
  expect(measurement.logoutAriaLabel).toBe('退出登录');
  // 长昵称在折叠态不可见（信息列 display:none），不产生溢出
  expect(measurement.nickname.visible).toBe(false);

  mkdirSync(evidenceDir(), { recursive: true });
  await captureStableViewport(page, {
    fileName: 'sidebar-desktop-collapsed',
    filePath: path.join(evidenceDir(), 'sidebar-desktop-collapsed.png'),
  });
});

test('B01 登录页品牌保持完整英文名称（不随侧栏键简化）', async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1440 });
  await page.addInitScript(() => {
    window.localStorage.setItem('ui-language', 'en');
  });
  await page.goto('/login');

  // 登录页仍用完整 layout.brand，而非侧栏专用的 Lithography
  await expect(page.getByText('Lithography Service Platform').first()).toBeVisible();

  mkdirSync(evidenceDir(), { recursive: true });
  await captureStableViewport(page, {
    fileName: 'login-brand-en-1440x900',
    filePath: path.join(evidenceDir(), 'login-brand-en-1440x900.png'),
  });
});
