// src/app/layout/app-layout.spec.tsx

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider, ThemeProvider } from '@/app/providers';

import { AppLayout } from './app-layout';

// 会话事实源以桩替换：壳层测试只关心展示与导航结构，会话链路由 feature 自身测试覆盖。
const useAuthSessionMock = vi.fn();

vi.mock('@/features/auth-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth-session')>();

  return {
    ...actual,
    // 壳层测试不触网：启动期会话复核固定返回「无变化」
    refreshCurrentAuthSessionIdentity: vi.fn().mockResolvedValue({ status: 'unchanged' }),
    useAuthSession: () => useAuthSessionMock(),
  };
});

// 批准结果门有自己的装配测试；壳层测试只关心内容是否被挂载在布局内。
vi.mock('./engineer-approval-gate', () => ({
  EngineerApprovalGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// sidecar 是重量级组件（会话/GraphQL 依赖），壳层测试中置空。
vi.mock('@/widgets/aigc-sidecar', () => ({
  AigcSidecar: ({ open }: { open: boolean }) => (
    <div data-testid="aigc-sidecar" data-open={open ? 'true' : 'false'} />
  ),
}));

// setup.ts 的 matchMedia 是静态 shim；S4 自动折叠用例需要可控的 matches 状态，
// 在测试内覆盖并在 afterEach 还原，避免污染 AntD 自身的响应式查询。
const originalMatchMedia = window.matchMedia;

type QueryListener = (event: { matches: boolean }) => void;

function stubNarrowViewport(initialMatches: boolean) {
  const listeners = new Set<QueryListener>();
  const narrowQuery = {
    matches: initialMatches,
    media: '(max-width: 1024px)',
  };
  const mediaQueryList = {
    ...narrowQuery,
    addEventListener: (_type: string, listener: QueryListener) => {
      listeners.add(listener);
    },
    addListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
    removeEventListener: (_type: string, listener: QueryListener) => {
      listeners.delete(listener);
    },
    removeListener: () => {},
  };

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) =>
      query === '(max-width: 1024px)' ? mediaQueryList : originalMatchMedia(query),
  });

  return {
    setMatches(matches: boolean) {
      narrowQuery.matches = matches;
      mediaQueryList.matches = matches;

      for (const listener of listeners) {
        listener({ matches });
      }
    },
  };
}

// 第五轮 P2：覆盖式导航断点（≤768px）与自动折叠断点（≤1024px）相互独立。
// 这里只桩 768 查询，1024 查询回落到 setup 的静态 shim（不匹配 → 侧栏默认展开）。
function stubOverlayViewport(initialMatches: boolean) {
  const listeners = new Set<QueryListener>();
  const overlayQuery = {
    matches: initialMatches,
    media: '(max-width: 768px)',
  };
  const mediaQueryList = {
    ...overlayQuery,
    addEventListener: (_type: string, listener: QueryListener) => {
      listeners.add(listener);
    },
    addListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
    removeEventListener: (_type: string, listener: QueryListener) => {
      listeners.delete(listener);
    },
    removeListener: () => {},
  };

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) =>
      query === '(max-width: 768px)' ? mediaQueryList : originalMatchMedia(query),
  });

  return {
    setMatches(matches: boolean) {
      overlayQuery.matches = matches;
      mediaQueryList.matches = matches;

      for (const listener of listeners) {
        listener({ matches });
      }
    },
  };
}

function renderLayout(pathname: string) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[pathname]}>
          <Routes>
            <Route element={<AppLayout>页面内容</AppLayout>} path="*" />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

// 收口跳转的观察面：探针读取实际路径名，避免用 DOM 结构反推导航结果。
function LocationProbe() {
  const location = useLocation();

  return <div data-testid="current-pathname">{location.pathname}</div>;
}

function renderLayoutWithLocationProbe(pathname: string) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[pathname]}>
          <LocationProbe />
          <Routes>
            <Route element={<AppLayout>页面内容</AppLayout>} path="*" />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

