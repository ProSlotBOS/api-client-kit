/**
 * Several small signed-in reads in one request.
 *
 * A page that shows five coaches' week asked for each coach and each day on its own: 35 requests for one screen. The API
 * answers up to 20 such reads together (GET /api/reads?get=<path>&get=<path>), each exactly as its own route answers
 * this caller. createReadCombiner gives a `fetch` that waits a moment, sends what was asked for in that moment together,
 * and hands every caller its own Response, so nothing else in a client changes.
 *
 * Whatever cannot be combined goes out as it always did: a visitor's read, a write, a school's view-as session, a read
 * with its own abort signal, a path not on the list, one read alone. So does every read of a combined request that
 * failed as a whole.
 */
export interface ReadCombinerConfig {
  /** Base URL of the API, as the URLs passed in begin. Read on each call, for a client configured after it is made. */
  apiBase: () => string;
  /** How long to wait for more reads, in ms. Default 20. */
  waitMs?: number;
}

const MAX_READS = 20;
const MAX_URL = 6000;
const MAX_PATH = 400; // the API's own limit for one path
const ID = '[A-Za-z0-9_-]{1,128}';

/** The API's own list (proslot-api src/routes/combinedReadRoutes.js). A path here and not there fails the whole request, so this one is never longer. */
const COMBINABLE = [
  '/api/schedules/availability/trainers(/days)?',
  `/api/teams/${ID}/(roster|schedule)`,
  `/api/tryouts/${ID}/registrations`,
  `/api/education/os/students/${ID}/record`,
  '/api/(spaces|class-types|membership-plans|trainers)/order',
].map((p) => new RegExp(`^${p}$`));

/** True when the API would answer this path (query included) as part of a combined read. */
export function isCombinableRead(path: string): boolean {
  if (path.length > MAX_PATH || !/^\/api\/[\x21-\x7e]*$/.test(path) || /[\\#]/.test(path)) return false;
  const [pathname, ...rest] = path.split('?');
  return rest.length <= 1 && COMBINABLE.some((re) => re.test(pathname));
}

interface Waiting {
  url: string;
  path: string;
  init: RequestInit;
  resolve: (res: Response | Promise<Response>) => void;
}

export function createReadCombiner(config: ReadCombinerConfig): (url: string, init?: RequestInit) => Promise<Response> {
  // One group per caller: reads sent with different headers (who is asking, for which org) are never put together.
  const groups = new Map<string, Waiting[]>();
  // The API said it has no such route, or will not answer it for this caller: ask one by one from here on.
  const refusedFor = new Set<string>();

  async function send(key: string, base: string, reads: Waiting[]): Promise<void> {
    const alone = (r: Waiting) => r.resolve(fetch(r.url, r.init));
    if (reads.length === 1) return alone(reads[0]);
    let results: { path?: unknown; status?: unknown; body?: unknown }[] | null = null;
    try {
      const res = await fetch(`${base}/api/reads?${reads.map((r) => `get=${encodeURIComponent(r.path)}`).join('&')}`, reads[0].init);
      if (res.ok) {
        const body = await res.json() as { results?: unknown };
        if (Array.isArray(body?.results) && body.results.length === reads.length) results = body.results;
      } else if ([400, 403, 404].includes(res.status)) refusedFor.add(key);
    } catch {
      // asked for one by one below
    }
    reads.forEach((r, i) => {
      const got = results?.[i];
      // 502 and 504 are the combined read's own words for "this one did not finish": ask it again by itself.
      if (!got || got.path !== r.path || typeof got.status !== 'number' || got.status < 200 || got.status > 599 || got.status === 502 || got.status === 504) return alone(r);
      const empty = got.status === 204 || got.status === 205 || got.status === 304;
      r.resolve(new Response(empty ? null : JSON.stringify(got.body ?? null), { status: got.status, headers: { 'Content-Type': 'application/json' } }));
    });
  }

  function flush(key: string, base: string): void {
    const waiting = groups.get(key) ?? [];
    groups.delete(key);
    let batch: Waiting[] = [];
    let length = 0;
    for (const read of waiting) {
      const size = encodeURIComponent(read.path).length + 5;
      if (batch.length === MAX_READS || (batch.length > 0 && length + size > MAX_URL)) {
        void send(key, base, batch);
        batch = [];
        length = 0;
      }
      batch.push(read);
      length += size;
    }
    if (batch.length > 0) void send(key, base, batch);
  }

  return (url, init = {}) => {
    const base = config.apiBase();
    const headers = new Headers(init.headers);
    const path = url.startsWith(`${base}/`) ? url.slice(base.length) : '';
    if ((init.method && init.method !== 'GET') || init.body || init.signal || !headers.has('authorization')
      || headers.has('x-view-as-session') || !isCombinableRead(path)) return fetch(url, init);

    const sent: string[] = [];
    headers.forEach((value, name) => { if (name !== 'content-type') sent.push(`${name}:${value}`); });
    const key = JSON.stringify([base, init.cache ?? '', sent.sort()]);
    if (refusedFor.has(key)) return fetch(url, init);

    return new Promise<Response>((resolve) => {
      const group = groups.get(key);
      const read = { url, path, init, resolve };
      if (group) group.push(read);
      else {
        groups.set(key, [read]);
        setTimeout(() => flush(key, base), config.waitMs ?? 20);
      }
    });
  };
}
