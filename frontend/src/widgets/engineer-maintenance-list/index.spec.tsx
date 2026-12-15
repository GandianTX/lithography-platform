// src/widgets/engineer-maintenance-list/index.spec.tsx

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import { EngineerMaintenanceList } from './index';
import {
  loadMaintenancePage,
  type MaintenanceRow,
  MaintenanceSnapshotError,
} from './load-maintenance-page';

vi.mock('./load-maintenance-page', async (original) => ({
  ...(await original<typeof import('./load-maintenance-page')>()),
  loadMaintenancePage: vi.fn(),
}));
vi.mock('@/features/repair-request', async () => {
  const progress = await import('@/features/repair-request/ui/work-order-progress-cell');
  return {
    ENGINEER_REPAIR_REQUEST_DETAIL_PATH: '/engineer/repair-requests/',
    WorkOrderProgressCell: progress.WorkOrderProgressCell,
    fetchEquipmentModels: vi.fn(async () => []),
    onEngineerRepairListsInvalidated: () => () => undefined,
  };
});

const request = (id: number, status: string | null | undefined, result: string | null = null) =>
  ({
    kind: 'REQUEST',
    record: {
      id,
      requestNo: `RR-${id}`,
      customerNickname: '测试客户',
      createdAt: '2026-12-15T10:00:00Z',
      acceptanceViewStatus: 'MINE',
      closureStatus: status,
      closedAt:
        status === 'CLOSED' ? '2026-12-15T11:00:00Z' : status === undefined ? undefined : null,
      handlingStatus: 'COMPLETED',
      handlingResult: result,
      latestResolutionStatus: 'RESOLVED',
      equipmentModel: { modelName: '机型 A', modelCode: 'A-01' },
      errorCode: 'E-1',
      acceptedEngineerNickname: '陈工',
      acceptedAt: '2026-12-15T10:01:00Z',
    },
  }) as MaintenanceRow;
const historical = (id: number, status: 'DRAFT' | 'SUBMITTED') =>
  ({
    kind: 'SUPPLEMENT',
    record: {
      id,
      status,
      title: `测试补档 ${id}`,
      equipmentModelLabel: '历史机型 B',
      updatedAt: '2026-12-15T12:00:00Z',
      publishedDocumentId: status === 'SUBMITTED' ? id : null,
    },
  }) as MaintenanceRow;

