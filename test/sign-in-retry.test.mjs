// A sign-in that lapsed is renewed once, and a lost one is reported. Boys of
// Summer, 28 Oct 2026: an admin's tab left open overnight missed its token
// refresh during a five-second network drop. The site's getter turned the
// failure into null, every signed-in call (a game edit included) went out
// signed out and was refused, and the page went on showing him signed in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient, firebaseTokenGetter } from '../dist/index.js';

const fresh = ['fresh', 'id', 'token'].join('-');
const stale = ['stale', 'id', 'token'].join('-');
const signedOut = { error: 'Unauthorized', message: 'Sign in required' };

function respond(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

// fetch answers 401 to a request without a token, or with the stale one; 200 otherwise.
function api() {
  const sent = [];
  global.fetch = async (url, init) => {
    const auth = init.headers.Authorization || null;
    sent.push({ url, auth, method: init.method || 'GET', body: init.body });
    return !auth || auth === `Bearer ${stale}` ? respond(401, signedOut) : respond(200, { ok: true, auth });
  };
  return sent;
}

function tokens(...answers) {
  const asked = [];
  const getToken = async (request) => { asked.push(request); return answers.length > 1 ? answers.shift() : answers[0]; };
  return { getToken, asked };
}

test('a 401 is retried once with a forced fresh token, and the answer comes back', async () => {
  const sent = api();
  const { getToken, asked } = tokens(stale, fresh);
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  const data = await c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{"homeTeamId":"a"}' });
  assert.equal(data.auth, `Bearer ${fresh}`);
  assert.deepEqual(asked[1], { forceRefresh: true });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body, '{"homeTeamId":"a"}');
});

test('a getter that returns the same token again is not sent twice', async () => {
  const sent = api();
  const { getToken } = tokens(stale);
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  await assert.rejects(c.apiFetch('/api/users/all-for-org'), /Unauthorized/);
  assert.equal(sent.length, 1);
});

test('signed in but no token to be had: the request fails and the lost sign-in is reported once', async () => {
  api();
  let lost = 0;
  const { getToken } = tokens(null);
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken, isSignedIn: () => true, onSignInLost: () => { lost += 1; } });
  await assert.rejects(c.apiFetch('/api/sports/coach-documents/all'), /Unauthorized/);
  await assert.rejects(c.apiFetch('/api/league/games/reschedule-requests'), /Unauthorized/);
  assert.equal(lost, 1);
});

test('a visitor who never signed in is not told their sign-in was lost', async () => {
  api();
  let lost = 0;
  const { getToken } = tokens(null);
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken, isSignedIn: () => false, onSignInLost: () => { lost += 1; } });
  await assert.rejects(c.apiFetch('/api/users/all-for-org'), /Unauthorized/);
  assert.equal(lost, 0);
});

test('when a signed-in request goes through again, the site hears the sign-in is back', async () => {
  api();
  const events = [];
  const { getToken } = tokens(null, null, fresh);
  const c = createApiClient({
    apiBase: 'https://api.test', orgId: 'org', getToken, isSignedIn: () => true,
    onSignInLost: () => events.push('lost'), onSignInRestored: () => events.push('restored'),
  });
  await assert.rejects(c.apiFetch('/api/users/all-for-org'), /Unauthorized/);
  await c.apiFetch('/api/users/all-for-org');
  assert.deepEqual(events, ['lost', 'restored']);
});

test('an answer fetched on the retry is cached as signed in, never under the signed-out key', async () => {
  const sent = api();
  const answers = [null, fresh];
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken: async () => (answers.length ? answers.shift() : null) });
  await c.apiFetch('/api/league/tournaments');
  // Signed out now: the signed-in answer must not be handed back from the cache.
  await assert.rejects(c.apiFetch('/api/league/tournaments'), /Unauthorized/);
  assert.equal(sent.length, 3);
});

