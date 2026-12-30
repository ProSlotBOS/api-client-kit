/**
 * @proslotbosllc/api-client-kit
 *
 * A cached, org-scoped fetch client for talking to proslot-api from a
 * satellite dashboard, with correct cache invalidation and identity-scoped
 * caching for staff impersonation ("Log In As").
 *
 * Extracted from a site's own API client after a real production
 * bug: adding an impersonation prefix to cache keys (so one impersonated
 * identity's cached responses could never leak into another's) broke
 * clearCache()'s matching for EVERY signed-in user, not just impersonated
 * ones — key.startsWith(path) was checked against
 * `${impersonateEmail || ''}|${path}|${body}`, which never starts with the
 * bare path even when impersonateEmail is ''. A mutation's cache-clear
 * silently no-op'd, so newly created records didn't appear until a hard
 * refresh reset the in-memory cache. Each entry now remembers its own path
 * (CacheEntry.path), so eviction never has to parse a key.
 */

import { createReadCombiner } from './combineReads';

export { createReadCombiner, isCombinableRead } from './combineReads';
export type { ReadCombinerConfig } from './combineReads';

/** What apiFetch asks getToken for. */
export interface TokenRequest {
  /** A new token from Firebase rather than the one it holds: the API refused the request as signed out. */
  forceRefresh?: boolean;
}

export interface ApiClientConfig {
  /** Base URL of the proslot-api backend, e.g. https://proslot-api-....run.app */
  apiBase: string;
  /** This site's organization id, sent as X-Organization-ID and ?organizationId=. */
  orgId: string;
  /**
   * Returns the signed-in user's Firebase ID token, or null if signed out.
   * After a 401 it is asked again with `{ forceRefresh: true }`, and the
   * request goes once more with the new token. A getter that ignores the
   * argument still works; firebaseTokenGetter honours it.
   */
  getToken: TokenGetter;
  /**
   * True while the site shows someone as signed in (for Firebase:
   * `!!auth.currentUser`). It is what tells a sign-in that stopped working
   * from a visitor who never signed in, so onSignInLost never fires for the
   * second.
   */
  isSignedIn?: () => boolean;
  /**
   * The API refused a request as signed out, a fresh token did not help, and
   * isSignedIn() says the person is signed in. Show them a way to sign in
   * again; the screen they are on cannot load or save anything until they do.
   */
  onSignInLost?: () => void;
  /** A signed-in request went through again after onSignInLost. */
  onSignInRestored?: () => void;
  /** How long a GET response stays cached. Default 5 minutes. */
  cacheTtlMs?: number;
  /** How long GETs bypass the cache after a matching-prefix mutation. Default 30s. */
  mutationBypassWindowMs?: number;
  /**
   * Ask for fewer things twice, and for small things together. Off unless set.
   *   - A signed-in GET already on its way is shared by everyone who asks for the same thing before it lands.
   *   - The small reads a page repeats per team, coach, day or child go to the API together (see createReadCombiner).
   */
  combineReads?: boolean;
  /**
   * Leave `cache: 'no-store'` off signed-in requests. Off unless set. The option makes a browser ignore the CORS preflight
   * it already holds, so every read costs two requests. It is safe to leave off because the API itself marks every
   * signed-in answer `private, no-store` and varies its answers on who is asking. Only for an API that does: against an
   * older one (before 31 December 2026) a read after a save could come from the browser's own stored copy.
   */
  trustApiCacheHeaders?: boolean;
}

/** Fetches the ID token, and may say whose it would be. */
export interface TokenGetter {
  (request?: TokenRequest): Promise<string | null>;
  /**
   * The signed-in account's id, null when nobody is, undefined when unknown.
   * Known even when a token will not come, so a request sent without one is
   * still never sent again as the next person to sign in.
   */
  accountId?: () => string | null | undefined;
}

/** The part of a Firebase user firebaseTokenGetter reads (`auth.currentUser`). */
export interface IdTokenSource {
  uid?: string;
  getIdToken(forceRefresh?: boolean): Promise<string>;
}

/**
 * getToken for a site signed in with Firebase Auth:
 *
 *   getToken: firebaseTokenGetter(() => auth.currentUser),
 *
 * Every league site carried its own getter that turned any getIdToken failure
 * into null without a word, so the request went out signed out and the API
 * refused it. A tab that misses its hourly token refresh during a short network
 * drop then has every signed-in call refused while the page still shows the
 * person signed in, and nothing records why the refresh failed.
 *
 * This one asks Firebase for a new token when the one it holds will not come,
 * and when that fails too it logs Firebase's error code (never a token) as a
 * warning, so the next reported error carries the reason in its console log.
 */
