// src/modules/lithography/queries/list-ordering-version.ts

import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

/** Version of the scoped set of (sort timestamp, unique row ID) tuples, not of row contents. */
export const EMPTY_LIST_ORDERING_VERSION = `0:${'0'.repeat(64)}`;

export async function readListOrderingVersion<T extends ObjectLiteral>(
  query: SelectQueryBuilder<T>,
  idColumn: string,
  timeColumn: string,
): Promise<{ total: number; orderingVersion: string }> {
  // Columns are fixed by the calling QueryService, never taken from a request.
  // Aggregate in MySQL so the full key set is not copied to Node or the client.
  // Hash each unambiguous tuple and XOR fixed-width binary digests; unlike COUNT
  // or MAX, this detects same-count membership changes and rows crossing an offset.
  const raw = await query
    .clone()
    .select('COUNT(*)', 'row_count')
    .addSelect(
      `HEX(BIT_XOR(CAST(UNHEX(SHA2(CONCAT(${idColumn}, ':', ${timeColumn}), 256)) AS BINARY(32))))`,
      'ordering_digest',
    )
    .getRawOne<{ row_count: string | number; ordering_digest: string }>();
  if (!raw || !/^[A-F0-9]{64}$/.test(raw.ordering_digest)) {
    throw new Error('Invalid scoped list ordering digest');
  }
  const total = Number(raw.row_count);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid scoped list count');
  return { total, orderingVersion: `${total}:${raw.ordering_digest}` };
}
