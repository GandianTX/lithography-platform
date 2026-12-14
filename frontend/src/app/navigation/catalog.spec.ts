// src/app/navigation/catalog.spec.ts

import { describe, expect, it } from 'vitest';

import { createTranslator } from '@/shared/i18n';

import { getNavigationItems, resolveNavigationItems } from './catalog';

// 期望集合来自 docs/plan/薛-PR1-S1现状与设计映射-20260914.md 第 2 节菜单—路由表。
describe('navigation catalog（S1 菜单表对账）', () => {
  it('CUSTOMER 仅见首页、发起申请、我的申请', () => {
    const paths = getNavigationItems('prod', 'CUSTOMER').map((item) => item.path);

    expect(paths).toEqual([
      '/',
      '/customer/repair-requests/new',
      '/customer/repair-requests',
      '/account/settings',
    ]);
  });

  it('工程师按三个一级菜单聚合，首页仍独立', () => {
    const items = getNavigationItems('prod', 'ENGINEER');
    expect(items.map(({ path, groupKey }) => [path, groupKey])).toEqual([
      ['/', undefined],
      ['/engineer/repair-requests', 'workspace.navigation.maintenance'],
      ['/engineer/ai', 'workspace.navigation.maintenance'],
      ['/engineer/records', 'workspace.navigation.documents'],
      ['/local-backup', 'workspace.navigation.documents'],
      ['/account/settings', 'workspace.navigation.settings'],
      ['/local-settings', 'workspace.navigation.settings'],
    ]);
  });

  it.each(['GLOBAL', 'PLATFORM', 'ORGANIZATION'] as const)(
    '管理范围 %s 复用相同的菜单，移除已收口的独立入口',
    (scope) => {
      expect(
        getNavigationItems('prod', 'SUPER_ADMIN', scope).map(({ path, groupKey }) => [
          path,
          groupKey,
        ]),
      ).toEqual([
        ['/', undefined],
        ['/admin/company-workspace/people', 'workspace.navigation.company'],
        ['/admin/company-workspace/data', 'workspace.navigation.company'],
        ['/local-backup', 'workspace.navigation.documents'],
        ['/account/settings', 'workspace.navigation.settings'],
        ['/local-settings', 'workspace.navigation.settings'],
      ]);
    },
  );

  it('未知管理员范围不展现公司工作区或本地管理入口', () => {
    expect(getNavigationItems('prod', 'SUPER_ADMIN').map((item) => item.path)).toEqual([
      '/',
      '/account/settings',
    ]);
  });

  it('匿名只见不受角色限制的入口', () => {
    const paths = getNavigationItems('prod', null).map((item) => item.path);

    expect(paths).toEqual(['/']);
  });

  it('生产环境不暴露开发入口（错误预览/实验/沙盒）', () => {
    const paths = getNavigationItems('prod', 'SUPER_ADMIN', 'GLOBAL').map((item) => item.path);

    expect(paths).not.toContain('/error-preview');
    expect(paths).not.toContain('/labs/game-2048');
    expect(paths).not.toContain('/sandbox/playground');
  });

  it('dev 环境暴露开发入口', () => {
    const paths = getNavigationItems('dev', 'SUPER_ADMIN', 'GLOBAL').map((item) => item.path);

    expect(paths).toContain('/error-preview');
    expect(paths).toContain('/labs/game-2048');
    expect(paths).toContain('/sandbox/playground');
  });

  it('全部正式菜单项均为中文标签（前端主语言为中文）', () => {
    const items = resolveNavigationItems(
      getNavigationItems('prod', 'SUPER_ADMIN', 'GLOBAL'),
      createTranslator('zh-CN'),
    );

    for (const item of items) {
      expect(item.label).toMatch(/[\u4e00-\u9fa5]/);
    }
  });
});