export function firebaseTokenGetter(
  currentUser: () => IdTokenSource | null | undefined,
): TokenGetter {
  const getToken: TokenGetter = async (request) => {
    const user = currentUser();
    if (!user) return null;
    try {
      return await user.getIdToken(request?.forceRefresh === true);
    } catch {
      try {
        return await user.getIdToken(true);
      } catch (err) {
        const code = err && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : 'unknown';
        console.warn(`[api-client] The sign-in could not be refreshed (${code}); this request goes out signed out.`);
        return null;
      }
    }
  };
  getToken.accountId = () => {
    const user = currentUser();
    return user ? user.uid : null;
  };
  return getToken;
}

export interface ApiClient {
  /**
   * Cached, org-scoped fetch. GETs are cached by (impersonated identity,
   * signed-in user, caller headers, path, body); any other method clears the
   * cache for its path's base and for the collections that read the same data
   * (e.g. PUT /api/teams/t1 clears /api/teams and /api/league) and opens a
   * short window where matching GETs bypass the cache entirely. A GET that was
   * in flight during such a write does not cache its answer.
   */
  apiFetch<T = any>(path: string, options?: RequestInit): Promise<T>;
  /** Clear cached entries whose path starts with `path`, or everything if omitted. */
  clearCache(path?: string): void;
  /**
   * Set (or clear, with null) the email of the user being impersonated.
   * The backend resolves impersonation itself from the X-Impersonate-Email
   * header this adds to every request; changing identity always clears the
   * whole cache so one identity's responses can never leak into another's.
   */
  setImpersonationEmail(email: string | null): void;
}

/**
 * The API saying no, for a reason the person on the screen can act on: "Every
 * division needs a name", "Blackout submissions are locked", "Not authorized
 * to edit this team". When it is the rule working, not the site breaking, it is
 * shown to them and logged as a warning (logApiFailure) — Tracer captures
 * console.error as a crash.
 *
 * Use logApiFailure only where a refusal can only be the person's to fix, like
 * a form the API validates and the screen does not. In the Tracer queue for
 * Aug-Oct 2026 most refusals logged as errors were real defects that surfaced
 * as one (a permission check, a stale family id, a payment race), so the
 * default is still to report. The SDK reports only 403 and 5xx on its own.
 *
 * Thrown by apiFetch for a 4xx whose JSON body carries a message. Everything
 * else stays a plain Error and keeps being reported:
 *   - any 5xx;
 *   - a 4xx with no message, or only an HTTP phrase ("Forbidden");
 *   - every 401: a session the API did not accept is how a broken sign-in or
 *     an auth gate mounted in front of a public route shows up (proslotbos,
 *     Sept 2026: a public onboarding link answered "Link invalid or expired");
 *   - the API's catch-all 404 ("Endpoint not found"): the site called a route
 *     that does not exist.
 * The SDK still reports every 403 by endpoint on its own, so a refusal the
 * UI shows is never the only trace of a wrong permission.
 *
 * `status` is what the plain Error carried and `message` is the same `error`
 * text, so callers that read err.message or err.status behave as before. The
 * one difference: `{ error: "Forbidden", message: "You do not have access to
 * this organization" }` reads as the second, which says why.
 */
export class ApiRefusal extends Error {
  readonly status: number;
  /** The API's machine-readable reason (`code` or `reason`), when it gave one. */
  readonly code: string | null;
  readonly isApiRefusal = true;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'ApiRefusal';
    this.status = status;
    this.code = code;
  }
}

/** True for an ApiRefusal, including one from another copy of this package. */
export function isApiRefusal(err: unknown): err is ApiRefusal {
  return Boolean(err && typeof err === 'object' && (err as { isApiRefusal?: unknown }).isApiRefusal === true);
}

/**
 * Log a failed call the standard way, and return what to show the person.
 *
 *   } catch (err) {
 *     setSaveError(logApiFailure('Failed to save league', err) ?? 'The league could not be saved. Please try again.');
 *   }
 *
 * A refusal is logged with console.warn and its message returned for the UI.
 * Anything else is logged with console.error, which Tracer reports, and null is
 * returned so the caller shows its own generic text.
 */
export function logApiFailure(context: string, err: unknown): string | null {
  if (isApiRefusal(err)) {
    console.warn(`${context}:`, err.message);
    return err.message;
  }
  console.error(`${context}:`, err);
  return null;
}

