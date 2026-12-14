// src/pages/engineer-repair-requests/index.spec.tsx
// @vitest-environment jsdom

/**
 * 工程师维修申请列表页「页面接线」测试。
 *
 * 只验证 page 层装配：查询参数 scope → initialScope（仅接受后端四态合法值，
 * 非法值回落 undefined 由 feature 默认 ALL）；列表行为在 feature 层测试覆盖。
 */

import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EngineerRepairRequestsPage } from './index';

const { searchParamsMock, listPropsLog, navigateMock, locationMock, sessionMock } = vi.hoisted(
  () => ({
    searchParamsMock: vi.fn(),
    navigateMock: vi.fn(),
    locationMock: vi.fn(),
    sessionMock: vi.fn(),
    listPropsLog: [] as Array<{ initialScope: string | undefined }>,
  }),
);

vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();

  return {
    ...actual,
    useLocation: () => locationMock(),
    useNavigate: () => navigateMock,
    useSearchParams: () => searchParamsMock(),
  };
});

vi.mock('@/features/auth-session', () => ({ useAuthSession: () => ({ session: sessionMock() }) }));
vi.mock('@/features/maintenance-report', () => ({
  MaintenanceReportList: () => <p>补档列表组件</p>,
}));
vi.mock('@/features/reference-document', () => ({
  ReferenceDocumentList: () => <p>正式资料组件</p>,
}));

vi.mock('@/features/repair-request', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/repair-request')>();

  function ListStub(props: { initialScope?: string | undefined }) {
    listPropsLog.push({ initialScope: props.initialScope });

    return <p>客户工单组件</p>;
  }

  return { ...actual, EngineerRepairRequestList: ListStub };
});

function setScopeParam(raw: string | null) {
  // useSearchParams 返回 [URLSearchParams, setter]；raw 为 null 表示无查询串
  searchParamsMock.mockReturnValue([new URLSearchParams(raw ?? ''), vi.fn()]);
}

beforeEach(() => {
  listPropsLog.length = 0;
  searchParamsMock.mockReset();
  navigateMock.mockReset();
  locationMock.mockReturnValue({ hash: '' });
  sessionMock.mockReturnValue({ role: 'ENGINEER', accountId: 23, engineerOrganizationId: 4 });
});

describe('EngineerRepairRequestsPage', () => {
  it('无 scope 参数时 initialScope 为 undefined（feature 默认 ALL）', () => {
    setScopeParam(null);

    render(<EngineerRepairRequestsPage />);

    expect(listPropsLog).toEqual([{ initialScope: undefined }]);
    expect(screen.getByText('维护需求')).toBeTruthy();
  });

  it('同一页把维修工单和历史补档分开，新建只放在补档区', () => {
    setScopeParam(null);
    render(<EngineerRepairRequestsPage />);
    const orders = within(screen.getByRole('region', { name: '维修申请' }));
    const supplements = within(screen.getByRole('region', { name: '历史维修补档' }));
    expect(orders.getByText('客户工单组件')).toBeTruthy();
    expect(orders.queryByText('补档列表组件')).toBeNull();
    expect(orders.queryByRole('button', { name: '新增历史维修补档' })).toBeNull();
    expect(supplements.getByText('补档列表组件')).toBeTruthy();
    fireEvent.click(supplements.getByRole('button', { name: '新增历史维修补档' }));
    expect(
      navigateMock.mock.calls.some(([target]) => target === '/engineer/maintenance-records/new'),
    ).toBe(true);
  });

  it('资料详情返回后展开正式资料，资料不混入补档区', () => {
    setScopeParam(null);
    locationMock.mockReturnValue({ hash: '#history-library' });
    render(<EngineerRepairRequestsPage />);
    expect(
      within(screen.getByRole('region', { name: '历史维修记录库' })).getByText('正式资料组件'),
    ).toBeTruthy();
    expect(
      within(screen.getByRole('region', { name: '历史维修补档' })).queryByText('正式资料组件'),
    ).toBeNull();
  });

  it('非工程师浏览维修工单时，不装配工程师补档和资料操作', () => {
    setScopeParam(null);
    sessionMock.mockReturnValue({ role: 'SUPER_ADMIN', accountId: 7 });
    render(<EngineerRepairRequestsPage />);
    expect(screen.getByText('客户工单组件')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '历史维修补档' })).toBeNull();
    expect(screen.queryByRole('region', { name: '历史维修记录库' })).toBeNull();
  });

  it.each([
    ['ALL', '?scope=ALL'],
    ['AVAILABLE', '?scope=AVAILABLE'],
    ['MINE', '?scope=MINE'],
    ['TAKEN_BY_OTHER', '?scope=TAKEN_BY_OTHER'],
  ])('scope=%s 合法时作为 initialScope 传入', (expected, raw) => {
    setScopeParam(raw);

    render(<EngineerRepairRequestsPage />);

    expect(listPropsLog).toEqual([{ initialScope: expected }]);
  });

  it.each(['?scope=OTHER', '?scope=mine', '?scope='])(
    '非法 scope 参数 %s 回落 undefined',
    (raw) => {
      setScopeParam(raw);

      render(<EngineerRepairRequestsPage />);

      expect(listPropsLog).toEqual([{ initialScope: undefined }]);
    },
  );
});
