export function startDashboardRefresh(refresh: () => void, visibleOnly = true, report: (ok: boolean) => void = () => {}) {
  let checking = false;
  let stopped = false;
  const update = async () => {
    if (stopped || checking || (visibleOnly && document.visibilityState !== "visible")) return;
    if (!navigator.onLine) return report(false);
    checking = true;
    try {
      const response = await fetch(window.location.href, {
        method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(10_000),
      });
      if (stopped) return;
      report(response.ok);
      if (!response.ok) return;
      if (response.redirected) window.location.assign(response.url);
      else refresh();
    } catch {
      if (!stopped) report(false);
      // Keep staff edits in place; the next tick retries after an outage.
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(update, 30_000);
  document.addEventListener("visibilitychange", update);
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
  };
}