// Bare HTTP reason phrases. A body that says only this gives the person nothing to act on.
const HTTP_PHRASE = /^(bad request|unauthorized|forbidden|not found|method not allowed|conflict|unprocessable entity|too many requests)\.?$/i;

/** The refusal a 4xx answer carries, or null when it is not one (see ApiRefusal). */
function refusalFrom(status: number, body: unknown): ApiRefusal | null {
  if (status < 400 || status >= 500 || status === 401) return null;
  if (!body || typeof body !== 'object') return null;
  const { error, message, code, reason } = body as Record<string, unknown>;
  if (status === 404 && error === 'Endpoint not found') return null;
  const text = [error, message].find((v): v is string => typeof v === 'string' && v.trim() !== '' && !HTTP_PHRASE.test(v.trim()));
  if (!text) return null;
  const why = typeof code === 'string' ? code : typeof reason === 'string' ? reason : null;
  return new ApiRefusal(text, status, why);
}

interface CacheEntry {
  data: unknown;
  ts: number;
  /** The path the entry was fetched from, so eviction never parses the key. */
  path: string;
}

/**
 * Collections that read each other's data. A write to the key also evicts
 * every cached read under the listed prefixes (one hop, never transitive), or a
 * screen that refetches right after the write is answered from the stale cache.
 * 2026-11-16 (AC-1, AC-2, AC-3).
 *
 *   /api/teams        -> a team edit changes league games, standings, registrations
 *   /api/league       -> a roster lock or tournament write changes team documents
 *   /api/sports-orgs  -> member and team links change the org's user list
 */
const RELATED_WRITES: Record<string, string[]> = {
  '/api/teams': ['/api/league'],
  '/api/league': ['/api/teams'],
  '/api/sports-orgs': ['/api/users'],
  // A rainout or reroute rewrites the game itself, which is read under /api/league (LK-1).
  '/api/weather-ops': ['/api/league'],
  // Accepting a co-parent invite moves the account to another family: its profile, SSO
  // profile and the family's school enrollments and invoices all change (SSO-2).
  '/api/family': ['/api/users', '/api/sso', '/api/education'],
};

/**
 * Who a bearer token belongs to: the JWT's user id when it has one (so an
 * hourly token refresh keeps the user's cache), otherwise the token itself.
 * Only compared in memory, never logged or sent anywhere.
 */
function tokenIdentity(token: string | null): string {
  if (!token) return 'anon';
  const uid = tokenAccount(token);
  return uid ? `u:${uid}` : `t:${token}`;
}

/** The user id a Firebase token names, or undefined when it cannot be read. */
function tokenAccount(token: string): string | undefined {
  try {
    const part = token.split('.')[1];
    if (part) {
      const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
      const claims = JSON.parse(new TextDecoder().decode(bytes)) as { user_id?: unknown; sub?: unknown };
      const uid = claims.user_id ?? claims.sub;
      if (typeof uid === 'string' && uid) return uid;
    }
  } catch {
    // not a JWT
  }
  return undefined;
}

/** Caller-supplied headers that can change the answer (a view-as session, say), in a stable order. */
function headerSignature(headers: HeadersInit | undefined): string {
  if (!headers) return '';
  const pairs: [string, string][] = [];
  new Headers(headers).forEach((value, name) => {
    if (name !== 'content-type') pairs.push([name, value]);
  });
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify(pairs);
}