test('firebaseTokenGetter: no user means no token, and a forced refresh is passed through', async () => {
  assert.equal(await firebaseTokenGetter(() => null)(), null);
  const calls = [];
  const user = { getIdToken: async (force) => { calls.push(force); return fresh; } };
  const get = firebaseTokenGetter(() => user);
  assert.equal(await get(), fresh);
  assert.equal(await get({ forceRefresh: true }), fresh);
  assert.deepEqual(calls, [false, true]);
});

test('firebaseTokenGetter: a failed token is fetched again forced; when that fails too it logs the code, never a token', async () => {
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    let n = 0;
    const flaky = { getIdToken: async (force) => { n += 1; if (!force) throw Object.assign(new Error('x'), { code: 'auth/network-request-failed' }); return fresh; } };
    assert.equal(await firebaseTokenGetter(() => flaky)(), fresh);
    assert.equal(n, 2);
    assert.equal(warned.length, 0);

    const broken = { getIdToken: async () => { throw Object.assign(new Error(stale), { code: 'auth/user-token-expired' }); } };
    assert.equal(await firebaseTokenGetter(() => broken)(), null);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /auth\/user-token-expired/);
    assert.doesNotMatch(warned[0], new RegExp(stale));
  } finally {
    console.warn = realWarn;
  }
});

// A readable token for one user, built here so none is written down.
const tokenFor = (uid, part) => ['h', btoa(JSON.stringify({ user_id: uid })), part].join('.');

test('a refused request is not sent again as the next person to sign in', async () => {
  const sent = [];
  global.fetch = async (url, init) => { sent.push(init.headers); return respond(401, signedOut); };
  let lost = 0;
  const { getToken } = tokens(tokenFor('first', 'old'), tokenFor('second', 'new'));
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken, isSignedIn: () => true, onSignInLost: () => { lost += 1; } });
  c.setImpersonationEmail('coach@example.com');
  await assert.rejects(c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), /Unauthorized/);
  assert.equal(sent.length, 1);
  assert.equal(lost, 0, 'the person now signed in has not lost anything');
});

test('the same person with a renewed token is sent again', async () => {
  const sent = [];
  global.fetch = async (url, init) => { sent.push(init.headers); return sent.length === 1 ? respond(401, signedOut) : respond(200, { ok: true }); };
  const { getToken } = tokens(tokenFor('first', 'old'), tokenFor('first', 'new'));
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  assert.deepEqual(await c.apiFetch('/api/users/me'), { ok: true });
  assert.equal(sent.length, 2);
});

test('a request that went out with no token is dropped once the view it was for has ended', async () => {
  const sent = [];
  global.fetch = async (url, init) => { sent.push(init.headers); return respond(401, signedOut); };
  let asks = 0;
  let c;
  const getToken = async () => {
    asks += 1;
    if (asks === 1) return null;
    c.setImpersonationEmail(null);
    return tokenFor('second', 'new');
  };
  c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  c.setImpersonationEmail('coach@example.com');
  await assert.rejects(c.apiFetch('/api/users/me'), /Unauthorized/);
  assert.equal(sent.length, 1);
});

/** A Firebase sign-in the test can change; `getToken` reads it as a site would. */
function signIn(user) {
  const auth = { currentUser: user };
  return { auth, getToken: firebaseTokenGetter(() => auth.currentUser) };
}
const userWith = (uid, getIdToken = async (force) => tokenFor(uid, force ? 'new' : 'old')) => ({ uid, getIdToken });
const noToken = async () => { throw Object.assign(new Error('offline'), { code: 'auth/network-request-failed' }); };

test('a save sent while one person\'s token would not come is not sent again as the next person', async () => {
  const { auth, getToken } = signIn(userWith('first', noToken));
  const sent = [];
  global.fetch = async (url, init) => { sent.push(init.headers); auth.currentUser = userWith('second'); return respond(401, signedOut); };
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  await assert.rejects(c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), /Unauthorized/);
  assert.equal(sent.length, 1);
});