// 管理员默认按 1 级（全域）构造会话；2 级/未知等级用例显式覆盖等级事实。
function sessionFor(
  role: 'CUSTOMER' | 'ENGINEER' | 'SUPER_ADMIN',
  adminLevel: number | null = role === 'SUPER_ADMIN' ? 1 : null,
  adminOrganizationId: number | null = role === 'SUPER_ADMIN' ? 910003 : null,
) {
  return {
    session: {
      accessToken: 'token',
      accountId: 1,
      adminLevel,
      adminOrganizationId,
      role,
      userInfo: { accessGroup: [role], avatarUrl: null, nickname: `用户-${role}` },
    },
    status: 'authenticated',
  } as const;
}

describe('AppLayout（S3 壳层）', () => {
  afterEach(() => {
    cleanup();
    useAuthSessionMock.mockReset();
    // 一次性批准提示按账号写入 localStorage：用例之间必须清空，避免串场
    window.localStorage.clear();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia,
    });
  });

  it('CUSTOMER 仅见首页、发起申请、我的申请', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    renderLayout('/customer');

    expect(screen.getByRole('link', { name: '首页' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '发起申请' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '我的申请' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '维修申请' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '用户管理' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '历史维修记录库' })).not.toBeInTheDocument();
  });

  it.each([
    [1, 910004],
    [1, null],
    [2, 910004],
  ] as const)('管理员 %s 的侧栏收口为共同的公司人员和文档入口', (level, organizationId) => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN', level, organizationId));
    renderLayout('/admin');
    expect(screen.getByRole('link', { name: '首页' })).toBeInTheDocument();
    const nav = within(screen.getByRole('navigation', { name: '主导航' }));
    expect(nav.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      '公司数据管理',
      '维修文档',
      '系统设置',
    ]);
    expect(nav.getByRole('button', { name: '公司数据管理' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(nav.queryByRole('link', { name: '公司人员管理' })).not.toBeInTheDocument();
    expect(nav.queryByRole('link', { name: '公司文档管理' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'AI 对话' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '用户管理' })).not.toBeInTheDocument();
  });

  it('未知管理员等级不展示公司入口', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN', null));
    renderLayout('/admin');
    expect(screen.queryByRole('link', { name: '公司人员管理' })).not.toBeInTheDocument();
  });

  it('工程师首页只展示四项；一级默认进入首个子项，切组关闭其他组', async () => {
    useAuthSessionMock.mockReturnValue(sessionFor('ENGINEER'));
    renderLayoutWithLocationProbe('/engineer');

    const nav = within(screen.getByRole('navigation', { name: '主导航' }));
    const path = screen.getByTestId('current-pathname');
    const work = nav.getByRole('button', { name: '维护工作台' });
    const docs = nav.getByRole('button', { name: '维修文档' });
    const settings = nav.getByRole('button', { name: '系统设置' });
    expect(nav.getAllByRole('button')).toEqual([work, docs, settings]);
    expect(nav.getAllByRole('link')).toEqual([nav.getByRole('link', { name: '首页' })]);
    for (const trigger of [work, docs, settings])
      expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(work);
    await waitFor(() => expect(path).toHaveTextContent('/engineer/repair-requests'));
    expect(work).toHaveAttribute('aria-expanded', 'true');
    expect(nav.getByRole('link', { name: '维护需求' })).toHaveAttribute('aria-current', 'page');
    expect(nav.queryByRole('link', { name: '我的资料记录' })).not.toBeInTheDocument();

    fireEvent.click(nav.getByRole('link', { name: 'AI 对话' }));
    await waitFor(() => expect(path).toHaveTextContent('/engineer/ai'));
    fireEvent.click(work);
    expect(path).toHaveTextContent('/engineer/ai');
    expect(work).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(work);
    await waitFor(() => expect(path).toHaveTextContent('/engineer/repair-requests'));
    expect(work).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(docs);
    await waitFor(() => expect(path).toHaveTextContent('/engineer/records'));
    expect(work).toHaveAttribute('aria-expanded', 'false');
    expect(docs).toHaveAttribute('aria-expanded', 'true');
    expect(nav.getByRole('link', { name: '我的资料记录' })).toHaveAttribute('aria-current', 'page');

    fireEvent.click(settings);
    await waitFor(() => expect(path).toHaveTextContent('/account/settings'));
    expect(nav.getByRole('link', { name: '账号设置' })).toHaveAttribute('aria-current', 'page');
    expect(docs).toHaveAttribute('aria-expanded', 'false');
  });

  it('两级管理员的公司一级目录默认进入公司人员管理', async () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN', 2, 910004));
    renderLayoutWithLocationProbe('/admin');
    const nav = within(screen.getByRole('navigation', { name: '主导航' }));
    fireEvent.click(nav.getByRole('button', { name: '公司数据管理' }));
    await waitFor(() =>
      expect(screen.getByTestId('current-pathname')).toHaveTextContent(
        '/admin/company-workspace/people',
      ),
    );
    expect(nav.getByRole('link', { name: '公司人员管理' })).toHaveAttribute('aria-current', 'page');
    expect(nav.getByRole('link', { name: '公司文档管理' })).toBeVisible();
  });

  it('旧业务直链刷新后选中合并入口（/admin/users 选中公司人员管理）', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    renderLayout('/admin/users');

    expect(screen.getByRole('link', { name: '公司人员管理' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: '首页' })).not.toHaveAttribute('aria-current', 'page');
  });

  // PR5 S1-3：客户从菜单进入主页（/customer）或我的申请子路由，刷新后选中态正确；
  // 客户主页无同名业务菜单项，按既有回落规则选中「首页」。
  it('客户主页刷新后选中「首页」，我的申请子路由按前缀选中「我的申请」', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    const view = renderLayout('/customer');

    expect(screen.getByRole('link', { name: '首页' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: '我的申请' })).not.toHaveAttribute(
      'aria-current',
      'page',
    );

    view.unmount();
    renderLayout('/customer/repair-requests');

    expect(screen.getByRole('link', { name: '我的申请' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: '首页' })).not.toHaveAttribute('aria-current', 'page');
  });

  it('文档数据库路由应用知识库工作区变体，其他页面保持通用基准（PR3 R7）', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    const view = renderLayout('/admin/document-database');

    expect(document.querySelector('main.app-workspace--knowledge-base')).not.toBeNull();
    expect(document.querySelector('.app-main--knowledge-base')).not.toBeNull();

    view.unmount();
    renderLayout('/admin/users');

    // 变体按精确路由开启：其他页面不得继承纯色铺满（防前缀匹配误伤）
    expect(document.querySelector('.app-workspace--knowledge-base')).toBeNull();
    expect(document.querySelector('.app-main--knowledge-base')).toBeNull();
  });

  // PR5 整页视觉计划 S0-3：独立资料列表是第二个工作区变体，同样按**精确**路由开启；
  // 新增（/reference-documents/new）与详情（/reference-documents/:id）必须保持通用基准。
  it('历史维修记录精确列表路由应用 reference-library 工作区变体，新增/详情不继承（PR5 整页）', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    const view = renderLayout('/reference-documents');

    expect(document.querySelector('main.app-workspace--reference-library')).not.toBeNull();
    expect(document.querySelector('.app-main--reference-library')).not.toBeNull();
    // 两个变体互不借用：列表路由不得出现知识库 modifier
    expect(document.querySelector('.app-workspace--knowledge-base')).toBeNull();
    expect(document.querySelector('.app-main--knowledge-base')).toBeNull();

    view.unmount();
    renderLayout('/reference-documents/new');

    expect(document.querySelector('.app-workspace--reference-library')).toBeNull();
    expect(document.querySelector('.app-main--reference-library')).toBeNull();

    view.unmount();
    renderLayout('/reference-documents/501');

    expect(document.querySelector('.app-workspace--reference-library')).toBeNull();
    expect(document.querySelector('.app-main--reference-library')).toBeNull();
  });

  it('底部展示真实当前用户卡与退出入口', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('ENGINEER'));
    renderLayout('/engineer/repair-requests');

    expect(screen.getByText('用户-ENGINEER')).toBeInTheDocument();
    expect(screen.getByText('工程师')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /退出登录/ })).toBeInTheDocument();
  });

  it('匿名会话仅展示不受角色限制的入口，不渲染用户卡', () => {
    useAuthSessionMock.mockReturnValue({ session: null, status: 'anonymous' });
    // 登录页已改为无侧栏独立壳层（PR6），匿名会话的通用侧栏在这里以业务路由取样
    renderLayout('/admin');

    expect(screen.getByRole('link', { name: '首页' })).toBeInTheDocument();
    expect(screen.queryByText(/退出登录/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '用户管理' })).not.toBeInTheDocument();
  });

  it('登录路由渲染独立壳层：只保留整页登录区与左上角品牌，不渲染工作台侧栏与用户卡（PR6）', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    renderLayout('/login');

    expect(document.querySelector('.app-shell.login-shell')).not.toBeNull();
    expect(document.querySelector('.login-brand')).not.toBeNull();
    expect(screen.getByText('光刻维护平台')).toBeInTheDocument();
    // 品牌结构：LF 标记 + 细竖分隔线 + 项目名；不显示英文副标题（PR6 本轮）
    expect(document.querySelector('.login-brand .brand-mark')?.textContent).toBe('LF');
    expect(document.querySelector('.login-brand-divider')).not.toBeNull();
    expect(screen.queryByText('Service Platform')).not.toBeInTheDocument();
    // 登录页不得出现与登录无关的已登录侧栏菜单与用户卡
    expect(document.querySelector('.app-sidebar')).toBeNull();
    expect(screen.queryByRole('link', { name: '首页' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '用户管理' })).not.toBeInTheDocument();
    expect(screen.queryByText(/退出登录/)).not.toBeInTheDocument();

    // 变体按精确路由开启：其他页面不得继承无侧栏壳层（防前缀匹配误伤）
    cleanup();
    renderLayout('/admin/users');
    expect(document.querySelector('.app-shell.login-shell')).toBeNull();
    expect(document.querySelector('.app-sidebar')).not.toBeNull();
  });

  it('每个菜单项都有可见图标（折叠态辨识兜底，R2 P2-01）', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    renderLayout('/admin/users');

    const navLinks = document.querySelectorAll('nav[aria-label="主导航"] .app-nav-item');

    expect(navLinks.length).toBeGreaterThan(0);

    for (const link of navLinks) {
      // 图标实现双轨：原型描边 SVG（.nav-icon）与 dev 专属 AntD 图标（.anticon）
      expect(link.querySelector('.nav-icon, .anticon')).not.toBeNull();
    }
  });

  it('窄视口（≤1024px）挂载时侧栏自动折叠（S4 P2-03）', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    stubNarrowViewport(true);
    renderLayout('/customer');

    expect(screen.getByRole('button', { name: '展开导航' })).toBeInTheDocument();
  });

  it('跨越窄视口断点时自动收敛/展开，宽屏恢复展开态', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    const narrowViewport = stubNarrowViewport(false);
    renderLayout('/customer');

    expect(screen.getByRole('button', { name: '折叠导航' })).toBeInTheDocument();

    act(() => narrowViewport.setMatches(true));
    expect(screen.getByRole('button', { name: '展开导航' })).toBeInTheDocument();

    act(() => narrowViewport.setMatches(false));
    expect(screen.getByRole('button', { name: '折叠导航' })).toBeInTheDocument();
  });

  // 第五轮 P2：≤768px 展开侧栏为覆盖式导航，被覆盖的工作区必须 inert，
  // 但内容保持挂载、侧栏语言入口照常可切换。
  it('覆盖式导航展开时工作区 inert，侧栏语言入口仍可切换', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    stubOverlayViewport(true);
    renderLayout('/customer');

    const workspace = document.querySelector('main.app-workspace');

    expect(workspace).toHaveAttribute('inert');
    // 表单/页面保持挂载，只是暂时退出交互
    expect(screen.getByText('页面内容')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '折叠导航' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(document.documentElement.lang).toBe('en');
  });

  it('Esc 关闭覆盖式导航：焦点回到展开按钮，工作区恢复可交互', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    stubOverlayViewport(true);
    renderLayout('/customer');

    const workspace = document.querySelector('main.app-workspace');

    expect(workspace).toHaveAttribute('inert');

    screen.getByRole('button', { name: '折叠导航' }).focus();
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.getByRole('button', { name: '展开导航' })).toHaveFocus();
    expect(workspace).not.toHaveAttribute('inert');
  });

  // 第六轮 P2：覆盖式导航中从侧栏进入另一页面，真实路由落地后覆盖层自动收起，
  // 目标工作区解除 inert（缺陷表现为 URL 已更新但工作区仍被挡住）。
  it('覆盖式导航中点击侧栏链接跳转后自动收起，目标工作区解除 inert', async () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    stubOverlayViewport(true);
    renderLayoutWithLocationProbe('/customer');

    const workspace = document.querySelector('main.app-workspace');

    expect(workspace).toHaveAttribute('inert');

    fireEvent.click(screen.getByRole('link', { name: '我的申请' }));

    await waitFor(() =>
      expect(screen.getByTestId('current-pathname')).toHaveTextContent('/customer/repair-requests'),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '展开导航' })).toBeInTheDocument(),
    );
    await waitFor(() => expect(workspace).not.toHaveAttribute('inert'));
  });

  it('跨越 768px 断点后工作区退出受限，桌面展开态保持不被改写', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    const overlayViewport = stubOverlayViewport(true);
    renderLayout('/customer');

    const workspace = document.querySelector('main.app-workspace');

    expect(workspace).toHaveAttribute('inert');

    act(() => overlayViewport.setMatches(false));

    expect(workspace).not.toHaveAttribute('inert');
    // 桌面断点由 ≤1024px 查询单独管理，这里保持用户当前的展开态
    expect(screen.getByRole('button', { name: '折叠导航' })).toBeInTheDocument();
  });

  // S1.4：会话限制状态由服务端每请求复核，壳层按快照做导航裁决（策略函数在
  // auth-session-policy 单测覆盖，这里只验证壳层的落点）。
  it('受限会话停留在业务路由时收回 /restricted', async () => {
    useAuthSessionMock.mockReturnValue({
      session: { ...sessionFor('ENGINEER').session, restriction: 'ENGINEER_PENDING' },
      status: 'authenticated',
    });
    renderLayoutWithLocationProbe('/engineer/repair-requests');

    await waitFor(() => {
      expect(screen.getByTestId('current-pathname')).toHaveTextContent('/restricted');
    });
  });

  it('非受限会话访问 /restricted 时回到角色主页', async () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    renderLayoutWithLocationProbe('/restricted');

    await waitFor(() => {
      expect(screen.getByTestId('current-pathname')).toHaveTextContent('/customer');
    });
  });

  // S3 批准结果的展示与进入顺序由 `engineer-approval-gate.spec.tsx` 覆盖；
  // 壳层这里只验证受限会话的落点。

  // S5：语言切换入口唯一（展开态只在字号区上方出现一组），切语言只换文案，
  // 不改变路由、导航结构与选中态。
  it('展开态侧栏只提供一个语言入口，切换英文后文案变化而路由与选中态不变', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    renderLayout('/admin/users');

    const groups = screen.getAllByRole('group', { name: '界面语言' });
    expect(groups).toHaveLength(1);
    expect(within(groups[0]).getAllByRole('button')).toHaveLength(2);

    const usersLink = screen.getByRole('link', { name: '公司人员管理' });
    const href = usersLink.getAttribute('href');

    fireEvent.click(within(groups[0]).getByRole('button', { name: 'English' }));

    // U06/B01：英文侧栏品牌主标题只显示 Lithography，副行保留 Service Platform；
    // 完整品牌名（Lithography Service Platform）仅用于登录/注册页，不得回退
    expect(screen.getByText('Lithography')).toBeInTheDocument();
    expect(screen.getByText('Service Platform')).toBeInTheDocument();
    const englishUsersLink = screen.getByRole('link', { name: 'Company Personnel' });
    expect(englishUsersLink).toHaveAttribute('href', href);
    expect(englishUsersLink).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('group', { name: 'Interface language' })).toBeInTheDocument();
  });

  it('折叠态侧栏以图标入口保留语言切换，可访问名称随语言变化', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    stubNarrowViewport(true);
    renderLayout('/customer');

    fireEvent.click(screen.getByRole('button', { name: '切换到英文' }));

    // 切到英文后按钮的可访问名称随界面语言本地化
    expect(screen.getByRole('button', { name: 'Switch to Chinese' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument();
  });

  it('刷新后按已存语言偏好恢复英文界面', () => {
    window.localStorage.setItem('ui-language', 'en');
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    renderLayout('/customer');

    // U06/B01：侧栏英文品牌为「Lithography + Service Platform」两级文字
    expect(screen.getByText('Lithography')).toBeInTheDocument();
    expect(screen.getByText('Service Platform')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New request' })).toBeInTheDocument();
  });

  // T15：贴边 AI 入口必须是两段式点击，首次点击只展开，第二次点击才打开侧栏。
  it('AI 入口首次点击只展开，鼠标移出收回，重新展开后第二次点击打开侧栏', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('CUSTOMER'));
    renderLayout('/customer');

    const shell = document.querySelector('.entry-trigger-shell') as HTMLElement;
    const trigger = shell.querySelector('.ant-btn') as HTMLElement;

    expect(shell).toHaveAttribute('data-entry-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-label', 'AI 助手入口');
    expect(screen.getByTestId('aigc-sidecar')).toHaveAttribute('data-open', 'false');

    fireEvent.click(trigger);

    expect(shell).toHaveAttribute('data-entry-expanded', 'true');
    expect(screen.getByTestId('aigc-sidecar')).toHaveAttribute('data-open', 'false');

    fireEvent.mouseLeave(shell);

    expect(shell).toHaveAttribute('data-entry-expanded', 'false');

    fireEvent.click(trigger);
    expect(shell).toHaveAttribute('data-entry-expanded', 'true');
    fireEvent.click(trigger);

    expect(screen.getByTestId('aigc-sidecar')).toHaveAttribute('data-open', 'true');
  });

  it('AI 入口仅由悬停展开时，移出后收回且不会打开侧栏', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('ENGINEER'));
    renderLayout('/engineer');

    const shell = document.querySelector('.entry-trigger-shell') as HTMLElement;

    fireEvent.mouseEnter(shell);
    fireEvent.mouseLeave(shell);

    expect(shell).toHaveAttribute('data-entry-expanded', 'false');
    expect(screen.getByTestId('aigc-sidecar')).toHaveAttribute('data-open', 'false');
  });

  it('AI 入口点击展开后焦点离开会收回，Alt+K 仍可直接切换侧栏', () => {
    useAuthSessionMock.mockReturnValue(sessionFor('SUPER_ADMIN'));
    renderLayout('/admin');

    const shell = document.querySelector('.entry-trigger-shell') as HTMLElement;
    const trigger = shell.querySelector('.ant-btn') as HTMLElement;

    fireEvent.click(trigger);
    expect(shell).toHaveAttribute('data-entry-expanded', 'true');

    fireEvent.blur(shell, { relatedTarget: document.body });
    expect(shell).toHaveAttribute('data-entry-expanded', 'false');

    fireEvent.keyDown(window, { key: 'k', altKey: true });
    expect(screen.getByTestId('aigc-sidecar')).toHaveAttribute('data-open', 'true');

    fireEvent.keyDown(window, { key: 'k', altKey: true });
    expect(screen.getByTestId('aigc-sidecar')).toHaveAttribute('data-open', 'false');
  });
});
