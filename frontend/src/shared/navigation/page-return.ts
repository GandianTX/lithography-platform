// src/shared/navigation/page-return.ts

import { useCallback, useContext, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';

import {
  type HistoryEntry,
  PageNavigationContext,
  pathOf,
  readBrowserEntry,
} from './page-navigation-context';

type Entry = { path: string; key: string; history?: HistoryEntry };
type EntryState = { pageOrigins: Entry[]; pageScope?: string; resumeViewKey?: string };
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

export function readPageOrigins(state: unknown, scope?: string): Entry[] {
  if (
    typeof state !== 'object' ||
    state === null ||
    (scope !== undefined && (!('pageScope' in state) || state.pageScope !== scope)) ||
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

export function usePageOrigins(): Entry[] {
  const { state } = useLocation();
  const scope = useContext(PageNavigationContext)?.scope;
  return useMemo(() => readPageOrigins(state, scope), [scope, state]);
}

export function usePageEntryState(anchor?: string): EntryState {
  const location = useLocation();
  const memory = useContext(PageNavigationContext);
  const origins = usePageOrigins();
  return useMemo(() => {
    const history = memory === null ? null : readBrowserEntry(location);
    return {
      pageScope: memory?.scope,
      pageOrigins: [
        {
          path: anchor ? location.pathname + location.search + anchor : pathOf(location),
          key: viewKey(location, memory?.scope),
          ...(history === null ? {} : { history }),
        },
        ...origins,
      ].slice(0, limit),
    };
  }, [anchor, location, memory, origins]);
}

// When changing the target within the same detail page, keep the original entry.
export function usePageOriginState(): EntryState {
  const origins = usePageOrigins();
  const scope = useContext(PageNavigationContext)?.scope;
  return useMemo(() => ({ pageOrigins: origins, pageScope: scope }), [origins, scope]);
}

export function useCancelPendingPageReturn() {
  const memory = useContext(PageNavigationContext);
  return useCallback(() => memory?.setPendingReturn(null), [memory]);
}

export function usePageReturn(fallback: string, label: string) {
  const location = useLocation();
  const navigate = useNavigate();
  const memory = useContext(PageNavigationContext);
  const origins = usePageOrigins();
  const index = origins.findIndex(({ path }) => path !== pathOf(location));
  const origin = origins[index];
  return {
    label,
    onClick: () => {
      memory?.setPendingReturn(null);
      if (!origin) {
        void navigate(fallback, { replace: true });
        return;
      }

      const current = memory === null ? null : readBrowserEntry(location);
      const source = origin.history;
      const known = source === undefined ? undefined : memory?.getKnownEntry(source.index);
      if (
        memory !== null &&
        current !== null &&
        source !== undefined &&
        known !== undefined &&
        current.index > source.index &&
        known.key === source.key &&
        known.path === source.path
      ) {
        if (origin.path !== source.path) {
          memory.setPendingReturn({
            fromKey: current.key,
            target: known,
            path: origin.path,
            viewKey: origin.key,
          });
        }
        void navigate(source.index - current.index);
        return;
      }

      // The source URL is local and identity-scoped, but its position is not verifiable after
      // reload or a direct entry. Navigate explicitly, never gamble on a history offset.
      const state: EntryState = {
        pageOrigins: origins.slice(index + 1),
        pageScope: memory?.scope,
        resumeViewKey: origin.key,
      };
      void navigate(origin.path, { replace: true, state });
    },
  };
}

function viewKey(location: { key: string; state: unknown }, scope?: string) {
  const state = location.state;
  return state &&
    typeof state === 'object' &&
    'resumeViewKey' in state &&
    (scope === undefined || ('pageScope' in state && state.pageScope === scope)) &&
    typeof state.resumeViewKey === 'string'
    ? state.resumeViewKey
    : location.key;
}

// Keep only view controls (filters and page), never response data. Snapshots are
// per history entry, so switching unrelated menus or opening a new entry does not reuse them.
export function usePageViewMemory<T>(scope: string) {
  const location = useLocation();
  const memory = useContext(PageNavigationContext);
  const views = memory?.views;
  const key = `${scope}:${viewKey(location, memory?.scope)}`;
  const save = useCallback(
    (snapshot: T) => {
      if (!views) return;
      views.delete(key);
      views.set(key, snapshot);
      if (views.size > 80) views.delete(views.keys().next().value as string);
    },
    [key, views],
  );
  return { snapshot: views?.get(key) as T | undefined, save };
}
