"use client";
// src/shared/Navigation/FrozenRoute.tsx

import React, { useContext, useMemo } from 'react';
import { LayoutRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  NavigationPromisesContext,
  PathnameContext,
  PathParamsContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';

/**
 * Lets a page that is no longer the current route keep rendering the route it
 * belongs to.
 *
 * Why this exists. AppShell keeps the page the user came from mounted (depth 1)
 * so it can slide out on the way forward and be revealed already painted on the
 * way back. But AppShell receives `children` as a React element, and that
 * element does not carry its page: it is Next's <OuterLayoutRouter>, which asks
 * LayoutRouterContext "which segment is active?" every time it renders. Kept
 * somewhere else in the tree, it answers with the CURRENT route. Measured on the
 * unmodified app (Next 16.2.9, static export, `cacheComponents` off so Next's own
 * <Activity> back/forward cache is disabled): after feed -> settings the
 * "kept feed" wrapper held a second, hidden copy of the Settings page. Nothing
 * of the feed survived, so
 *   - the page that slides out was never the page the user left (in the first
 *     frames it was an empty wrapper, then a ghost of the incoming page),
 *   - every navigation mounted the new page twice (once as current, once in the
 *     kept wrapper), and
 *   - going back remounted the page, so its scroll position was clamped to an
 *     empty container and lost.
 *
 * The fix is the usual "frozen router" one: every entry that is not current
 * re-provides the router contexts it had while it WAS current, so its
 * <OuterLayoutRouter> keeps resolving the segment it already rendered, and the
 * hooks inside the page (usePathname / useSearchParams / useParams) keep
 * returning that route's values instead of the new route's. When the entry
 * becomes current again it is given the live contexts: for a back navigation
 * that is the same route, so its subtree is not remounted and its state is
 * intact.
 *
 * What this touches. Only the five contexts below, only for entries that are not
 * current, and only by re-providing values Next itself produced: nothing is
 * mutated, nothing is read from the DOM, no router API is called. The one cost
 * is the import path: these contexts are not public API, so they are imported
 * from next/dist. package.json pins `next` to an exact version, and a path that
 * disappears in an upgrade fails the build (a missing import), never silently.
 */

export type RouteSnapshot = {
  layout: React.ContextType<typeof LayoutRouterContext>;
  pathname: React.ContextType<typeof PathnameContext>;
  search: React.ContextType<typeof SearchParamsContext>;
  params: React.ContextType<typeof PathParamsContext>;
  // Dev-only in Next (it feeds the Suspense devtools); null in production.
  promises: React.ContextType<typeof NavigationPromisesContext>;
};

/** The live router contexts, as one memoised object (stable while the route is). */
export function useRouteSnapshot(): RouteSnapshot {
  const layout = useContext(LayoutRouterContext);
  const pathname = useContext(PathnameContext);
  const search = useContext(SearchParamsContext);
  const params = useContext(PathParamsContext);
  const promises = useContext(NavigationPromisesContext);
  return useMemo(
    () => ({ layout, pathname, search, params, promises }),
    [layout, pathname, search, params, promises]
  );
}

/**
 * Provides `snapshot` to everything below. The tree shape is the same whether the
 * snapshot is live or frozen (AppShell always renders this wrapper), so an entry
 * switching between the two never remounts.
 */
export function FrozenRoute({
  snapshot,
  children,
}: {
  snapshot: RouteSnapshot;
  children: React.ReactNode;
}) {
  return (
    <LayoutRouterContext.Provider value={snapshot.layout}>
      <PathnameContext.Provider value={snapshot.pathname}>
        <SearchParamsContext.Provider value={snapshot.search}>
          <PathParamsContext.Provider value={snapshot.params}>
            <NavigationPromisesContext.Provider value={snapshot.promises}>
              {children}
            </NavigationPromisesContext.Provider>
          </PathParamsContext.Provider>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </LayoutRouterContext.Provider>
  );
}

export default FrozenRoute;
