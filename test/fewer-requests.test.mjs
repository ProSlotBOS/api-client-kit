// Fewer requests for the same page: small reads go out together, a read on its way is shared, and a signed-in read can
// leave off the option that made every one of them cost a second, permission, request. All off unless a site asks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient, createReadCombiner, isCombinableRead } from '../dist/index.js';

const API = 'https://api.test';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const alone = (path) => json({ from: path });

/** A stand-in API. `together` answers GET /api/reads; anything else answers by its own path. */
function api({ together, own = alone } = {}) {
  const sent = [];
  global.fetch = async (url, init = {}) => {
    const path = url.slice(API.length);
    sent.push({ path, init, get: new URL(url).searchParams.getAll('get') });
    if (path.startsWith('/api/reads')) {
      const paths = new URL(url).searchParams.getAll('get');
      return together ? together(paths) : json({ results: paths.map((p) => ({ path: p, status: 200, body: { from: p } })) });
    }
    return own(path);
  };
  return sent;
}
const as = (who, extra = {}) => ({ headers: { Authorization: `Bearer ${who}`, 'X-Organization-ID': 'club', ...extra } });
const combiner = () => createReadCombiner({ apiBase: () => API, waitMs: 5 });
const roster = (n) => `/api/teams/t${n}/roster`;

test('reads asked for together go out as one, and each gets its own answer', async () => {
  const sent = api({ together: (paths) => json({ results: paths.map((path, i) => (i === 1 ? { path, status: 403, body: { error: 'Not yours' } } : { path, status: 200, body: { from: path } })) }) });
  const read = combiner();
  const got = await Promise.all([1, 2, 3].map((n) => read(API + roster(n), as('a'))));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].get, [1, 2, 3].map(roster));
  assert.equal(new Headers(sent[0].init.headers).get('authorization'), 'Bearer a');
  assert.deepEqual(got.map((r) => r.status), [200, 403, 200]);
  assert.deepEqual(await got[2].json(), { from: roster(3) });
  assert.deepEqual(await got[1].json(), { error: 'Not yours' });
});

test('two callers are never put together', async () => {
  const sent = api();
  const read = combiner();
  await Promise.all([read(API + roster(1), as('a')), read(API + roster(2), as('a')), read(API + roster(3), as('b')), read(API + roster(4), as('b')),
    read(API + roster(5), as('a', { 'X-Impersonate-Email': 'p@example.test' })), read(API + roster(6), as('a', { 'X-Impersonate-Email': 'p@example.test' }))]);
  assert.deepEqual(sent.map((s) => s.get), [[roster(1), roster(2)], [roster(3), roster(4)], [roster(5), roster(6)]]);
});

test('what cannot be combined goes out as it was', async () => {
  const sent = api();
  const read = combiner();
  const asked = [
    [API + roster(1), { headers: {} }], [API + roster(2), { headers: {} }],
    [API + roster(3), { ...as('a'), method: 'POST', body: '{}' }],
    [API + roster(4), as('a', { 'X-View-As-Session': 's' })], [API + roster(5), as('a', { 'X-View-As-Session': 's' })],
    [`${API}/api/users`, as('a')], [`${API}/api/teams`, as('a')],
    [API + roster(6), { ...as('a'), signal: new AbortController().signal }],
    ['https://elsewhere.test/api/teams/t1/roster', as('a')],
    [API + roster(7), as('a')], // alone
  ];
  global.fetch = ((inner) => async (url, init) => (url.startsWith(API) ? inner(url, init) : (sent.push({ path: url, init }), json({}))))(global.fetch);
  await Promise.all(asked.map(([url, init]) => read(url, init)));
  assert.equal(sent.filter((s) => s.path.includes('/api/reads')).length, 0);
  assert.equal(sent.length, asked.length);
});

test('at most 20 to a request', async () => {
  const sent = api();
  const read = combiner();
  await Promise.all(Array.from({ length: 41 }, (_, n) => read(API + roster(n), as('a'))));
  assert.deepEqual(sent.map((s) => s.get.length), [20, 20, 0]);
});

test('an API without the route, or one that fails, is asked one by one', async () => {
  for (const together of [() => json({ error: 'Endpoint not found' }, 404), () => json({}, 500), () => { throw new TypeError('offline'); }, () => json({ results: [] }), () => json({ nope: 1 })]) {
    const sent = api({ together });
    const read = combiner();
    const got = await Promise.all([1, 2].map((n) => read(API + roster(n), as('a'))));
    assert.deepEqual(await Promise.all(got.map((r) => r.json())), [{ from: roster(1) }, { from: roster(2) }]);
    assert.equal(sent.length, 3);
  }
});

