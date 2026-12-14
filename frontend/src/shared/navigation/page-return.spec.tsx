// src/shared/navigation/page-return.spec.tsx
// @vitest-environment jsdom

import { type ReactNode, useEffect, useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter, Link, MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PageHeader } from '@/shared/ui/page-header';

import { PageNavigationProvider } from './page-navigation-provider';
import {
  readPageOrigins,
  usePageEntryState,
  usePageReturn,
  usePageViewMemory,
} from './page-return';

function List() {
  const entry = usePageEntryState();
  const location = useLocation();
  const { snapshot, save } = usePageViewMemory<number>('test-audit-list');
  return (
    <>
      <p>
        {location.search}
        {location.hash}
      </p>
      <p>页码：{snapshot ?? 1}</p>
      <button onClick={() => save(3)}>记住第 3 页</button>
      <Link state={entry} to="/detail">
        查看详情
      </Link>
    </>
  );
}

function Detail({ edit = false }: { edit?: boolean }) {
  const entry = usePageEntryState();
  const back = usePageReturn(edit ? '/detail' : '/list', '返回');
  return (
    <>
      <PageHeader back={back} title={edit ? '编辑' : '详情'} />
      {edit ? null : (
        <Link state={entry} to="/edit">
          编辑
        </Link>
      )}
    </>
  );
}

const routes = (
  <Routes>
    <Route element={<List />} path="/list" />
    <Route element={<Detail />} path="/detail" />
    <Route element={<Detail edit />} path="/edit" />
  </Routes>
);

afterEach(cleanup);

describe('统一页头返回', () => {
  it('只显示一个带可访问名称的返回按钮，逐层回到原公司、页签、锚点与分页', () => {
    render(
      <MemoryRouter initialEntries={['/list?company=2&section=audit#result']}>
        <PageNavigationProvider scope="test-user">{routes}</PageNavigationProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '记住第 3 页' }));
    fireEvent.click(screen.getByRole('link', { name: '查看详情' }));
    fireEvent.click(screen.getByRole('link', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('heading', { name: '详情' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByText('?company=2&section=audit#result')).toBeInTheDocument();
    expect(screen.getByText('页码：3')).toBeInTheDocument();
  });

  it('直达页使用业务默认返回，不跳出应用', () => {
    render(<MemoryRouter initialEntries={['/detail']}>{routes}</MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('link', { name: '查看详情' })).toBeInTheDocument();
  });

  it('忽略非应用内路径或非法来源', () => {
    expect(
      readPageOrigins({
        pageOrigins: [
          { path: '//external.test', key: 'one' },
          { path: '/\\external.test', key: 'two' },
          { path: 'https://external.test', key: 'three' },
          { path: '/list?company=3', key: 'four' },
        ],
      }),
    ).toEqual([{ path: '/list?company=3', key: 'four' }]);
  });
});

function HistoryNavigation({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <Link to="/landing">离开到起点</Link>
      <button onClick={() => window.history.back()}>浏览器后退</button>
    </>
  );
}

const filteredRequest = vi.fn();

function EngineerListFixture() {
  const entry = usePageEntryState('#history-library');
  const { snapshot, save } = usePageViewMemory<{ keyword: string; page: number }>(
    'engineer-orders',
  );
  const [filter, setFilter] = useState(snapshot ?? { keyword: '', page: 1 });
  const location = useLocation();
  useEffect(() => {
    filteredRequest(filter);
    save(filter);
  }, [filter, save]);
  return (
    <>
      <h1>维修申请</h1>
      <label>
        客户昵称
        <input
          value={filter.keyword}
          onChange={(e) => setFilter({ keyword: e.target.value, page: 1 })}
        />
      </label>
      <button onClick={() => setFilter({ ...filter, page: 3 })}>第 3 页</button>
      <p>页码：{filter.page}</p>
      <p>
        {location.search}
        {location.hash}
      </p>
      <Link state={entry} to="/detail">
        查看详情
      </Link>
    </>
  );
}

function StackFixture({ first = '/list?company=2&section=audit#result' }: { first?: string }) {
  const [scope, setScope] = useState('account-A:engineer:company-1');
  return (
    <>
      <button onClick={() => setScope('account-B:engineer:company-2')}>切换账号</button>
      <PageNavigationProvider key={scope} scope={scope}>
        <HistoryNavigation>
          <Routes>
            <Route path="/landing" element={<Link to={first}>进入列表</Link>} />
            <Route path="/list" element={<List />} />
            <Route path="/filtered-list" element={<EngineerListFixture />} />
            <Route path="/detail" element={<Detail />} />
            <Route path="/edit" element={<Detail edit />} />
          </Routes>
        </HistoryNavigation>
      </PageNavigationProvider>
    </>
  );
}

describe('账号隔离与浏览器历史', () => {
  it('同一历史条目原账号可恢复关键词和页码；切账号后不回显也不发出旧搜索', async () => {
    window.history.replaceState(null, '', '/landing');
    filteredRequest.mockClear();
    render(
      <BrowserRouter>
        <StackFixture first="/filtered-list?section=orders" />
      </BrowserRouter>,
    );
    fireEvent.click(screen.getByRole('link', { name: '进入列表' }));
    fireEvent.change(screen.getByRole('textbox', { name: '客户昵称' }), {
      target: { value: '测试客户甲' },
    });
    fireEvent.click(screen.getByRole('button', { name: '第 3 页' }));
    fireEvent.click(screen.getByRole('link', { name: '查看详情' }));
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() =>
      expect(screen.getByText('?section=orders#history-library')).toBeInTheDocument(),
    );
    expect(screen.getByRole('textbox', { name: '客户昵称' })).toHaveValue('测试客户甲');
    expect(screen.getByText('页码：3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: '离开到起点' }));
    fireEvent.click(screen.getByRole('button', { name: '切换账号' }));
    filteredRequest.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '浏览器后退' }));

    const field = await screen.findByRole('textbox', { name: '客户昵称' });
    expect(field).toHaveValue('');
    expect(screen.getByText('页码：1')).toBeInTheDocument();
    await waitFor(() => expect(filteredRequest).toHaveBeenCalled());
    expect(filteredRequest.mock.calls).toEqual([[{ keyword: '', page: 1 }]]);
  });

  it('从编辑和详情分别点页头返回，再按浏览器后退会回到列表之前', async () => {
    window.history.replaceState(null, '', '/landing');
    render(
      <BrowserRouter>
        <StackFixture />
      </BrowserRouter>,
    );
    fireEvent.click(screen.getByRole('link', { name: '进入列表' }));
    fireEvent.click(screen.getByRole('button', { name: '记住第 3 页' }));
    fireEvent.click(screen.getByRole('link', { name: '查看详情' }));
    fireEvent.click(screen.getByRole('link', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await screen.findByRole('heading', { name: '详情' });
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await screen.findByText('?company=2&section=audit#result');
    expect(screen.getByText('页码：3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '浏览器后退' }));
    expect(await screen.findByRole('link', { name: '进入列表' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '详情' })).not.toBeInTheDocument();
  });
});
