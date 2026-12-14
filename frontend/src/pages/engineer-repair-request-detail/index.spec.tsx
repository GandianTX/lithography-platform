// src/pages/engineer-repair-request-detail/index.spec.tsx
// @vitest-environment jsdom

/**
 * 工程师维修申请详情页「页面接线」测试。
 *
 * 职责划分（依赖规则的公开 API 约束）：
 * - 本文件只验证 page 层装配：会话角色 → canHandleAsEngineer 布尔、
 *   路由参数解析 → requestId（非法归一 null）、key 随参数隔离重建；
 *   仅 mock 公开 barrel（@/features/repair-request）与 auth-session 边界，
 *   不触碰 feature 内部（infrastructure/application）模块。
 * - 详情加载、接单流程、冲突反馈等行为职责在 feature 层测试：
 *   ui/engineer-repair-request-detail-panel.spec.tsx、
 *   application/use-engineer-repair-request-detail-flow.spec.ts、
 *   application/use-engineer-repair-request-detail.spec.ts、
 *   infrastructure/engineer-repair-request-adapter.spec.ts。
 * - 浏览器全链路行为由 e2e/engineer-repair-request-flow.spec.ts 覆盖。
 */

import { useEffect } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EngineerRepairRequestDetailPage } from './index';

const { navigateMock, useParamsMock, authSessionViewMock, sessionIdentityMock, panelMountLog } =
  vi.hoisted(() => ({
    navigateMock: vi.fn(),
    useParamsMock: vi.fn(),
    authSessionViewMock: vi.fn(),
    sessionIdentityMock: vi.fn(),
    panelMountLog: [] as Array<{
      canHandleAsEngineer: boolean;
      requestId: number | null;
      scopeKey: string | undefined;
    }>,
  }));

vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();

  return {
    ...actual,
    useLocation: () => ({
      pathname: '/test-entry',
      search: '',
      hash: '',
      state: null,
      key: expect.getState().currentTestName ?? 'test',
    }),
    useNavigate: () => navigateMock,
    useParams: () => useParamsMock(),
  };
});

// 只提供会话角色输入（与客户首页测试同一先例），放行判断等其余实现保留真实
vi.mock('@/features/auth-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth-session')>();

  return {
    ...actual,
    useAuthSession: () => authSessionViewMock(),
    sampleCurrentAuthSessionIdentity: () => sessionIdentityMock(),
  };
});

// 只 mock feature 公开 barrel 的面板出口：接线测试不深入 feature 内部模块
vi.mock('@/features/repair-request', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/repair-request')>();

  function PanelStub(props: {
    canHandleAsEngineer: boolean;
    onClosureReadbackConfirmed?: () => void;
    requestId: number | null;
    scopeKey?: string;
  }) {
    const { canHandleAsEngineer, onClosureReadbackConfirmed, requestId, scopeKey } = props;
    // 仅在挂载/身份变化时记录：key 变化触发重挂载，log 长度即可区分重建与复用
    useEffect(() => {
      panelMountLog.push({ canHandleAsEngineer, requestId, scopeKey });
    }, [canHandleAsEngineer, requestId, scopeKey]);

    // U08/D02 接线验证入口：模拟「结单成功 + 回读确认成功」的既有链路通知
    return (
      <button onClick={() => onClosureReadbackConfirmed?.()} type="button">
        closure-readback-confirmed-trigger
      </button>
    );
  }

  return { ...actual, EngineerRepairRequestDetailPanel: PanelStub };
});

// 总结入口卡片同样只 mock 公开 barrel 出口：记录页面传入的 refreshToken 与挂载代次
const cardMountLog: Array<{ refreshToken: number; repairRequestId: number }> = [];
vi.mock('@/features/maintenance-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/maintenance-report')>();

  function CardStub(props: { refreshToken?: number; repairRequestId: number }) {
    const { refreshToken = 0, repairRequestId } = props;

    useEffect(() => {
      cardMountLog.push({ refreshToken, repairRequestId });
    }, [refreshToken, repairRequestId]);

    return null;
  }

  return { ...actual, WorkOrderSummaryEntryCard: CardStub };
});

type SessionRole = 'CUSTOMER' | 'ENGINEER' | 'SUPER_ADMIN';

function setRole(role: SessionRole) {
  authSessionViewMock.mockReturnValue({
    session: { accountId: 900101, role, userInfo: null },
    status: 'authenticated',
  });
}

function setRouteParam(requestId: string | undefined) {
  useParamsMock.mockReturnValue({ requestId });
}

beforeEach(() => {
  panelMountLog.length = 0;
  cardMountLog.length = 0;
  navigateMock.mockReset();
  useParamsMock.mockReset();
  authSessionViewMock.mockReset();
  sessionIdentityMock.mockReset();
  sessionIdentityMock.mockReturnValue({ accountId: 900101, epoch: 7 });
});

