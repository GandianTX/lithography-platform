// src/app/layout/app-layout.tsx

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppstoreOutlined,
  BugOutlined,
  CodeOutlined,
  ExperimentOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { Button, Segmented } from 'antd';
import type { MouseEvent, ReactNode } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';

import type { ResolvedNavigationItem } from '@/app/navigation';
import {
  getNavigationItems,
  resolveActiveNavigationPath,
  resolveNavigationItems,
} from '@/app/navigation';
import { FONT_SCALE_OPTIONS, useI18n, useTheme } from '@/app/providers';
import { APP_THEME_CSS_VAR_KEY } from '@/app/theme';

import { AigcSidecar } from '@/widgets/aigc-sidecar';
import {
  AUTH_SESSION_RESTRICTED_PATH,
  type AuthSessionRole,
  isAuthSessionRestricted,
  LogoutButton,
  refreshCurrentAuthSessionIdentity,
  resolveAuthSessionAdminScope,
  resolveAuthSessionHomePath,
  useAuthSession,
} from '@/features/auth-session';

import type { AssistantRouteCandidate } from '@/entities/assistant-session';

import { PageNavigationProvider, usePageOrigins } from '@/shared/navigation';
import { LanguageSwitch } from '@/shared/ui/language-switch';

import { EngineerApprovalGate } from './engineer-approval-gate';
import { EntryAccentGlyph } from './entry-accent-glyph';
import {
  NavBookOpenIcon,
  NavChatIcon,
  NavDashboardIcon,
  NavListIcon,
  NavSettingsIcon,
  NavUserIcon,
} from './nav-icons';

// 侧栏用户卡的展示名映射：仅展示用途，角色判断一律走 auth-session 策略层。
// S5：目录与布局都只存词条键，渲染时按当前语言解析。
const ROLE_LABEL_KEYS = {
  CUSTOMER: 'layout.role.CUSTOMER',
  ENGINEER: 'layout.role.ENGINEER',
  SUPER_ADMIN: 'layout.role.SUPER_ADMIN',
} as const satisfies Record<AuthSessionRole, string>;

const NAV_GROUP_ICONS: Partial<Record<NonNullable<ResolvedNavigationItem['groupKey']>, ReactNode>> =
  {
    'workspace.navigation.maintenance': <NavListIcon />,
    'workspace.navigation.documents': <NavBookOpenIcon />,
    'workspace.navigation.company': <NavUserIcon />,
    'workspace.navigation.settings': <NavSettingsIcon />,
  };

// 导航图标：按 id 映射，折叠态靠图标辨识目标（审查 P1-04 修复）。
// 原型已对应的五个菜单用 gkj 描边 SVG（./nav-icons）；dev 专属入口仍用 AntD 图标
//（生产不可见）；未匹配项回落通用图标——折叠态必须始终有可见目标，
// 避免后续新增菜单漏配图标时留下空白热点（外审 R2 P2-01）。
const NAV_ITEM_ICONS: Record<string, ReactNode> = {
  'account-settings': <NavSettingsIcon />,
  'admin-document-database': <NavListIcon />,
  'admin-users': <NavUserIcon />,
  'customer-repair-request-new': <NavChatIcon />,
  'customer-repair-requests': <NavListIcon />,
  'engineer-repair-requests': <NavListIcon />,
  'error-preview': <BugOutlined />,
  'game-2048-lab': <ExperimentOutlined />,
  home: <NavDashboardIcon />,
  'reference-documents': <NavBookOpenIcon />,
  'sandbox-playground': <CodeOutlined />,
  'shared-ui-gallery': <AppstoreOutlined />,
};

const FALLBACK_NAV_ICON = <AppstoreOutlined />;

function toRouteCandidate(item: ResolvedNavigationItem): AssistantRouteCandidate {
  return {
    description: item.description,
    id: item.id,
    label: item.label,
    path: item.path,
    tags: item.tags,
  };
}

type AppLayoutProps = {
  children?: ReactNode;
};

