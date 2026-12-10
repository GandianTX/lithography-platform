// src/features/my-records/application/use-my-record-detail.spec.ts
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyRecordDetail } from '../infrastructure/my-records.types';
import { fetchMyRecord } from '../infrastructure/my-records-adapter';

import { useMyRecordDetail } from './use-my-record-detail';

vi.mock('../infrastructure/my-records-adapter', () => ({ fetchMyRecord: vi.fn() }));

const read = vi.mocked(fetchMyRecord);
const details = (id: number) => ({ report: { id } }) as MyRecordDetail;
const ready = (id: number) => ({
  status: 'ready',
  detail: { report: { id } },
});

describe('记录详情的异步来源刷新', () => {
  beforeEach(() => {
    read.mockReset();
    read.mockImplementation(async (id) => ({ ok: true, detail: details(id) }));
  });

  it('切到 B 并加载后，A 的回执不再查 A；B 自身仍可刷新', async () => {
    const { result, rerender } = renderHook(({ id }) => useMyRecordDetail(id), {
      initialProps: { id: 10 },
    });
    await waitFor(() => expect(result.current.state).toMatchObject(ready(10)));
    const lateA = result.current.reload;

    rerender({ id: 20 });
    await waitFor(() => expect(result.current.state).toMatchObject(ready(20)));
    await act(async () => {
      lateA();
    });
    expect(read.mock.calls).toEqual([[10], [20]]);
    expect(result.current.state).toMatchObject(ready(20));

    await act(async () => {
      result.current.reload();
    });
    expect(read.mock.calls).toEqual([[10], [20], [20]]);
    expect(result.current.state).toMatchObject(ready(20));
  });

  it('离开再进入相同记录或卸载，旧回执也不重新查询', async () => {
    const { result, rerender, unmount } = renderHook(({ id }) => useMyRecordDetail(id), {
      initialProps: { id: 10 },
    });
    await waitFor(() => expect(result.current.state).toMatchObject(ready(10)));
    const original = result.current.reload;
    rerender({ id: 20 });
    await waitFor(() => expect(result.current.state).toMatchObject(ready(20)));
    rerender({ id: 10 });
    await waitFor(() => expect(result.current.state).toMatchObject(ready(10)));
    await act(async () => {
      original();
    });
    expect(read.mock.calls).toEqual([[10], [20], [10]]);

    const beforeUnmount = result.current.reload;
    unmount();
    await act(async () => {
      beforeUnmount();
    });
    expect(read.mock.calls).toEqual([[10], [20], [10]]);
  });
});
