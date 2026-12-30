"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/index.ts
var src_exports = {};
__export(src_exports, {
  ApiRefusal: () => ApiRefusal,
  createApiClient: () => createApiClient,
  createReadCombiner: () => createReadCombiner,
  firebaseTokenGetter: () => firebaseTokenGetter,
  isApiRefusal: () => isApiRefusal,
  isCombinableRead: () => isCombinableRead,
  logApiFailure: () => logApiFailure
});
module.exports = __toCommonJS(src_exports);

// src/combineReads.ts
var MAX_READS = 20;
var MAX_URL = 6e3;
var MAX_PATH = 400;
var ID = "[A-Za-z0-9_-]{1,128}";
var COMBINABLE = [
  "/api/schedules/availability/trainers(/days)?",
  `/api/teams/${ID}/(roster|schedule)`,
  `/api/tryouts/${ID}/registrations`,
  `/api/education/os/students/${ID}/record`,
  "/api/(spaces|class-types|membership-plans|trainers)/order"
].map((p) => new RegExp(`^${p}$`));
function isCombinableRead(path) {
  if (path.length > MAX_PATH || !/^\/api\/[\x21-\x7e]*$/.test(path) || /[\\#]/.test(path)) return false;
  const [pathname, ...rest] = path.split("?");
  return rest.length <= 1 && COMBINABLE.some((re) => re.test(pathname));
}
function createReadCombiner(config) {
  const groups = /* @__PURE__ */ new Map();
  const refusedFor = /* @__PURE__ */ new Set();
  async function send(key, base, reads) {
    const alone = (r) => r.resolve(fetch(r.url, r.init));
    if (reads.length === 1) return alone(reads[0]);
    let results = null;
    try {
      const res = await fetch(`${base}/api/reads?${reads.map((r) => `get=${encodeURIComponent(r.path)}`).join("&")}`, reads[0].init);
      if (res.ok) {
        const body = await res.json();
        if (Array.isArray(body?.results) && body.results.length === reads.length) results = body.results;
      } else if ([400, 403, 404].includes(res.status)) refusedFor.add(key);
    } catch {
    }
    reads.forEach((r, i) => {
      const got = results?.[i];
      if (!got || got.path !== r.path || typeof got.status !== "number" || got.status < 200 || got.status > 599 || got.status === 502 || got.status === 504) return alone(r);
      const empty = got.status === 204 || got.status === 205 || got.status === 304;
      r.resolve(new Response(empty ? null : JSON.stringify(got.body ?? null), { status: got.status, headers: { "Content-Type": "application/json" } }));
    });
  }
  function flush(key, base) {
    const waiting = groups.get(key) ?? [];
    groups.delete(key);
    let batch = [];
    let length = 0;
    for (const read of waiting) {
      const size = encodeURIComponent(read.path).length + 5;
      if (batch.length === MAX_READS || batch.length > 0 && length + size > MAX_URL) {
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
    const path = url.startsWith(`${base}/`) ? url.slice(base.length) : "";
    if (init.method && init.method !== "GET" || init.body || init.signal || !headers.has("authorization") || headers.has("x-view-as-session") || !isCombinableRead(path)) return fetch(url, init);
    const sent = [];
    headers.forEach((value, name) => {
      if (name !== "content-type") sent.push(`${name}:${value}`);
    });
    const key = JSON.stringify([base, init.cache ?? "", sent.sort()]);
    if (refusedFor.has(key)) return fetch(url, init);
    return new Promise((resolve) => {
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

// src/index.ts
function firebaseTokenGetter(currentUser) {
  const getToken = async (request) => {
    const user = currentUser();
    if (!user) return null;
    try {
      return await user.getIdToken(request?.forceRefresh === true);
    } catch {
      try {
        return await user.getIdToken(true);
      } catch (err) {
        const code = err && typeof err.code === "string" ? err.code : "unknown";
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
var ApiRefusal = class extends Error {
  constructor(message, status, code = null) {
    super(message);
    this.isApiRefusal = true;
    this.name = "ApiRefusal";
    this.status = status;
    this.code = code;
  }
};
function isApiRefusal(err) {
  return Boolean(err && typeof err === "object" && err.isApiRefusal === true);
}
function logApiFailure(context, err) {
  if (isApiRefusal(err)) {
    console.warn(`${context}:`, err.message);
    return err.message;
  }
  console.error(`${context}:`, err);
  return null;
}
var HTTP_PHRASE = /^(bad request|unauthorized|forbidden|not found|method not allowed|conflict|unprocessable entity|too many requests)\.?$/i;
function refusalFrom(status, body) {
  if (status < 400 || status >= 500 || status === 401) return null;
  if (!body || typeof body !== "object") return null;
  const { error, message, code, reason } = body;
  if (status === 404 && error === "Endpoint not found") return null;
  const text = [error, message].find((v) => typeof v === "string" && v.trim() !== "" && !HTTP_PHRASE.test(v.trim()));
  if (!text) return null;
  const why = typeof code === "string" ? code : typeof reason === "string" ? reason : null;
  return new ApiRefusal(text, status, why);
}
var RELATED_WRITES = {
  "/api/teams": ["/api/league"],
  "/api/league": ["/api/teams"],
  "/api/sports-orgs": ["/api/users"],
  // A rainout or reroute rewrites the game itself, which is read under /api/league (LK-1).
  "/api/weather-ops": ["/api/league"],
  // Accepting a co-parent invite moves the account to another family: its profile, SSO
  // profile and the family's school enrollments and invoices all change (SSO-2).
  "/api/family": ["/api/users", "/api/sso", "/api/education"]
};
function tokenIdentity(token) {
  if (!token) return "anon";
  const uid = tokenAccount(token);
  return uid ? `u:${uid}` : `t:${token}`;
}
function tokenAccount(token) {
  try {
    const part = token.split(".")[1];
    if (part) {
      const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const bytes = Uint8Array.from(atob(b64 + "=".repeat((4 - b64.length % 4) % 4)), (c) => c.charCodeAt(0));
      const claims = JSON.parse(new TextDecoder().decode(bytes));
      const uid = claims.user_id ?? claims.sub;
      if (typeof uid === "string" && uid) return uid;
    }
  } catch {
  }
  return void 0;
}
function headerSignature(headers) {
  if (!headers) return "";
  const pairs = [];
  new Headers(headers).forEach((value, name) => {
    if (name !== "content-type") pairs.push([name, value]);
  });
  pairs.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return JSON.stringify(pairs);
}
function createApiClient(config) {
  const { apiBase, orgId, getToken } = config;
  const CACHE_TTL = config.cacheTtlMs ?? 5 * 60 * 1e3;
  const MUTATION_BYPASS_WINDOW = config.mutationBypassWindowMs ?? 3e4;
  const fetchRead = config.combineReads ? createReadCombiner({ apiBase: () => apiBase }) : (url, init) => fetch(url, init);
  const onItsWay = /* @__PURE__ */ new Map();
  const cache = /* @__PURE__ */ new Map();
  const recentMutations = /* @__PURE__ */ new Map();
  let impersonateEmail = null;
  let viewSeq = 0;
  let signInLost = false;
  let cachedIdentity = null;
  let evictionSeq = 0;
  let evictedAllSeq = 0;
  const evictedPathSeq = /* @__PURE__ */ new Map();
  function mutatedCollectionPaths(path) {
    const query = path.indexOf("?");
    const clean = query === -1 ? path : path.slice(0, query);
    const parts = clean.split("/").filter(Boolean);
    if (parts[0] !== "api") return [`/${parts.slice(0, 2).join("/")}`];
    const paths = [];
    for (let i = 1; i < parts.length; i += 2) {
      const collection = `/api/${parts[i]}`;
      if (!paths.includes(collection)) paths.push(collection);
    }
    return paths.length > 0 ? paths : [clean];
  }
  function clearCache(path) {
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
  function setImpersonationEmail(email) {
    const next = email ? email.toLowerCase() : null;
    if (next === impersonateEmail) return;
    impersonateEmail = next;
    viewSeq++;
    cache.clear();
  }
  function apiFetch(path, options) {
    const account = getToken.accountId?.();
    const plainGet = (!options?.method || options.method === "GET") && !options?.body && !options?.signal && !options?.cache;
    if (!config.combineReads || !plainGet || !account) return request(path, options);
    const key = JSON.stringify([account, viewSeq, evictionSeq, headerSignature(options?.headers), path]);
    const same = onItsWay.get(key);
    if (same) return same;
    const mine = request(path, options);
    onItsWay.set(key, mine);
    const done = () => {
      onItsWay.delete(key);
    };
    mine.then(done, done);
    return mine;
  }
  async function request(path, options) {
    const isGet = !options?.method || options.method === "GET";
    const viewAs = impersonateEmail;
    const viewSeqAtStart = viewSeq;
    const accountAtStart = getToken.accountId?.();
    const startedAtSeq = evictionSeq;
    let token = await getToken();
    const identity = tokenIdentity(token);
    if (cachedIdentity !== null && cachedIdentity !== identity) cache.clear();
    cachedIdentity = identity;
    const headerSig = headerSignature(options?.headers);
    const cacheKeyFor = (bearer) => JSON.stringify([viewAs || "", tokenIdentity(bearer), headerSig, path, options?.body || ""]);
    if (isGet) {
      const isBypassActive = [...recentMutations.entries()].some(
        ([prefix, ts]) => path.startsWith(prefix) && Date.now() - ts < MUTATION_BYPASS_WINDOW
      );
      if (!isBypassActive) {
        const cached = cache.get(cacheKeyFor(token));
        if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data;
      }
    }
    const separator = path.includes("?") ? "&" : "?";
    const fetchPath = `${path}${separator}organizationId=${orgId}`;
    const send = (bearer) => fetchRead(`${apiBase}${fetchPath}`, {
      ...bearer && !config.trustApiCacheHeaders ? { cache: "no-store" } : {},
      ...options,
      headers: {
        "Content-Type": "application/json",
        "X-Organization-ID": orgId,
        ...bearer ? { Authorization: `Bearer ${bearer}` } : {},
        ...viewAs ? { "X-Impersonate-Email": viewAs } : {},
        ...options?.headers
      }
    });
    let res = await send(token);
    if (res.status === 401) {
      const fresh = await getToken({ forceRefresh: true });
      const sentAs = token && tokenAccount(token) || accountAtStart;
      const freshAccount = fresh ? tokenAccount(fresh) : void 0;
      const switched = () => {
        const accountNow = getToken.accountId?.();
        return viewSeq !== viewSeqAtStart || !!accountAtStart && accountNow !== accountAtStart || !!freshAccount && !!sentAs && freshAccount !== sentAs || !!freshAccount && accountNow !== void 0 && freshAccount !== accountNow;
      };
      if (fresh && fresh !== token && !switched()) {
        token = fresh;
        res = await send(token);
      }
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
      let errJson = null;
      try {
        const errText = await res.text();
        try {
          errJson = JSON.parse(errText);
          errorMsg = errJson.error || errJson.message || errText;
        } catch {
          errorMsg = errText || errorMsg;
        }
      } catch {
      }
      const refusal = refusalFrom(res.status, errJson);
      if (refusal) throw refusal;
      const error = new Error(errorMsg);
      error.status = res.status;
      throw error;
    }
    if (res.status === 204) return {};
    const data = await res.json();
    if (isGet) {
      const evictedSince = evictedAllSeq > startedAtSeq || [...evictedPathSeq].some(([prefix, seq]) => seq > startedAtSeq && path.startsWith(prefix));
      if (!evictedSince) cache.set(cacheKeyFor(token), { data, ts: Date.now(), path });
    } else {
      const toClear = /* @__PURE__ */ new Set();
      for (const basePath of mutatedCollectionPaths(path)) {
        toClear.add(basePath);
        for (const related of RELATED_WRITES[basePath] ?? []) toClear.add(related);
      }
      for (const basePath of toClear) clearCache(basePath);
    }
    return data;
  }
  return { apiFetch, clearCache, setImpersonationEmail };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ApiRefusal,
  createApiClient,
  createReadCombiner,
  firebaseTokenGetter,
  isApiRefusal,
  isCombinableRead,
  logApiFailure
});
//# sourceMappingURL=index.cjs.map