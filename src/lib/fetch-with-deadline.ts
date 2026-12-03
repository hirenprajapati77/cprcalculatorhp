/**
 * fetch() with a deadline that covers the WHOLE exchange — headers *and* body.
 *
 * The common pattern
 *   const t = setTimeout(() => ctrl.abort(), ms);
 *   try { return await fetch(url, { signal }) } finally { clearTimeout(t) }
 * only bounds the time-to-headers: the timer is cleared as soon as fetch() resolves, so a
 * server that sends headers and then stalls the body leaves `await res.json()` hanging with
 * no deadline at all. On the 1 GB Oracle VM a single stalled body can pin a cron job (see the
 * 27–28 Aug 2026 incident noted in with-timeout.ts).
 *
 * This helper reads the body to completion while the abort timer is still armed and returns
 * an equivalent, fully-buffered Response, so existing call sites (`res.status`, `res.ok`,
 * `await res.json()`) keep working unchanged.
 */
export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export async function fetchWithDeadline(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: FetchImpl = fetch
): Promise<Response> {
  const timeout = Math.max(1, timeoutMs);
  const controller = new AbortController();
  const upstream = init.signal;
  const onUpstreamAbort = () => controller.abort(upstream?.reason);
  if (upstream) {
    if (upstream.aborted) controller.abort(upstream.reason);
    else upstream.addEventListener('abort', onUpstreamAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`fetch deadline ${timeout}ms exceeded`)), timeout);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    // Non-standard Response-likes (test doubles, exotic polyfills) cannot be buffered —
    // return them untouched rather than break the caller.
    if (typeof (res as Partial<Response>).arrayBuffer !== 'function') return res;
    const body = NULL_BODY_STATUSES.has(res.status) ? null : await readBodyWithAbort(res, controller.signal);
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  } finally {
    clearTimeout(timer);
    upstream?.removeEventListener('abort', onUpstreamAbort);
  }
}

/**
 * arrayBuffer() honours the fetch signal for real network responses, but a Response built
 * by a mock (or some polyfills) may ignore it — race against the signal so the deadline
 * holds regardless of the implementation.
 */
function readBodyWithAbort(res: Response, signal: AbortSignal): Promise<ArrayBuffer> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    res.arrayBuffer().then(
      (b) => {
        signal.removeEventListener('abort', onAbort);
        resolve(b);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}
