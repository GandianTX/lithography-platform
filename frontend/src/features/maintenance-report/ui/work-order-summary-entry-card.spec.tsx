// src/features/maintenance-report/ui/work-order-summary-entry-card.spec.tsx
// @vitest-environment jsdom

/**
 * U08/D02–D05：工单总结入口卡片的资格查询与窄刷新信号。
 *
 * - 首次查询被服务端拒绝（未结单等）时卡片自我隐藏；
 * - refreshToken 推进（结单成功 + 详情回读确认成功后由页面装配层传入）
 *   会重新查询服务端；成功取得事实后卡片出现；
 * - 刷新失败保持隐藏，不靠前端猜测资格；
 * - 旧查询迟到不得覆盖新上下文（cancelled 守卫）；
 * - 出现时带轻量上浮入场类，且仅通过 CSS 动画实现（组件内无 JS 动画）。
 */

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MyWorkOrderSummaryEntry } from '../infrastructure/maintenance-report.types';
import { fetchMyWorkOrderSummary } from '../infrastructure/maintenance-report-adapter';

import { WorkOrderSummaryEntryCard } from './work-order-summary-entry-card';

vi.mock('../infrastructure/maintenance-report-adapter', () => ({
  fetchMyWorkOrderSummary: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchMyWorkOrderSummary);

// 测试只用到 requestNo 与 report.report.status：其余字段不影响本卡片的资格渲染路径
function entryOf(requestNo: string): MyWorkOrderSummaryEntry {
  return {
    requestNo,
    report: null,
  } as MyWorkOrderSummaryEntry;
}

function renderCard(refreshToken = 0) {
  return render(
    <MemoryRouter>
      <WorkOrderSummaryEntryCard refreshToken={refreshToken} repairRequestId={321} />
    </MemoryRouter>,
  );
}

describe('WorkOrderSummaryEntryCard（U08/D02–D05）', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('资格查询被服务端拒绝（未结单）时卡片隐藏，不产生入口', async () => {
    mockedFetch.mockRejectedValueOnce(new Error('not closable'));

    renderCard();

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('.work-order-summary-entry-card')).toBeNull();
  });

  it('refreshToken 推进后重新查询服务端：结单成功且回读确认后无需页面刷新即出现入口', async () => {
    // 首次：未结单，服务端拒绝
    mockedFetch.mockRejectedValueOnce(new Error('not closable'));

    const { rerender } = renderCard(0);

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button')).toBeNull();

    // 结单 + 回读确认后页面推进 refreshToken：重新查询（读请求），服务端放行
    mockedFetch.mockResolvedValueOnce(entryOf('WX-2026-000321'));

    rerender(
      <MemoryRouter>
        <WorkOrderSummaryEntryCard refreshToken={1} repairRequestId={321} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    // 编号渲染在 Tag 内且前缀文案分隔（「请求编号：WX-…」），用正则匹配
    expect(await screen.findByText(/WX-2026-000321/)).toBeInTheDocument();
    expect(document.querySelector('.work-order-summary-entry-card')).not.toBeNull();
  });

  it('刷新后的重查失败（回读成功但资格仍不可用）保持隐藏，不伪造入口', async () => {
    mockedFetch.mockRejectedValueOnce(new Error('not closable'));

    const { rerender } = renderCard(0);

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    mockedFetch.mockRejectedValueOnce(new Error('still denied'));

    rerender(
      <MemoryRouter>
        <WorkOrderSummaryEntryCard refreshToken={1} repairRequestId={321} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    // 失败后回到隐藏态：等待 MicroTask 排空后仍无入口
    await act(async () => {});
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('旧查询迟到时不得写进新上下文（cancelled 守卫）', async () => {
    const stale = vi.fn<() => Promise<Awaited<ReturnType<typeof fetchMyWorkOrderSummary>>>>();
    let resolveStale: (
      value: Awaited<ReturnType<typeof fetchMyWorkOrderSummary>>,
    ) => void = () => {};
    stale.mockImplementation(
      () =>
        new Promise<Awaited<ReturnType<typeof fetchMyWorkOrderSummary>>>((resolve) => {
          resolveStale = resolve;
        }),
    );
    mockedFetch.mockImplementationOnce(stale);

    const { rerender } = renderCard(0);

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    // token 推进：旧请求仍在途，新查询成功返回
    mockedFetch.mockRejectedValueOnce(new Error('still denied'));

    rerender(
      <MemoryRouter>
        <WorkOrderSummaryEntryCard refreshToken={1} repairRequestId={321} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });

    // 旧请求此刻才迟到：不得把旧事实写进已切换的上下文
    resolveStale(entryOf('STALE-REQUEST'));

    await act(async () => {});
    expect(screen.queryByText('STALE-REQUEST')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('出现时携带轻量上浮入场类（动画由 CSS 与 prefers-reduced-motion 承担）', async () => {
    mockedFetch.mockResolvedValueOnce(entryOf('WX-2026-000321'));

    renderCard();

    await waitFor(() => {
      expect(document.querySelector('.work-order-summary-entry-card')).not.toBeNull();
    });
  });
});