describe('页面接线：会话角色 → canHandleAsEngineer', () => {
  it('ENGINEER 可接单：canHandleAsEngineer=true 传入面板', () => {
    setRole('ENGINEER');
    setRouteParam('21');

    render(<EngineerRepairRequestDetailPage />);

    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: true, requestId: 21, scopeKey: '900101:7' },
    ]);
  });

  it('SUPER_ADMIN 只读：面板仍装配，但 canHandleAsEngineer=false（读权限继承不等于接单权限）', () => {
    setRole('SUPER_ADMIN');
    setRouteParam('21');

    render(<EngineerRepairRequestDetailPage />);

    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: false, requestId: 21, scopeKey: '900101:7' },
    ]);
  });

  it('CUSTOMER 同样 canHandleAsEngineer=false，判断由页面生产代码决定', () => {
    setRole('CUSTOMER');
    setRouteParam('21');

    render(<EngineerRepairRequestDetailPage />);

    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: false, requestId: 21, scopeKey: '900101:7' },
    ]);
  });
});

describe('页面接线：路由参数解析', () => {
  it.each([
    ['非正整数归一为 null（0）', '0', null],
    ['负数归一为 null', '-3', null],
    ['非数字归一为 null', 'abc', null],
    ['缺失归一为 null', undefined, null],
  ])('%s', (_label, raw, expected) => {
    setRole('ENGINEER');
    setRouteParam(raw);

    render(<EngineerRepairRequestDetailPage />);

    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: true, requestId: expected, scopeKey: '900101:7' },
    ]);
  });

  it('页面标题来自 PageHeader 装配', () => {
    setRole('ENGINEER');
    setRouteParam('21');

    render(<EngineerRepairRequestDetailPage />);

    expect(screen.getByText('维修申请详情')).toBeTruthy();
  });
});

describe('页面接线：key 随路由参数隔离重建', () => {
  it('参数直接变化时重挂载面板，上一申请的实例状态不带到下一申请', () => {
    setRole('ENGINEER');
    setRouteParam('21');

    const { rerender } = render(<EngineerRepairRequestDetailPage />);
    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: true, requestId: 21, scopeKey: '900101:7' },
    ]);

    // 同一路由由 21 直接切到 22（不经返回列表重新挂载）
    setRouteParam('22');
    rerender(<EngineerRepairRequestDetailPage />);

    // 重挂载产生第二条挂载记录，且新实例拿到新参数
    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: true, requestId: 21, scopeKey: '900101:7' },
      { canHandleAsEngineer: true, requestId: 22, scopeKey: '900101:7' },
    ]);
  });
});

describe('页面接线：scopeKey 取账号 + 会话代次', () => {
  it('同一工单上会话代次变化时传入新的 scopeKey，不把旧会话事实当成新会话', () => {
    setRole('ENGINEER');
    setRouteParam('21');

    const { rerender } = render(<EngineerRepairRequestDetailPage />);
    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: true, requestId: 21, scopeKey: '900101:7' },
    ]);

    // 同账号重新登录：accountId 不变、会话代次变化
    sessionIdentityMock.mockReturnValue({ accountId: 900101, epoch: 8 });
    rerender(<EngineerRepairRequestDetailPage />);

    expect(panelMountLog).toEqual([
      { canHandleAsEngineer: true, requestId: 21, scopeKey: '900101:7' },
      { canHandleAsEngineer: true, requestId: 21, scopeKey: '900101:8' },
    ]);
  });
});

// U08/D02–D03：结单后总结入口的窄刷新信号与卡片实例隔离
describe('页面接线：结单回读确认 → 总结入口刷新信号', () => {
  it('回读确认通知推进 refreshToken，总结入口无需页面刷新即可重查资格', () => {
    setRole('ENGINEER');
    setRouteParam('21');

    render(<EngineerRepairRequestDetailPage />);

    expect(cardMountLog).toEqual([{ refreshToken: 0, repairRequestId: 21 }]);

    // 模拟既有链路：结单 mutation 成功 + 详情回读确认成功
    fireEvent.click(screen.getByRole('button', { name: 'closure-readback-confirmed-trigger' }));

    // 卡片收到推进后的 token：由卡片自身重新查询服务端资格（读请求）
    expect(cardMountLog).toEqual([
      { refreshToken: 0, repairRequestId: 21 },
      { refreshToken: 1, repairRequestId: 21 },
    ]);
  });

  it('会话代次变化时总结入口实例重建，旧会话的刷新信号与查询不进入新上下文', () => {
    setRole('ENGINEER');
    setRouteParam('21');

    const { rerender } = render(<EngineerRepairRequestDetailPage />);

    fireEvent.click(screen.getByRole('button', { name: 'closure-readback-confirmed-trigger' }));
    expect(cardMountLog).toEqual([
      { refreshToken: 0, repairRequestId: 21 },
      { refreshToken: 1, repairRequestId: 21 },
    ]);

    // 同账号新会话：卡片 key 含 sessionScopeKey，实例重建并重新查询；
    // 页面级 token 状态延续但新实例挂载即查询，旧查询随旧实例卸载被取消
    sessionIdentityMock.mockReturnValue({ accountId: 900101, epoch: 8 });
    rerender(<EngineerRepairRequestDetailPage />);

    expect(cardMountLog).toEqual([
      { refreshToken: 0, repairRequestId: 21 },
      { refreshToken: 1, repairRequestId: 21 },
      { refreshToken: 1, repairRequestId: 21 },
    ]);
  });

  it('非工程师（SUPER_ADMIN/CUSTOMER）不装配总结入口', () => {
    setRole('SUPER_ADMIN');
    setRouteParam('21');

    render(<EngineerRepairRequestDetailPage />);

    expect(cardMountLog).toEqual([]);
  });
});
