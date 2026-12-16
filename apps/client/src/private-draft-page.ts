export function usePrivateDraftPage(_onHide?: () => void) {}

export function watchDraftDeadline(deadline: number, expire: () => void) {
  const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
  return () => clearTimeout(timer);
}
