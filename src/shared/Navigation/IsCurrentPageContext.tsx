import { createContext, useContext } from 'react';

// True when the page that rendered this component is the CURRENT page.
// False for kept (hidden) or leaving pages. Default true so app-level UI
// rendered outside a page (e.g. the layout toast host, the sidebar)
// is unaffected.
export const IsCurrentPageContext = createContext<boolean>(true);

export function useIsCurrentPage(): boolean {
  return useContext(IsCurrentPageContext);
}
