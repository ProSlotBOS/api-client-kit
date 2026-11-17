// Stale-read audit: each test asserts the CORRECT behavior; a failure confirms the bug.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../dist/index.js';

function harness({ getToken = () => Promise.resolve('token') } = {}) {
  const log = [];
  let version = 1;
  global.fetch = async (url, init) => {
    const u = new URL(url);
    const method = init?.method || 'GET';
    log.push({ method, path: u.pathname, headers: init?.headers });
    const body = { path: u.pathname, version };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createApiClient({ apiBase: 'https://api.test', orgId: 'test-org', getToken });
  const gets = (p) => log.filter((l) => l.method === 'GET' && l.path === p).length;
  return { client, log, gets, bump: () => { version++; } };
}

async function staleAfterWrite({ read, write }) {
  const h = harness();
  await h.client.apiFetch(read);
  assert.equal(h.gets(read), 1);
  await h.client.apiFetch(write.path, { method: write.method, body: JSON.stringify({ x: 1 }) });
  await h.client.apiFetch(read);
  return h.gets(read);
}

test('AC-1: PUT /api/teams/:id evicts cached /api/league/games', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/league/games', write: { method: 'PUT', path: '/api/teams/t1' } }), 2);
});
test('AC-1: PUT /api/teams/:id evicts cached /api/league/standings', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/league/standings', write: { method: 'PUT', path: '/api/teams/t1' } }), 2);
});
test('AC-1: PUT /api/teams/:id evicts cached tournament registrations', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/league/tournaments/tn1/registrations', write: { method: 'PUT', path: '/api/teams/t1' } }), 2);
});
test('AC-2: PUT /api/league/tournaments/:id (roster lock) evicts cached /api/teams', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/teams', write: { method: 'PUT', path: '/api/league/tournaments/tn1' } }), 2);
});
test('LK-1: POST /api/weather-ops/games/:id/weather-status evicts cached /api/league/games', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/league/games', write: { method: 'POST', path: '/api/weather-ops/games/g1/weather-status' } }), 2);
});
test('LK-1: POST /api/weather-ops/games/:id/reroute evicts cached /api/league/games', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/league/games', write: { method: 'POST', path: '/api/weather-ops/games/g1/reroute' } }), 2);
});
test('AC-3: POST /api/sports-orgs/:id/members evicts cached /api/users/all-for-org', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/users/all-for-org', write: { method: 'POST', path: '/api/sports-orgs/o1/members' } }), 2);
});
test('AC-3: DELETE /api/sports-orgs/:id/members/:uid evicts cached /api/users/all-for-org', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/users/all-for-org', write: { method: 'DELETE', path: '/api/sports-orgs/o1/members/u1' } }), 2);
});
test('AC-3: POST /api/sports-orgs/:id/teams/:teamId evicts cached /api/users/all-for-org', async () => {
  assert.equal(await staleAfterWrite({ read: '/api/users/all-for-org', write: { method: 'POST', path: '/api/sports-orgs/o1/teams/t1' } }), 2);
});
for (const read of ['/api/education/enrollments/mine', '/api/education/enrollments/invoices', '/api/users/by-firebase-uid/u1', '/api/sso/profile']) {
  test(`SSO-2: POST /api/family/invite/:id/accept evicts cached ${read}`, async () => {
    assert.equal(await staleAfterWrite({ read, write: { method: 'POST', path: '/api/family/invite/inv1/accept' } }), 2);
  });
}

test('AC-4: a different signed-in token (other user, same tab) is not served the first user\'s cached read', async () => {
  let tok = 'token-user-A';
  const h = harness({ getToken: () => Promise.resolve(tok) });
  await h.client.apiFetch('/api/family/mine');
  tok = 'token-user-B';
  await h.client.apiFetch('/api/family/mine');
  assert.equal(h.gets('/api/family/mine'), 2);
});
test('AC-4: a read with X-View-As-Session is not answered from the admin\'s own cached read', async () => {
  const h = harness();
  await h.client.apiFetch('/api/education/enrollments/mine');
  await h.client.apiFetch('/api/education/enrollments/mine', { headers: { 'X-View-As-Session': 'sess1' } });
  assert.equal(h.gets('/api/education/enrollments/mine'), 2);
});

test('AC-5: a GET in flight during a write does not cache its pre-write answer', async () => {
  const pending = [];
  let version = 1;
  global.fetch = async (url, init) => {
    const u = new URL(url);
    const method = init?.method || 'GET';
    if (method === 'GET') {
      const v = version; // server state when the request is served
      return new Promise((resolve) => pending.push(() => resolve({ ok: true, status: 200, json: async () => ({ v }) })));
    }
    version = 2;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const client = createApiClient({ apiBase: 'https://api.test', orgId: 'o', getToken: () => Promise.resolve('t'), mutationBypassWindowMs: 20 });
  const slowGet = client.apiFetch('/api/teams');
  await new Promise((r) => setTimeout(r, 5));
  await client.apiFetch('/api/teams/t1', { method: 'PUT', body: '{}' }); // write completes, cache cleared
  pending.shift()(); // the old GET now resolves with pre-write data
  assert.equal((await slowGet).v, 1);
  await new Promise((r) => setTimeout(r, 40)); // bypass window over
  const next = client.apiFetch('/api/teams');
  await new Promise((r) => setTimeout(r, 5));
  const served = pending.length === 0; // true => answered from cache (stale)
  pending.shift()?.();
  await next;
  assert.equal(served, false, 'pre-write answer was cached after the eviction and served after the bypass window');
});