describe('engineer maintenance list', () => {
  it('reuses full work-order progress and does not graft it onto reports', async () => {
    vi.mocked(loadMaintenancePage).mockResolvedValue({
      total: 5,
      items: [
        request(11, 'OPEN'),
        request(12, 'CLOSED', 'INTERRUPTED'),
        request(13, undefined),
        historical(11, 'DRAFT'),
        historical(15, 'SUBMITTED'),
      ],
    });
    render(
      <MemoryRouter>
        <EngineerMaintenanceList engineerName="陈工" initialSource="ALL" initialStatus="ALL" />
      </MemoryRouter>,
    );
    const table = await screen.findByRole('table');
    const row = (label: string) => {
      const match = Array.from(table.querySelectorAll('tbody tr')).find((candidate) =>
        candidate.firstElementChild?.textContent?.includes(label),
      );
      if (!(match instanceof HTMLElement)) throw new Error(`Missing row: ${label}`);
      return within(match);
    };
    expect(row('RR-11').getByText('未结单')).toBeInTheDocument();
    expect(row('RR-11').getByText('处理状态：已完成')).toBeInTheDocument();
    expect(row('RR-11').getByText('已解决')).toBeInTheDocument();
    expect(row('RR-12').getByText('已结单 · 维修中断')).toBeInTheDocument();
    expect(row('RR-13').getByText('结单状态未知')).toBeInTheDocument();
    expect(row('测试补档 11').getByText('草稿')).toBeInTheDocument();
    expect(row('测试补档 11').getByText('历史机型 B')).toBeInTheDocument();
    expect(row('测试补档 11').queryByText('未结单')).not.toBeInTheDocument();
    expect(row('测试补档 11').getByRole('link')).toHaveAttribute(
      'href',
      '/engineer/maintenance-records/11',
    );
    expect(row('RR-11').getByRole('link')).toHaveAttribute('href', '/engineer/repair-requests/11');
    expect(row('测试补档 15').getByText('已提交')).toBeInTheDocument();
    const published = row('测试补档 15');
    const cells = published.getAllByRole('cell');
    expect(within(cells[3]).queryByRole('button')).not.toBeInTheDocument();
    expect(within(cells[4]).getByRole('button', { name: '查看正式资料' })).toBeInTheDocument();
    expect(
      row('测试补档 11').queryByRole('button', { name: '查看正式资料' }),
    ).not.toBeInTheDocument();
    expect(row('RR-11').queryByRole('button', { name: '查看正式资料' })).not.toBeInTheDocument();
  });

  it('keeps the same snapshot between pages when a supplement is updated', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => historical(i + 1, 'DRAFT'));
    const fetch = vi.mocked(loadMaintenancePage).mockReset();
    fetch.mockResolvedValueOnce({ total: 12, items: rows });
    fetch.mockResolvedValue({ total: 12, items: [rows[11], ...rows.slice(0, 11)] });
    render(
      <MemoryRouter>
        <EngineerMaintenanceList engineerName="陈工" initialSource="ALL" initialStatus="ALL" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('测试补档 10', { exact: true })).toBeInTheDocument();
    // An edit would move #12 to the top; a fresh second-page read would repeat #10.
    fireEvent.click(screen.getByTitle('2'));
    expect(await screen.findByText('测试补档 12', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('测试补档 11', { exact: true })).toBeInTheDocument();
    expect(screen.queryByText('测试补档 10', { exact: true })).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('gives an explicit refresh action if the initial read changes', async () => {
    const fetch = vi.mocked(loadMaintenancePage).mockReset();
    fetch.mockRejectedValueOnce(new MaintenanceSnapshotError('CHANGED'));
    fetch.mockResolvedValue({ total: 1, items: [historical(15, 'SUBMITTED')] });
    render(
      <MemoryRouter>
        <EngineerMaintenanceList engineerName="陈工" initialSource="ALL" initialStatus="ALL" />
      </MemoryRouter>,
    );
    expect(
      await screen.findByText('读取期间记录有变动。请刷新，从第一页重新查看。'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '刷新列表并返回第一页' }));
    expect(await screen.findByText('测试补档 15')).toBeInTheDocument();
    expect(fetch.mock.lastCall?.[0].page).toBe(1);
  });

  it('reports errors without showing an empty successful list', async () => {
    vi.mocked(loadMaintenancePage).mockRejectedValue(new Error('failed'));
    render(
      <MemoryRouter>
        <EngineerMaintenanceList engineerName="陈工" initialSource="ALL" initialStatus="ALL" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('维修文档列表加载失败，请重试。')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('ignores an old response after navigating away', async () => {
    let resolve: (value: { items: MaintenanceRow[]; total: number }) => void = () => undefined;
    vi.mocked(loadMaintenancePage).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const view = render(
      <MemoryRouter>
        <EngineerMaintenanceList
          key="old"
          engineerName="A"
          initialSource="ALL"
          initialStatus="ALL"
        />
      </MemoryRouter>,
    );
    vi.mocked(loadMaintenancePage).mockResolvedValue({
      total: 1,
      items: [historical(15, 'SUBMITTED')],
    });
    view.rerender(
      <MemoryRouter>
        <EngineerMaintenanceList
          key="new"
          engineerName="B"
          initialSource="SUPPLEMENT"
          initialStatus="ALL"
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText('测试补档 15')).toBeInTheDocument();
    await act(async () => {
      resolve({ total: 1, items: [request(11, 'OPEN')] });
    });
    expect(screen.queryByText('RR-11')).not.toBeInTheDocument();
  });
});
