// src/shared/navigation/page-navigation-provider.tsx

import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router';

import {
  type HistoryEntry,
  PageNavigationContext,
  type PendingReturn,
  readBrowserEntry,
} from './page-navigation-context';

/** One instance per authenticated account/role/company. Nothing here is persisted. */
export function PageNavigationProvider({
  scope,
  children,
}: {
  scope: string;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const [views] = useState(() => new Map<string, unknown>());
  const entries = useRef(new Map<number, HistoryEntry>());
  const pending = useRef<PendingReturn | null>(null);
  const memory = useMemo(
    () => ({
      scope,
      views,
      getKnownEntry: (index: number) => entries.current.get(index),
      setPendingReturn: (next: PendingReturn | null) => {
        pending.current = next;
      },
    }),
    [scope, views],
  );

  useLayoutEffect(() => {
    const entry = readBrowserEntry(location);
    if (entry !== null) {
      // A push after going back truncates the forward history. Its old entries are no longer proof.
      if (navigationType === 'PUSH') {
        for (const index of entries.current.keys()) {
          if (index >= entry.index) entries.current.delete(index);
        }
      }
      entries.current.set(entry.index, entry);
      if (entries.current.size > 100) {
        const oldest = entries.current.keys().next();
        if (!oldest.done) entries.current.delete(oldest.value);
      }
    }

    const requested = pending.current;
    if (requested === null || location.key === requested.fromKey) return;
    pending.current = null;
    if (
      navigationType !== 'POP' ||
      entry?.key !== requested.target.key ||
      entry.index !== requested.target.index ||
      entry.path !== requested.target.path
    ) {
      return;
    }
    // We already consumed the child entry. A hash override only updates the returned-to list.
    const priorState =
      typeof location.state === 'object' && location.state !== null ? location.state : {};
    void navigate(requested.path, {
      replace: true,
      state: { ...priorState, pageScope: scope, resumeViewKey: requested.viewKey },
    });
  }, [location, navigate, navigationType, scope]);

  return <PageNavigationContext.Provider value={memory}>{children}</PageNavigationContext.Provider>;
}
