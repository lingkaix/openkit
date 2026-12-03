import { useLayoutEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { OverviewScreen } from '../screens/workspace/OverviewScreen';

/**
 * Home address, also the host for Needs you.
 *
 * `/` is the application entry alias for the canonical `/needs-you` destination;
 * retired `/attention` keeps its search and hash through the same replacement. The
 * redirect runs after this frame's first commit so Needs you stays mounted while the
 * address is canonicalized and its server-state reads are not restarted.
 */
export function AssistantHome() {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();

  useLayoutEffect(() => {
    if (pathname !== '/' && pathname !== '/attention') return;
    // BrowserRouter writes history before React applies that location. This effect
    // can still observe the entry address after a click has already moved history,
    // and its replace would discard the click.
    if (window.location.pathname !== pathname) return;
    navigate(`/needs-you${search}${hash}`, { replace: true });
  }, [hash, navigate, pathname, search]);

  return <OverviewScreen />;
}
