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
interface ReadCombinerConfig {
    /** Base URL of the API, as the URLs passed in begin. Read on each call, for a client configured after it is made. */
    apiBase: () => string;
    /** How long to wait for more reads, in ms. Default 20. */
    waitMs?: number;
}
/** True when the API would answer this path (query included) as part of a combined read. */
declare function isCombinableRead(path: string): boolean;
declare function createReadCombiner(config: ReadCombinerConfig): (url: string, init?: RequestInit) => Promise<Response>;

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

/** What apiFetch asks getToken for. */
interface TokenRequest {
    /** A new token from Firebase rather than the one it holds: the API refused the request as signed out. */
    forceRefresh?: boolean;
}
interface ApiClientConfig {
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
interface TokenGetter {
    (request?: TokenRequest): Promise<string | null>;
    /**
     * The signed-in account's id, null when nobody is, undefined when unknown.
     * Known even when a token will not come, so a request sent without one is
     * still never sent again as the next person to sign in.
     */
    accountId?: () => string | null | undefined;
}
/** The part of a Firebase user firebaseTokenGetter reads (`auth.currentUser`). */
interface IdTokenSource {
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
declare function firebaseTokenGetter(currentUser: () => IdTokenSource | null | undefined): TokenGetter;
interface ApiClient {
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
declare class ApiRefusal extends Error {
    readonly status: number;
    /** The API's machine-readable reason (`code` or `reason`), when it gave one. */
    readonly code: string | null;
    readonly isApiRefusal = true;
    constructor(message: string, status: number, code?: string | null);
}
/** True for an ApiRefusal, including one from another copy of this package. */
declare function isApiRefusal(err: unknown): err is ApiRefusal;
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
declare function logApiFailure(context: string, err: unknown): string | null;
declare function createApiClient(config: ApiClientConfig): ApiClient;

export { type ApiClient, type ApiClientConfig, ApiRefusal, type IdTokenSource, type ReadCombinerConfig, type TokenGetter, type TokenRequest, createApiClient, createReadCombiner, firebaseTokenGetter, isApiRefusal, isCombinableRead, logApiFailure };
