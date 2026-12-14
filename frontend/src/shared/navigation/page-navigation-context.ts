// src/shared/navigation/page-navigation-context.ts

import { createContext } from 'react';

export type HistoryEntry = {
  index: number;
  key: string;
  path: string;
};

export type PageNavigationMemory = {
  scope: string;
  views: Map<string, unknown>;
  getKnownEntry: (index: number) => HistoryEntry | undefined;
  setPendingReturn: (pending: PendingReturn | null) => void;
};

export type PendingReturn = {
  fromKey: string;
  target: HistoryEntry;
  path: string;
  viewKey: string;
};

export const PageNavigationContext = createContext<PageNavigationMemory | null>(null);

export function readBrowserEntry(location: {
  key: string;
  pathname: string;
  search: string;
  hash: string;
}): HistoryEntry | null {
  const state = typeof window === 'undefined' ? null : window.history.state;
  if (
    state === null ||
    typeof state !== 'object' ||
    typeof state.idx !== 'number' ||
    !Number.isSafeInteger(state.idx) ||
    state.idx < 0 ||
    (state.key ?? 'default') !== location.key
  ) {
    return null;
  }
  if (
    window.location.pathname + window.location.search + window.location.hash !==
    pathOf(location)
  ) {
    return null;
  }
  return { index: state.idx, key: location.key, path: pathOf(location) };
}

export function pathOf(location: { pathname: string; search: string; hash: string }) {
  return location.pathname + location.search + location.hash;
}
