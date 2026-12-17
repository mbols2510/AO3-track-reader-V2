import type { FetchLike } from './ao3client.ts';

/**
 * A fetch that goes through a Byparr / FlareSolverr-style service (a real browser that passes AO3's bot filter)
 * instead of straight to AO3. Byparr only does anonymous GETs: it cannot send cookies or headers, and it always
 * reports HTTP 200, so the status AO3 would have sent is worked out from the page itself and handed back as a
 * normal Response. The rest of the client (rate limits, 404 = lost work, ...) then works unchanged.
 */
export function solverFetch(opts: { url: string; timeoutMs?: number; fetch?: FetchLike }): FetchLike {
  const endpoint = `${opts.url.replace(/\/+$/, '')}/v1`;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
  return async (url) => {
    const r = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'request.get', url, maxTimeout: timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 15_000),
    });
    if (!r.ok) {
      const text = (await r.text().catch(() => '')).slice(0, 160);
      // 408 = the browser could not finish in time; 502 = it could not reach AO3.
      return new Response(`Solver answered HTTP ${r.status}: ${text}`, { status: r.status === 408 ? 504 : 502, headers: { server: 'byparr' } });
    }
    const j = (await r.json().catch(() => null)) as { status?: string; message?: string; solution?: { url?: string; response?: string; contentType?: string } } | null;
    const html = j?.solution?.response;
    if (typeof html !== 'string') {
      return new Response(`Solver gave no page${j?.message ? `: ${j.message}` : ''}`, { status: 502, headers: { server: 'byparr' } });
    }
    const res = new Response(html, { status: statusOfPage(html), headers: { 'content-type': j?.solution?.contentType ?? 'text/html', server: 'byparr' } });
    if (j?.solution?.url) Object.defineProperty(res, 'url', { value: j.solution.url });
    return res;
  };
}

/** The status AO3 would have sent, judged from the page (the solver always says 200). */
export function statusOfPage(html: string): number {
  if (/bot servers are currently overloaded|think you may be a robot/i.test(html)) return 429;
  if (html.length < 5000 && /retry later/i.test(html)) return 429;
  const realContent = /class="work meta group"|id="workskin"|class="series meta group"|class="index group work/i.test(html);
  if (!realContent && (/<title>[^<]*(?:Error 404|Page Not Found)/i.test(html) || /the page you were looking for doesn.t exist/i.test(html))) return 404;
  return 200;
}