// 窄视口断点（S4）：≤1024px 时侧栏自动折叠，跨越断点时自动收敛/展开；
// 断点内用户仍可手动切换。任务书验收视口（1366×768、1440×900）不受影响。
const NARROW_VIEWPORT_QUERY = '(max-width: 1024px)';

// 覆盖式导航断点（第五轮 P2）：与 index.css 中 `@media (max-width: 768px)` 一致。
// 该区间内展开的侧栏脱离文档流覆盖工作区，工作区必须 `inert` 暂时退出交互，
// 否则被覆盖的表单控件仍会被点击或键盘命中。
const OVERLAY_NAV_VIEWPORT_QUERY = '(max-width: 768px)';

// 知识库页精确路由（PR3 R7）：仅本页应用工作区视觉变体——
// 原型 #knowledge-base-page 纯色底 + 占满侧栏后剩余宽度；
// 其他页面继续通用渐变 + 1280px 上限（frontend/docs/gkj-visual-baseline.md 第 6 节）。
const KNOWLEDGE_BASE_PATH = '/admin/document-database';

// 历史维修记录列表精确路由（PR5 整页视觉计划 20260929）：仅精确列表页应用工作区变体——
// 纯色工作区底 + 占满侧栏后剩余宽度；新增（/reference-documents/new）与详情
// （/reference-documents/:id）继续通用渐变 + 1280px 上限。
// 有意与知识库变体分开命名：两者取值同源但不互相扩散，便于独立登记与回归。
const REFERENCE_LIBRARY_PATH = '/reference-documents';

// 登录页精确路由（PR6）：登录页不展示工作台侧栏、字号档位与 AI 入口，
// 改为整页灰蓝底 + 左上角品牌 + 居中登录卡的独立壳层。仅本路由生效，
// 其他页面继续通用侧栏；不用前缀匹配，避免误伤其他页面。
const LOGIN_PATH = '/login';

// 注册页（S3/S4）与登录页共用同一独立壳层；按注册路径前缀匹配，
// 覆盖 /register/customer、/register/engineer 等后续注册页。
const REGISTER_PATH_PREFIX = '/register/';

export function AppLayout(props: AppLayoutProps = {}) {
  const { session } = useAuthSession();
  const scope =
    session === null
      ? 'anonymous'
      : JSON.stringify([
          session.accountId,
          session.role,
          session.restriction,
          session.adminLevel,
          session.adminOrganizationId,
          session.engineerOrganizationId,
          session.customerOrganizationId,
        ]);
  return (
    <PageNavigationProvider key={scope} scope={scope}>
      <AppLayoutContent {...props} />
    </PageNavigationProvider>
  );
}

