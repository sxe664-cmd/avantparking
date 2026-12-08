"use client";

import { useEffect, useRef, useState } from "react";

interface PollResult<T> {
  data?: T;
  stale: boolean;
  redirect?: string;
  status?: number;
}

export function startJsonPolling<T>(
  url: string,
  interval: number,
  parse: (value: unknown) => T,
  report: (result: PollResult<T>) => void,
) {
  let data: T | undefined;
  let request: AbortController | undefined;
  let stopped = false;
  const visible = () => document.visibilityState === "visible";

  async function check() {
    if (stopped || !visible()) return;
    if (!navigator.onLine) {
      report({ data, stale: true });
      return;
    }
    if (request) return;
    request = new AbortController();
    const timeout = setTimeout(() => request?.abort(), 10_000);
    try {
      const response = await fetch(url, { cache: "no-store", signal: request.signal });
      if (stopped || !visible() || !navigator.onLine) return;
      if (response.redirected) {
        report({ data, stale: true, redirect: response.url });
        return;
      }
      if (!response.ok) {
        report({ data, stale: true, status: response.status });
        return;
      }
      const next = parse(await response.json());
      if (stopped || !visible() || !navigator.onLine) return;
      data = next;
      report({ data, stale: false });
    } catch {
      if (!stopped && visible()) report({ data, stale: true });
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  }

  const timer = setInterval(check, interval);
  document.addEventListener("visibilitychange", check);
  window.addEventListener("online", check);
  window.addEventListener("offline", check);
  return {
    check,
    stop() {
      stopped = true;
      request?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
      window.removeEventListener("offline", check);
    },
  };
}

export function useJsonPolling<T>(url: string, interval: number, parse: (value: unknown) => T) {
  const [result, setResult] = useState<{ url: string; result: PollResult<T> }>();
  const poller = useRef<ReturnType<typeof startJsonPolling<T>>>(null);
  useEffect(() => {
    const current = startJsonPolling(url, interval, parse, (result) => setResult({ url, result }));
    poller.current = current;
    if (!navigator.onLine) void current.check();
    return () => {
      current.stop();
      poller.current = null;
    };
  }, [url, interval, parse]);
  return {
    ...(result?.url === url ? result.result : { stale: false }),
    check: () => poller.current?.check(),
  };
}
