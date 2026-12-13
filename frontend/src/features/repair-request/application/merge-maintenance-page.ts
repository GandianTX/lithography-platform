// src/features/repair-request/application/merge-maintenance-page.ts

export type OrderedPage<T> = { items: T[]; total: number };

/** Read only the source pages needed to locate and emit one combined page. */
export async function mergeMaintenancePage<T>({
  compare,
  sources,
  page,
  pageSize,
}: {
  compare: (left: T, right: T) => number;
  sources: readonly [
    (page: number) => Promise<OrderedPage<T>>,
    (page: number) => Promise<OrderedPage<T>>,
  ];
  page: number;
  pageSize: number;
}): Promise<OrderedPage<T>> {
  const [left, right] = await Promise.all(
    sources.map(async (load) => {
      const first = await load(1);
      const cache = new Map([[1, Promise.resolve(first)]]);
      return {
        count: first.total,
        async at(index: number) {
          if (index < 0 || index >= first.total) return undefined;
          const pageNo = Math.floor(index / pageSize) + 1;
          const pending = cache.get(pageNo) ?? load(pageNo);
          cache.set(pageNo, pending);
          const result = await pending;
          const entry = result.items[index % pageSize];
          if (entry === undefined || result.total !== first.total) {
            throw new Error('Maintenance source changed during pagination');
          }
          return entry;
        },
      };
    }),
  );
  const total = left.count + right.count;
  const offset = Math.min((page - 1) * pageSize, total);
  let low = Math.max(0, offset - right.count);
  let high = Math.min(offset, left.count);
  while (low <= high) {
    const i = Math.floor((low + high) / 2);
    const j = offset - i;
    const [leftBefore, leftAfter, rightBefore, rightAfter] = await Promise.all([
      left.at(i - 1),
      left.at(i),
      right.at(j - 1),
      right.at(j),
    ]);
    if (
      leftBefore !== undefined &&
      rightAfter !== undefined &&
      compare(leftBefore, rightAfter) > 0
    ) {
      high = i - 1;
    } else if (
      rightBefore !== undefined &&
      leftAfter !== undefined &&
      compare(rightBefore, leftAfter) > 0
    ) {
      low = i + 1;
    } else {
      const items: T[] = [];
      let a = i;
      let b = j;
      while (items.length < pageSize && a + b < total) {
        const [l, r] = await Promise.all([left.at(a), right.at(b)]);
        if (l !== undefined && (r === undefined || compare(l, r) <= 0)) {
          items.push(l);
          a++;
        } else if (r !== undefined) {
          items.push(r);
          b++;
        }
      }
      return { items, total };
    }
  }
  throw new Error('Could not locate combined maintenance page');
}