test('once refused, the combined read is not tried again for that caller', async () => {
  const sent = api({ together: () => json({}, 404) });
  const read = combiner();
  const two = () => Promise.all([1, 2].map((n) => read(API + roster(n), as('a'))));
  await two(); await two();
  assert.equal(sent.filter((s) => s.path.startsWith('/api/reads')).length, 1);
});

test('one that did not finish is asked again by itself', async () => {
  const sent = api({ together: (paths) => json({ results: paths.map((path, i) => ({ path, status: i ? 504 : 200, body: { from: path } })) }) });
  const read = combiner();
  const got = await Promise.all([1, 2].map((n) => read(API + roster(n), as('a'))));
  assert.deepEqual(got.map((r) => r.status), [200, 200]);
  assert.deepEqual(sent.slice(1).map((s) => s.path), [roster(2)]);
});

test('only the routes the API combines are combinable', () => {
  for (const ok of [roster(1), `${roster(1)}?organizationId=club`, '/api/tryouts/x/registrations', '/api/schedules/availability/trainers/days?from=2027-01-01&to=2027-01-07&trainerId=c',
    '/api/education/os/students/s/record?sections=medical,authorizedPickup', '/api/spaces/order']) assert.equal(isCombinableRead(ok), true, ok);
  for (const no of ['/api/teams', '/api/teams/a/b/roster', '/api/reads?get=x', '/api/teams/t/roster?a=1?b=2', `${roster(1)}?a=${'x'.repeat(400)}`, '/api/users/me']) assert.equal(isCombinableRead(no), false, no);
});

const token = (uid) => `x.${Buffer.from(JSON.stringify({ user_id: uid })).toString('base64url')}.y`;
function client(options, who = { uid: 'u1' }) {
  const getToken = Object.assign(async () => (who.uid ? token(who.uid) : null), { accountId: () => who.uid });
  return createApiClient({ apiBase: API, orgId: 'club', getToken, ...options });
}

test('a signed-in read on its way is shared, but never across a save, a view or a person', async () => {
  const sent = api();
  const who = { uid: 'u1' };
  const c = client({ combineReads: true }, who);
  const [a, b] = await Promise.all([c.apiFetch('/api/users/me'), c.apiFetch('/api/users/me')]);
  assert.deepEqual(a, b);
  assert.equal(sent.length, 1);

  c.clearCache();
  const before = c.apiFetch('/api/teams');
  c.clearCache('/api/teams');
  await Promise.all([before, c.apiFetch('/api/teams')]);
  assert.equal(sent.length, 3);

  c.clearCache();
  const mine = c.apiFetch('/api/teams');
  c.setImpersonationEmail('p@example.test');
  await Promise.all([mine, c.apiFetch('/api/teams')]);
  assert.equal(sent.length, 5);

  c.clearCache();
  const first = c.apiFetch('/api/teams');
  who.uid = 'u2';
  await Promise.all([first, c.apiFetch('/api/teams')]);
  assert.equal(sent.length, 7);
});

test('a shared read that fails fails for everyone, and the next one asks again', async () => {
  let status = 500;
  const sent = api({ own: (path) => json({ from: path }, status) });
  const c = client({ combineReads: true });
  const both = await Promise.allSettled([c.apiFetch('/api/users/me'), c.apiFetch('/api/users/me')]);
  assert.deepEqual(both.map((r) => r.status), ['rejected', 'rejected']);
  status = 200;
  await c.apiFetch('/api/users/me');
  assert.equal(sent.length, 2);
});

test('the client’s own team reads go out together, and are kept as before', async () => {
  const sent = api();
  const c = client({ combineReads: true });
  await Promise.all([1, 2, 3].map((n) => c.apiFetch(roster(n))));
  assert.equal(sent.length, 1);
  await c.apiFetch(roster(2));
  assert.equal(sent.length, 1);
});

test('off unless asked for', async () => {
  const sent = api();
  const c = client({});
  await Promise.all([1, 2].map((n) => c.apiFetch(roster(n))));
  await Promise.all([c.apiFetch('/api/users/me'), c.apiFetch('/api/users/me')]);
  assert.equal(sent.length, 4);
  assert.ok(sent.every((s) => s.init.cache === 'no-store'));
});

test('trustApiCacheHeaders leaves no-store off a signed-in read', async () => {
  const sent = api();
  await client({ trustApiCacheHeaders: true }).apiFetch('/api/users/me');
  assert.equal(sent[0].init.cache, undefined);
  assert.ok(sent[0].init.headers.Authorization);
});