function AppLayoutContent({ children }: AppLayoutProps) {
  const [isNavCollapsed, setIsNavCollapsed] = useState(false);
  const [isOverlayViewport, setIsOverlayViewport] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(OVERLAY_NAV_VIEWPORT_QUERY).matches,
  );
  const [isSidecarOpen, setIsSidecarOpen] = useState(false);
  const [entryExpanded, setEntryExpanded] = useState(false);
  const entryExpandedRef = useRef(false);
  const [isRouteEntering, setIsRouteEntering] = useState(false);
  const [isRouteLeaving, setIsRouteLeaving] = useState(false);
  const [isRouteDwelling, setIsRouteDwelling] = useState(false);
  const triggerRef = useRef<HTMLAnchorElement | HTMLButtonElement | null>(null);
  const navToggleRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
  // 覆盖式导航中的同页签跳转意图：点击发生在路由落地之前，
  // 记录后在目标路由挂载时收起覆盖层（第六轮 P2）。
  const pendingOverlayNavCloseRef = useRef(false);
  const wasSidecarOpenRef = useRef(isSidecarOpen);
  const [showShortcutHint, setShowShortcutHint] = useState(() =>
    typeof document === 'undefined'
      ? false
      : document.hasFocus() && document.visibilityState === 'visible',
  );
  const { fontScale, setFontScale } = useTheme();
  const { t } = useI18n();
  const { session } = useAuthSession();
  const location = useLocation();
  const lastPathnameRef = useRef(location.pathname);
  const sidebarNavClickRef = useRef(false);
  const navLeaveTimerRef = useRef<number | null>(null);
  const navDwellTimerRef = useRef<number | null>(null);
  const navEnterTimerRef = useRef<number | null>(null);
  // U06/B02：导航项标签元素引用，用于测量文字是否真的溢出。
  // 只有确实溢出的项才标记 data-label-overflow，文字短时不会出现无意义动画。
  const navLabelElementsRef = useRef(new Map<string, HTMLSpanElement>());
  const navigate = useNavigate();
  const activeRole = session?.role ?? null;
  // 知识库页工作区变体按精确路由开启（PR3 R7），不用前缀匹配避免误伤其他页面
  const isKnowledgeBasePage = location.pathname === KNOWLEDGE_BASE_PATH;
  // 历史维修记录列表工作区变体同样按精确路由开启（PR5 整页计划）：新增/详情路由不继承
  const isReferenceLibraryPage = location.pathname === REFERENCE_LIBRARY_PATH;
  // 登录 / 注册页共用独立壳层（注册页按 /register/ 前缀）
  const isAuthLandingPage =
    location.pathname === LOGIN_PATH || location.pathname.startsWith(REGISTER_PATH_PREFIX);
  const adminScope = session ? resolveAuthSessionAdminScope(session) : 'NONE';
  const navigationItems = useMemo(
    () => resolveNavigationItems(getNavigationItems(undefined, activeRole, adminScope), t),
    [activeRole, adminScope, t],
  );
  const pageOrigins = usePageOrigins();
  const activeNavigationPath = useMemo(
    () =>
      resolveActiveNavigationPath(
        location.pathname,
        navigationItems,
        pageOrigins.map(({ path }) => path),
      ),
    [location.pathname, navigationItems, pageOrigins],
  );
  const activeGroup = navigationItems.find((item) => item.path === activeNavigationPath)?.groupKey;
  const groupedSidebar = navigationItems.some((item) => item.groupKey !== undefined);
  const [dismissedGroupLocation, setDismissedGroupLocation] = useState<string | null>(null);
  if (dismissedGroupLocation !== null && dismissedGroupLocation !== location.key) {
    setDismissedGroupLocation(null);
  }
  const expandedGroup =
    isNavCollapsed || dismissedGroupLocation === location.key ? undefined : activeGroup;
  const routeCandidates = useMemo(
    () => navigationItems.map((item) => toRouteCandidate(item)),
    [navigationItems],
  );
  // 覆盖式导航仅在「窄视口 + 侧栏展开」时成立：此时工作区整体 inert，
  // 桌面（>768px）与窄屏折叠态都不受限制。
  const isOverlayNavOpen = isOverlayViewport && !isNavCollapsed;

  useEffect(() => {
    const narrowQuery = window.matchMedia(NARROW_VIEWPORT_QUERY);

    function syncCollapsedFromViewport() {
      setIsNavCollapsed(narrowQuery.matches);
    }

    syncCollapsedFromViewport();
    narrowQuery.addEventListener('change', syncCollapsedFromViewport);

    return () => {
      narrowQuery.removeEventListener('change', syncCollapsedFromViewport);
    };
  }, []);

  useEffect(() => {
    const overlayQuery = window.matchMedia(OVERLAY_NAV_VIEWPORT_QUERY);

    function syncOverlayViewport() {
      setIsOverlayViewport(overlayQuery.matches);
    }

    syncOverlayViewport();
    overlayQuery.addEventListener('change', syncOverlayViewport);

    return () => {
      overlayQuery.removeEventListener('change', syncOverlayViewport);
    };
  }, []);

  useEffect(() => {
    if (wasSidecarOpenRef.current && !isSidecarOpen) {
      triggerRef.current?.focus();
    }

    wasSidecarOpenRef.current = isSidecarOpen;
  }, [isSidecarOpen]);

  useEffect(() => {
    function syncPageFocus() {
      setShowShortcutHint(document.hasFocus() && document.visibilityState === 'visible');
    }

    syncPageFocus();
    window.addEventListener('focus', syncPageFocus);
    window.addEventListener('blur', syncPageFocus);
    document.addEventListener('visibilitychange', syncPageFocus);

    return () => {
      window.removeEventListener('focus', syncPageFocus);
      window.removeEventListener('blur', syncPageFocus);
      document.removeEventListener('visibilitychange', syncPageFocus);
    };
  }, []);

  // 紫青成品切页动效：只有左侧导航点击设置来源标记后才播放；首进、页内选择、
  // 查询参数、浏览器前进后退都不触发。动画只改 opacity/transform，不改字体与布局。
  useEffect(() => {
    if (lastPathnameRef.current === location.pathname) {
      return;
    }

    lastPathnameRef.current = location.pathname;

    if (!sidebarNavClickRef.current) {
      return;
    }

    sidebarNavClickRef.current = false;
  }, [location.pathname]);

  useEffect(
    () => () => {
      if (navLeaveTimerRef.current !== null) {
        window.clearTimeout(navLeaveTimerRef.current);
      }
      if (navDwellTimerRef.current !== null) {
        window.clearTimeout(navDwellTimerRef.current);
      }
      if (navEnterTimerRef.current !== null) {
        window.clearTimeout(navEnterTimerRef.current);
      }
    },
    [],
  );

  // U06/B02/B03：测量每个导航项标签的横向溢出量。
  // 溢出量写入 --nav-label-shift 供 CSS 滚动动画使用；减少动态效果下不标记，
  // 完整名称仍由标签 title 与链接文本（可访问名称）承担。
  // 依赖 navigationItems（语言切换）、fontScale（字号档位）与折叠态，
  // 切换语言/字号/折叠后重新测量；ResizeObserver 与窗口 resize 覆盖容器宽度变化。
  useEffect(() => {
    function measureNavLabelOverflow() {
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      navLabelElementsRef.current.forEach((element) => {
        const item = element.closest<HTMLElement>('.app-nav-item');

        if (!item) {
          return;
        }

        const text = element.querySelector<HTMLElement>('.app-nav-item-label-text');
        const overflow = (text?.scrollWidth ?? 0) - element.clientWidth;

        if (overflow > 1 && !reduceMotion) {
          item.setAttribute('data-label-overflow', 'true');
          item.style.setProperty('--nav-label-shift', `${overflow}px`);
        } else {
          item.removeAttribute('data-label-overflow');
          item.style.removeProperty('--nav-label-shift');
        }
      });
    }

    measureNavLabelOverflow();

    const observer = new ResizeObserver(measureNavLabelOverflow);
    navLabelElementsRef.current.forEach((element) => observer.observe(element));
    window.addEventListener('resize', measureNavLabelOverflow);
    // 字体晚于首次测量加载完成会改变 scrollWidth，字体就绪后补测一次。
    void document.fonts?.ready.then(measureNavLabelOverflow).catch(() => {});

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measureNavLabelOverflow);
    };
  }, [navigationItems, fontScale, isNavCollapsed, expandedGroup]);

  // 可操作卡片的指针高光跟随指针位置；伪元素不拦截交互，不克隆输入节点。
  useEffect(() => {
    if (isAuthLandingPage) {
      return;
    }

    const root = document.querySelector<HTMLElement>('.app-main');

    if (!root) {
      return;
    }

    function handlePointerMove(event: PointerEvent) {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        '.quick-entry,.activity-item,.reference-grouped-item',
      );

      if (!target) {
        return;
      }

      const rect = target.getBoundingClientRect();
      target.style.setProperty('--kdm-x', `${event.clientX - rect.left}px`);
      target.style.setProperty('--kdm-y', `${event.clientY - rect.top}px`);
    }

    root.addEventListener('pointermove', handlePointerMove, { passive: true });

    return () => root.removeEventListener('pointermove', handlePointerMove);
  }, [isAuthLandingPage]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        entryExpandedRef.current = false;
        setEntryExpanded(false);
        setIsSidecarOpen((previousValue) => !previousValue);
      }
    }

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // 覆盖式导航的键盘关闭：Esc 收起侧栏并把焦点交还同一个展开/收起按钮，
  // 收起后工作区不再 inert，Tab 可继续进入被覆盖过的表单。
  useEffect(() => {
    if (!isOverlayNavOpen) {
      return;
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') {
        return;
      }

      event.preventDefault();
      setIsNavCollapsed(true);
      navToggleRef.current?.focus();
    }

    window.addEventListener('keydown', handleEscape);

    return () => {
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isOverlayNavOpen]);

  // 路由落地后收起覆盖式导航（第六轮 P2）：点击意图在跳转前记录，
  // 目标路由挂载时消费，使工作区不再被 inert 挡住；Esc / 开关按钮行为不受影响。
  useEffect(() => {
    if (!pendingOverlayNavCloseRef.current) {
      return;
    }

    pendingOverlayNavCloseRef.current = false;
    setIsNavCollapsed(true);
  }, [location.key]);

  // 启动 / 刷新时按服务端复核结果校对会话限制状态：账号在别处被要求改密、
  // 工程师申请在别处被审批等变化会同步到路由落地，避免停留在过期页面。
  // 认证失效由全局 GraphQL ingress 统一收口，这里只静默失败。
  useEffect(() => {
    void refreshCurrentAuthSessionIdentity().catch(() => {});
  }, []);

  // 限制状态与当前路径的一致性兜底：受限会话只允许停留 /restricted，限制解除后
  // 从 /restricted 回到对应角色主页。正常导航由 route-guards 在进入前决定，
  // 这里只覆盖「页面停留期间会话状态被服务端刷新」的场景。
  useEffect(() => {
    if (!session) {
      return;
    }

    const restricted = isAuthSessionRestricted(session);

    if (restricted && location.pathname !== AUTH_SESSION_RESTRICTED_PATH) {
      navigate(AUTH_SESSION_RESTRICTED_PATH, { replace: true });
      return;
    }

    if (!restricted && location.pathname === AUTH_SESSION_RESTRICTED_PATH) {
      navigate(resolveAuthSessionHomePath(session.role), { replace: true });
    }
  }, [location.pathname, navigate, session]);

  // 覆盖式导航里的同页签跳转意图：仅记录，不拦截 Link 的跳转与路由守卫。
  // Ctrl/Cmd/Shift 等修饰键与中键属于新标签页/新窗口操作，保持原行为。
  function handleOverlayNavIntent(event: MouseEvent<HTMLAnchorElement>) {
    if (!isOverlayNavOpen || event.defaultPrevented) {
      return;
    }

    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }

    pendingOverlayNavCloseRef.current = true;
  }

  function handleSidebarNavClick(event: MouseEvent<HTMLAnchorElement>, path: string) {
    handleOverlayNavIntent(event);

    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      path === activeNavigationPath
    ) {
      return;
    }

    event.preventDefault();
    runSidebarTransition(path);
  }

  function runSidebarTransition(path: string) {
    if (navLeaveTimerRef.current !== null) {
      window.clearTimeout(navLeaveTimerRef.current);
    }
    if (navDwellTimerRef.current !== null) {
      window.clearTimeout(navDwellTimerRef.current);
      navDwellTimerRef.current = null;
    }
    if (navEnterTimerRef.current !== null) {
      window.clearTimeout(navEnterTimerRef.current);
      navEnterTimerRef.current = null;
    }

    // 存在页面级未保存守卫时直接交给 useBlocker 裁决；守卫取消时不得先播放离场。
    if (document.body.dataset.unsavedChanges === 'true') {
      sidebarNavClickRef.current = false;
      setIsRouteDwelling(false);
      navigate(path);
      return;
    }

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      sidebarNavClickRef.current = false;
      setIsRouteLeaving(false);
      setIsRouteDwelling(false);
      setIsRouteEntering(false);
      navigate(path);
      return;
    }

    sidebarNavClickRef.current = true;
    setIsRouteDwelling(false);
    setIsRouteLeaving(true);
    navLeaveTimerRef.current = window.setTimeout(() => {
      navLeaveTimerRef.current = null;
      setIsRouteLeaving(false);
      // 第八轮 S02：按 Demo 恢复旧页淡出后的 80ms 背景停留。
      // 160ms 离场 + 80ms 停留 = 240ms 起进入新页，与 Demo incoming delay 对齐。
      setIsRouteDwelling(true);
      navDwellTimerRef.current = window.setTimeout(() => {
        navDwellTimerRef.current = null;
        navigate(path);
        setIsRouteDwelling(false);
        setIsRouteEntering(true);
        // 分块入场起点后移到 240ms；最晚一块 350ms 延迟 + 800ms 动画，
        // 因此从进入态起算清除不得早于 1150ms。
        navEnterTimerRef.current = window.setTimeout(() => {
          setIsRouteEntering(false);
          navEnterTimerRef.current = null;
        }, 1150);
      }, 80);
    }, 160);
  }

  function renderNavLabel(id: string, label: string) {
    return (
      <span
        className="app-nav-item-label"
        ref={(element) => {
          if (element) navLabelElementsRef.current.set(id, element);
          else navLabelElementsRef.current.delete(id);
        }}
        title={label}
      >
        <span className="app-nav-item-label-text">{label}</span>
      </span>
    );
  }

  function renderNavLink(item: ResolvedNavigationItem) {
    const selected = item.path === activeNavigationPath;
    return (
      <Link
        aria-current={selected ? 'page' : undefined}
        aria-label={item.label}
        className={`app-nav-item${selected ? ' app-nav-item--active' : ''}`}
        key={item.id}
        onClick={(event) => handleSidebarNavClick(event, item.path)}
        title={item.description}
        to={item.path}
      >
        <span aria-hidden="true">{NAV_ITEM_ICONS[item.id] ?? FALLBACK_NAV_ICON}</span>
        {renderNavLabel(item.id, item.label)}
      </Link>
    );
  }

  function renderNavigationEntry(item: ResolvedNavigationItem, index: number) {
    const group = item.groupKey;
    if (!group) {
      // Keep developer tools in the route catalog, not in grouped business sidebars.
      return !groupedSidebar || item.id === 'home' ? renderNavLink(item) : null;
    }
    if (navigationItems[index - 1]?.groupKey === group) return null;
    const label = t(group);
    const expanded = group === expandedGroup;
    const panelId = `side-nav-children-${item.id}`;
    const groupIcon = NAV_GROUP_ICONS[group];
    return (
      <div className="app-nav-group" key={group}>
        <button
          aria-controls={panelId}
          aria-expanded={expanded}
          aria-label={label}
          className={`app-nav-item app-nav-group-toggle${activeGroup === group && !expanded ? ' app-nav-item--active' : ''}`}
          onClick={() => {
            if (expanded) {
              setDismissedGroupLocation(location.key);
              return;
            }
            setDismissedGroupLocation(null);
            if (isNavCollapsed) setIsNavCollapsed(false);
            if (location.pathname !== item.path) runSidebarTransition(item.path);
          }}
          title={label}
          type="button"
        >
          <span aria-hidden="true">{groupIcon ?? FALLBACK_NAV_ICON}</span>
          {renderNavLabel(`group-${item.id}`, label)}
          {isNavCollapsed ? null : (
            <span aria-hidden="true" className="app-nav-group-indicator">
              <RightOutlined />
            </span>
          )}
        </button>
        <div
          aria-hidden={!expanded}
          className="app-nav-group-children"
          data-expanded={expanded}
          id={panelId}
          inert={!expanded}
        >
          <div className="app-nav-group-links">
            {navigationItems.filter((entry) => entry.groupKey === group).map(renderNavLink)}
          </div>
        </div>
      </div>
    );
  }

  const workspaceClassName = isKnowledgeBasePage
    ? 'app-workspace app-workspace--knowledge-base'
    : isReferenceLibraryPage
      ? 'app-workspace app-workspace--reference-library'
      : 'app-workspace';
  const mainClassName = isKnowledgeBasePage
    ? 'app-main app-main--knowledge-base'
    : isReferenceLibraryPage
      ? 'app-main app-main--reference-library'
      : 'app-main';

  // 登录 / 注册页壳层：白底工作台侧栏、字号档位与 AI 入口都不渲染，只保留整页灰蓝底、
  // 固定在左上角的项目品牌与双栏主体（品牌沿用侧栏同一个 .brand-mark 与同一组
  // 颜色 Token；标识与名称之间只加一条细竖分隔线，不出现英文副标题）。
  if (isAuthLandingPage) {
    return (
      <div className={`app-shell login-shell ${APP_THEME_CSS_VAR_KEY}`}>
        <div className="login-brand">
          <span aria-hidden="true" className="brand-mark">
            LF
          </span>
          <span aria-hidden="true" className="login-brand-divider" />
          <span className="login-brand-name">{t('layout.brand')}</span>
          {/* 生产补齐原型缺口的唯一语言入口：登录 / 注册页也可切换语言 */}
          <LanguageSwitch />
        </div>
        <main className="login-workspace">{children ?? <Outlet />}</main>
      </div>
    );
  }

  return (
    <div className={`app-shell ${APP_THEME_CSS_VAR_KEY}`}>
      <aside className={`app-sidebar${isNavCollapsed ? ' app-sidebar--collapsed' : ''}`}>
        <div className="app-sidebar-brand">
          <Link className="app-sidebar-brand-link" to="/">
            {/* LF 标记：32×32、圆角 8px、深板岩底白色粗体，对齐原型品牌标识（色值见
                index.css 的 --brand-mark-* Token 与基准表）；文字为装饰性字形
                （aria-hidden），项目真名由右侧两级文字承担 */}
            <span aria-hidden="true" className="brand-mark">
              LF
            </span>
            {isNavCollapsed ? null : (
              <span className="app-sidebar-brand-text">
                {/* U06/B01：侧栏品牌用专用键——英文显示 Lithography（副行保留
                    Service Platform），中文保持原品牌名；登录/注册页仍用完整
                    layout.brand，不受此处影响 */}
                <span className="app-sidebar-brand-name">{t('layout.sidebarBrandName')}</span>
                {/* 品牌辅行：装饰性英文小字，对齐基准品牌区两级文字层级 */}
                <span className="app-sidebar-brand-subname">Service Platform</span>
              </span>
            )}
          </Link>
          <span className="app-sidebar-collapse-button">
            <Button
              aria-label={isNavCollapsed ? t('layout.expandNav') : t('layout.collapseNav')}
              icon={isNavCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              ref={navToggleRef}
              size="small"
              type="text"
              onClick={() => setIsNavCollapsed((previousValue) => !previousValue)}
            />
          </span>
        </div>

        <nav aria-label={t('layout.mainNav')} className="app-sidebar-nav">
          {navigationItems.map(renderNavigationEntry)}
        </nav>

        {/* Demo 美化后基准：字号档位在左、语言在右，同处用户区上方一行（第二轮 R15） */}
        {isNavCollapsed ? null : (
          <div className="app-font-scale-area">
            <div className="app-controls-row">
              <div className="app-font-scale-control">
                <Segmented
                  onChange={(value) => {
                    if (value === 'compact' || value === 'standard' || value === 'comfortable') {
                      setFontScale(value);
                    }
                  }}
                  options={FONT_SCALE_OPTIONS}
                  size="small"
                  value={fontScale}
                />
              </div>
              <div className="app-language-row">
                <LanguageSwitch />
              </div>
            </div>
          </div>
        )}

        <div className="app-sidebar-footer">
          {/* 折叠态（含 ≤1024px 窄屏默认折叠）：语言入口收敛为图标按钮，保证可达 */}
          {isNavCollapsed ? (
            <div className="app-language-row">
              <LanguageSwitch variant="icon" />
            </div>
          ) : null}
          {session ? (
            <div className="app-user-card">
              {!isNavCollapsed ? (
                /* 头像取真实会话昵称首字符（装饰性，aria-hidden）；无假身份信息。
                   视觉配方来自公共 .user-avatar（基准表 2.2/2.4），尺寸档 --md = 38×38 */
                <span
                  aria-hidden="true"
                  className="app-user-card-avatar user-avatar user-avatar--md"
                >
                  {(session.userInfo?.nickname ?? t('layout.userFallback'))
                    .trim()
                    .charAt(0)
                    .toUpperCase()}
                </span>
              ) : null}
              <div className="app-user-card-info">
                {/* U07/B04：完整昵称保留在 title 中，长昵称被省略号裁切后仍可查看全文 */}
                <span
                  className="app-user-card-name"
                  title={session.userInfo?.nickname ?? t('layout.currentUser')}
                >
                  {session.userInfo?.nickname ?? t('layout.currentUser')}
                </span>
                <span className="app-user-card-role">{t(ROLE_LABEL_KEYS[session.role])}</span>
              </div>
              <div className="app-user-card-actions">
                {/* U07/B05：侧栏展开/折叠均为紧凑圆形图标按钮，点击先出确认弹窗 */}
                <LogoutButton iconOnly />
              </div>
            </div>
          ) : null}
        </div>
      </aside>

      {/* 工作区先占余宽（原型 workspace-page：渐变+22px 上距），内容再入 1280px 内层；
          知识库页按精确路由切换纯色铺满变体，其余页面保持通用基准（PR3 R7）。
          覆盖式导航展开期间整体 inert：被覆盖的表单保持挂载但暂时不可命中与聚焦。 */}
      <main className={workspaceClassName} inert={isOverlayNavOpen}>
        <div
          className={mainClassName}
          data-route-transition={
            isRouteLeaving
              ? 'leaving'
              : isRouteDwelling
                ? 'dwell'
                : isRouteEntering
                  ? 'entering'
                  : undefined
          }
        >
          {/* 资格生效的批准结果门：在工作台内容挂载前用服务端事实确认本人批准结果，
              确认后由用户显式「进入工作台」；门本身不改变路由授权。 */}
          <EngineerApprovalGate>{children ?? <Outlet />}</EngineerApprovalGate>
        </div>
      </main>

      {!isSidecarOpen ? (
        <div
          className="entry-trigger-shell"
          data-entry-expanded={entryExpanded ? 'true' : 'false'}
          data-entry-open="false"
          onMouseLeave={(event) => {
            // 点击展开只是临时展开；鼠标离开应收回到贴边态，等待下一次点击再打开面板。
            // 点击后按钮仍持有 focus-within，需一并解除指针造成的焦点展开。
            const active = document.activeElement;
            if (active instanceof HTMLElement && event.currentTarget.contains(active)) {
              active.blur();
            }
            entryExpandedRef.current = false;
            setEntryExpanded(false);
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              entryExpandedRef.current = false;
              setEntryExpanded(false);
            }
          }}
        >
          <Button
            ref={triggerRef}
            aria-label={t('layout.aiEntry')}
            aria-keyshortcuts="Alt+K"
            shape="round"
            size="large"
            type="primary"
            onClick={() => {
              if (entryExpandedRef.current) {
                entryExpandedRef.current = false;
                setEntryExpanded(false);
                setIsSidecarOpen(true);
                return;
              }
              entryExpandedRef.current = true;
              setEntryExpanded(true);
            }}
          >
            <div className="flex items-center gap-2">
              <EntryAccentGlyph inverse />
              <span>AI</span>
              {showShortcutHint ? <span className="entry-trigger-shortcut">Alt+K</span> : null}
            </div>
          </Button>
        </div>
      ) : null}

      <AigcSidecar
        onClose={() => {
          entryExpandedRef.current = false;
          setEntryExpanded(false);
          setIsSidecarOpen(false);
        }}
        onNavigate={(path) => {
          navigate(path);
          entryExpandedRef.current = false;
          setEntryExpanded(false);
          setIsSidecarOpen(false);
        }}
        open={isSidecarOpen}
        routeCandidates={routeCandidates}
      />
    </div>
  );
}
