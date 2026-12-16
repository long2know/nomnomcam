import { useEffect } from "react";
import { useSession } from "./session";

export function usePrivateDraftPage(onHide?: () => void) {
  const { refresh } = useSession();
  useEffect(() => {
    // A document restored from the back/forward cache may have missed sign-out in another tab.
    const verify = (event: PageTransitionEvent) => { if (event.persisted) void refresh(); };
    window.addEventListener("pageshow", verify);
    if (onHide) window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pageshow", verify);
      if (onHide) window.removeEventListener("pagehide", onHide);
    };
  }, [onHide, refresh]);
}

// A suspended tab's timer can lag behind the wall clock on return.
export function watchDraftDeadline(deadline: number, expire: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
  const check = () => {
    clearTimeout(timer);
    const remaining = deadline - Date.now();
    if (remaining > 0) timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
    else { stop(); expire(); }
  };
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  check();
  return stop;
}