test('the same person is still sent again once their token comes', async () => {
  const { auth, getToken } = signIn(userWith('first', noToken));
  const sent = [];
  global.fetch = async (url, init) => {
    sent.push(init.headers);
    if (sent.length > 1) return respond(200, { ok: true });
    auth.currentUser = userWith('first');
    return respond(401, signedOut);
  };
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  assert.deepEqual(await c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), { ok: true });
  assert.equal(sent[1].Authorization, `Bearer ${tokenFor('first', 'new')}`);
});

test('a request made before the page knew who was signed in is sent again once it does', async () => {
  const { auth, getToken } = signIn(null);
  let sent = 0;
  global.fetch = async () => { sent += 1; if (sent > 1) return respond(200, { ok: true }); auth.currentUser = userWith('first'); return respond(401, signedOut); };
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  assert.deepEqual(await c.apiFetch('/api/users/me'), { ok: true });
});

for (const [what, change] of [
  ['ended', (c) => c.setImpersonationEmail(null)],
  ['was left and reopened', (c) => { c.setImpersonationEmail(null); c.setImpersonationEmail('coach@example.com'); }],
]) {
  test(`a save is not sent again once the view it was made in ${what}`, async () => {
    const { getToken } = signIn(userWith('admin'));
    let sent = 0;
    const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
    global.fetch = async () => { sent += 1; change(c); return respond(401, signedOut); };
    c.setImpersonationEmail('coach@example.com');
    await assert.rejects(c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), /Unauthorized/);
    assert.equal(sent, 1);
  });
}

test('a change of account while the token renews drops the request, and the new person is not told their sign-in was lost', async () => {
  for (const renewed of [tokenFor('first', 'new'), null]) {
    let sent = 0;
    let lost = 0;
    global.fetch = async () => { sent += 1; return respond(401, signedOut); };
    const { auth, getToken } = signIn(userWith('first', async (force) => {
      if (!force) return tokenFor('first', 'old');
      auth.currentUser = userWith('second');
      return renewed ?? noToken();
    }));
    const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken, isSignedIn: () => true, onSignInLost: () => { lost += 1; } });
    await assert.rejects(c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), /Unauthorized/);
    assert.deepEqual([sent, lost], [1, 0]);
  }
});

test('a change of account while the resend is out does not tell the new person their sign-in was lost', async () => {
  const { auth, getToken } = signIn(userWith('first'));
  let sent = 0;
  let lost = 0;
  global.fetch = async () => { sent += 1; if (sent === 2) auth.currentUser = userWith('second'); return respond(401, signedOut); };
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken, isSignedIn: () => true, onSignInLost: () => { lost += 1; } });
  await assert.rejects(c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), /Unauthorized/);
  assert.deepEqual([sent, lost], [2, 0]);
});

test('a request made before anybody signed in is not sent as a person who has since left', async () => {
  const { auth, getToken } = signIn(null);
  let sent = 0;
  global.fetch = async () => {
    sent += 1;
    auth.currentUser = userWith('first', async () => { auth.currentUser = userWith('second'); return tokenFor('first', 'new'); });
    return respond(401, signedOut);
  };
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  await assert.rejects(c.apiFetch('/api/league/games/g1', { method: 'PUT', body: '{}' }), /Unauthorized/);
  assert.equal(sent, 1);
});

test('an account id with accented letters is read as written', async () => {
  const uid = 'jos\u00e9';
  const token = (part) => ['h', Buffer.from(JSON.stringify({ user_id: uid })).toString('base64url'), part].join('.');
  const { getToken } = signIn(userWith(uid, async (force) => token(force ? 'new' : 'old')));
  let sent = 0;
  global.fetch = async () => { sent += 1; return sent === 1 ? respond(401, signedOut) : respond(200, { ok: true }); };
  const c = createApiClient({ apiBase: 'https://api.test', orgId: 'org', getToken });
  assert.deepEqual(await c.apiFetch('/api/users/me'), { ok: true });
});
