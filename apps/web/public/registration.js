// Run before the router, loading screen and account reads, even if startup stalls.
(() => {
  if (location.pathname !== '/' || new URLSearchParams(location.search).get('register') !== '1')
    return;
  const fragment = location.hash;
  if (!fragment) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  window.takeRegistrationFragment = () => {
    delete window.takeRegistrationFragment;
    return fragment;
  };
})();
