// src/shared/navigation/page-return.ts

import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';

type Entry = { path: string; key: string };
type EntryState = { pageOrigins: Entry[]; resumeViewKey?: string };
const limit = 6;

function isLocalPagePath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.includes('\\') &&
    !Array.from(path).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  );
}

function pathOf(location: { pathname: string; search: string; hash: string }) {
  return location.pathname + location.search + location.hash;
}

export function readPageOrigins(state: unknown): Entry[] {
  if (
    typeof state !== 'object' ||
    state === null ||
    !('pageOrigins' in state) ||
    !Array.isArray(state.pageOrigins)
  )
    return [];
  return state.pageOrigins
    .slice(0, limit)
    .filter(
      (entry): entry is Entry =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof entry.path === 'string' &&
        isLocalPagePath(entry.path) &&
        typeof entry.key === 'string',
    );
}

export function usePageEntryState(anchor?: string): EntryState {
  const location = useLocation();
  return useMemo(
    () => ({
      pageOrigins: [
        {
          path: anchor ? location.pathname + location.search + anchor : pathOf(location),
          key: viewKey(location),
        },
        ...readPageOrigins(location.state),
      ].slice(0, limit),
    }),
    [anchor, location],
  );
}

// When changing the target within the same detail page, keep the original entry.
export function usePageOriginState(): EntryState {
  const { state } = useLocation();
  return useMemo(() => ({ pageOrigins: readPageOrigins(state) }), [state]);
}

export function usePageReturn(fallback: string, label: string) {
  const location = useLocation();
  const navigate = useNavigate();
  const origins = readPageOrigins(location.state);
  const index = origins.findIndex(({ path }) => path !== pathOf(location));
  const origin = origins[index];
  return {
    label,
    onClick: () => {
      if (!origin) {
        void navigate(fallback, { replace: true });
        return;
      }
      const state: EntryState = {
        pageOrigins: origins.slice(index + 1),
        resumeViewKey: origin.key,
      };
      void navigate(origin.path, { replace: true, state });
    },
  };
}

function viewKey(location: { key: string; state: unknown }) {
  const state = location.state;
  return state &&
    typeof state === 'object' &&
    'resumeViewKey' in state &&
    typeof state.resumeViewKey === 'string'
    ? state.resumeViewKey
    : location.key;
}

// Keep only view controls (filters and page), never response data. Snapshots are
// per history entry, so switching unrelated menus or opening a new entry does not reuse them.
const views = new Map<string, unknown>();
export function usePageViewMemory<T>(scope: string) {
  const location = useLocation();
  const key = `${scope}:${viewKey(location)}`;
  const save = useCallback(
    (snapshot: T) => {
      views.delete(key);
      views.set(key, snapshot);
      if (views.size > 80) views.delete(views.keys().next().value as string);
    },
    [key],
  );
  return { snapshot: views.get(key) as T | undefined, save };
}
