// src/shared/navigation/page-return.spec.tsx
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';

import { PageHeader } from '@/shared/ui/page-header';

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
        {routes}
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