export function createApiClient(config: ApiClientConfig): ApiClient {
  const { apiBase, orgId, getToken } = config;
  const CACHE_TTL = config.cacheTtlMs ?? 5 * 60 * 1000;
  const MUTATION_BYPASS_WINDOW = config.mutationBypassWindowMs ?? 30_000;

  const fetchRead = config.combineReads ? createReadCombiner({ apiBase: () => apiBase }) : (url: string, init?: RequestInit) => fetch(url, init);
  /** Signed-in GETs on their way, by who asked, how and for what. */
  const onItsWay = new Map<string, Promise<unknown>>();

  const cache = new Map<string, CacheEntry>();
  const recentMutations = new Map<string, number>();
  let impersonateEmail: string | null = null;
  // Counts changes of view, so leaving one and coming back is still a change.
  let viewSeq = 0;
  let signInLost = false;
  // Which signed-in identity the cache currently holds answers for.
  let cachedIdentity: string | null = null;
  // Eviction counter. A GET remembers the value when it starts and does not
  // cache its answer if an eviction covering its path happened meanwhile, or the
  // pre-write body would be cached after the write cleared the cache (AC-5).
  let evictionSeq = 0;
  let evictedAllSeq = 0;
  const evictedPathSeq = new Map<string, number>();

  /**
   * Every collection path a mutation touches, outermost first.
   *
   *   /api/teams/t1                    -> ['/api/teams']
   *   /api/sports-orgs/o1/teams/t1     -> ['/api/sports-orgs', '/api/teams']
   *
   * A nested collection is looked up at its own top-level route elsewhere
   * (`GET /api/teams`), so its cache has to be cleared under that name rather
   * than under the nested path it was written through.
   */
  function mutatedCollectionPaths(path: string): string[] {
    const query = path.indexOf('?');
    const clean = query === -1 ? path : path.slice(0, query);
    const parts = clean.split('/').filter(Boolean); // ['api','sports-orgs','o1','teams','t1']
    if (parts[0] !== 'api') return [`/${parts.slice(0, 2).join('/')}`];

    const paths: string[] = [];
    for (let i = 1; i < parts.length; i += 2) {
      const collection = `/api/${parts[i]}`;
      if (!paths.includes(collection)) paths.push(collection);
    }
    return paths.length > 0 ? paths : [clean];
  }

  function clearCache(path?: string): void {
    evictionSeq++;
    if (path) {
      for (const [key, entry] of cache) {
        if (entry.path.startsWith(path)) cache.delete(key);
      }
      recentMutations.set(path, Date.now());
      evictedPathSeq.set(path, evictionSeq);
    } else {
      cache.clear();
      evictedAllSeq = evictionSeq;
    }
  }

  function setImpersonationEmail(email: string | null): void {
    const next = email ? email.toLowerCase() : null;
    if (next === impersonateEmail) return;
    impersonateEmail = next;
    viewSeq++;
    // Responses are cached by identity too; entries fetched as one
    // identity must never be served to another.
    cache.clear();
  }

  function apiFetch<T = any>(path: string, options?: RequestInit): Promise<T> {
    const account = getToken.accountId?.();
    const plainGet = (!options?.method || options.method === 'GET') && !options?.body && !options?.signal && !options?.cache;
    if (!config.combineReads || !plainGet || !account) return request<T>(path, options);
    // evictionSeq: a read that left before a save is never handed to someone who asks after it. viewSeq: nor one made in
    // another view.
    const key = JSON.stringify([account, viewSeq, evictionSeq, headerSignature(options?.headers), path]);
    const same = onItsWay.get(key);
    if (same) return same as Promise<T>;
    const mine = request<T>(path, options);
    onItsWay.set(key, mine);
    const done = () => { onItsWay.delete(key); };
    mine.then(done, done);
    return mine;
  }

  async function request<T = any>(path: string, options?: RequestInit): Promise<T> {
    const isGet = !options?.method || options.method === 'GET';
    // Held for the whole request: the view may change while it waits, and its
    // answer belongs to the view that asked, not the one on screen when it lands.
    const viewAs = impersonateEmail;
    const viewSeqAtStart = viewSeq;
    const accountAtStart = getToken.accountId?.();

    // Fetched before the cache check, not just before the network call —
    // a response fetched while signed out must never be handed back after
    // the same tab signs in (or vice versa), so "is there a token" is part
    // of the cache key.
    const startedAtSeq = evictionSeq;
    let token = await getToken();

    // A different signed-in user in the same tab (sign out, sign in as someone
    // else) starts from an empty cache; the key carries identity as well (AC-4).
    const identity = tokenIdentity(token);
    if (cachedIdentity !== null && cachedIdentity !== identity) cache.clear();
    cachedIdentity = identity;

    const headerSig = headerSignature(options?.headers);
    const cacheKeyFor = (bearer: string | null) =>
      JSON.stringify([viewAs || '', tokenIdentity(bearer), headerSig, path, options?.body || '']);

    if (isGet) {
      const isBypassActive = [...recentMutations.entries()].some(
        ([prefix, ts]) => path.startsWith(prefix) && Date.now() - ts < MUTATION_BYPASS_WINDOW
      );
      if (!isBypassActive) {
        const cached = cache.get(cacheKeyFor(token));
        if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data as T;
      }
    }

    const separator = path.includes('?') ? '&' : '?';
    const fetchPath = `${path}${separator}organizationId=${orgId}`;

    // A signed-in request is never answered from the browser's HTTP cache. The
    // API's public GETs allow stale-while-revalidate, and a browser that had
    // just fetched one anonymously (a public page, the sign-in shell) handed
    // that body to the signed-in request for the same URL a moment later,
    // revalidating in the background, so an admin page could hold the public
    // version of a list. The API now varies
    // its answers on Authorization too; this keeps every site safe regardless,
    // until a site turns on trustApiCacheHeaders.
    const send = (bearer: string | null) => fetchRead(`${apiBase}${fetchPath}`, {
      ...(bearer && !config.trustApiCacheHeaders ? { cache: 'no-store' as RequestCache } : {}),
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'X-Organization-ID': orgId,
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(viewAs ? { 'X-Impersonate-Email': viewAs } : {}),
        ...options?.headers,
      },
    });

    let res = await send(token);

    // A 401 is how a lapsed sign-in shows up: a token that expired in a tab
    // that slept through its refresh, or none at all because the refresh
    // failed (see firebaseTokenGetter). Ask for a new token and send once
    // more. Resending is safe for a write too: the API checks the sign-in
    // before a route runs, so a 401 means nothing was done.
    if (res.status === 401) {
      const fresh = await getToken({ forceRefresh: true });
      // Someone else may have signed in while this waited, or the view it was
      // for may have ended. Neither may carry the earlier request. One sent with
      // no token goes by the account that was signed in when it was made; one
      // made before anybody was signed in belongs to no other person.
      const sentAs = (token && tokenAccount(token)) || accountAtStart;
      const freshAccount = fresh ? tokenAccount(fresh) : undefined;
      const switched = () => {
        const accountNow = getToken.accountId?.();
        return viewSeq !== viewSeqAtStart
          || (!!accountAtStart && accountNow !== accountAtStart)
          || (!!freshAccount && !!sentAs && freshAccount !== sentAs)
          || (!!freshAccount && accountNow !== undefined && freshAccount !== accountNow);
      };
      if (fresh && fresh !== token && !switched()) {
        token = fresh;
        res = await send(token);
      }
      // Asked again: the account can also change while the resend is out.
      if (res.status === 401 && !signInLost && !switched() && config.isSignedIn?.()) {
        signInLost = true;
        config.onSignInLost?.();
      }
    }
    if (res.ok && token && signInLost) {
      signInLost = false;
      config.onSignInRestored?.();
    }

    if (!res.ok) {
      let errorMsg = `API ${res.status}`;
      let errJson: unknown = null;
      try {
        const errText = await res.text();
        try {
          errJson = JSON.parse(errText);
          errorMsg = (errJson as any).error || (errJson as any).message || errText;
        } catch {
          errorMsg = errText || errorMsg;
        }
      } catch {
        // response body unreadable — keep the generic status message
      }
      const refusal = refusalFrom(res.status, errJson);
      if (refusal) throw refusal;
      const error = new Error(errorMsg) as Error & { status?: number };
      error.status = res.status;
      throw error;
    }

    if (res.status === 204) return {} as T;

    const data = await res.json();
    if (isGet) {
      // Keyed by the token this answer was fetched with, which a retry may
      // have changed: a signed-in answer must never land under the signed-out key.
      // Skipped when a write evicted this path while the request was in flight.
      const evictedSince =
        evictedAllSeq > startedAtSeq ||
        [...evictedPathSeq].some(([prefix, seq]) => seq > startedAtSeq && path.startsWith(prefix));
      if (!evictedSince) cache.set(cacheKeyFor(token), { data, ts: Date.now(), path });
    } else {
      // A mutation invalidates every collection its path names, not just the
      // first one. `/api/sports-orgs/{id}/teams/{id}` writes to the club AND to
      // the team document, so clearing only `/api/sports-orgs` left a five
      // minute stale `/api/teams` behind it: linking a team to a club appeared
      // to do nothing, because the refetched team list still showed the team
      // as unlinked.
      //
      // Path segments alternate collection/id, so the collections are the
      // even-indexed segments after the `/api` prefix.
      //
      // Related collections (RELATED_WRITES) are evicted too (AC-1..AC-3).
      const toClear = new Set<string>();
      for (const basePath of mutatedCollectionPaths(path)) {
        toClear.add(basePath);
        for (const related of RELATED_WRITES[basePath] ?? []) toClear.add(related);
      }
      for (const basePath of toClear) clearCache(basePath);
    }
    return data as T;
  }

  return { apiFetch, clearCache, setImpersonationEmail };
}
