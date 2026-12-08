export function startDashboardRefresh(refresh: () => void, visibleOnly = true) {
  const update = () => {
    if (navigator.onLine && (!visibleOnly || document.visibilityState === "visible")) refresh();
  };
  const timer = setInterval(update, 30_000);
  document.addEventListener("visibilitychange", update);
  window.addEventListener("online", update);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("online", update);
  };
}
