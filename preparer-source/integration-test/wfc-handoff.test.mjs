// Run with Node 24, WFC_SOURCE_ROOT pointing at a WFC checkout with npm ci,
// and --import <WFC_SOURCE_ROOT>/node_modules/tsx/dist/loader.mjs.
// This exercises the real WFC router/middleware and real Preparer HTTP server.
// Only the WFC account authority/database are fixtures; no production data is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createWorkspaceService } from '../app/workspace-service.mjs';

const wfc = process.env.WFC_SOURCE_ROOT;
assert.ok(wfc, 'Set WFC_SOURCE_ROOT to the actual WFC checkout; this test cannot substitute a gateway stub.');
process.env.JWT_SECRET = 'isolated-handoff-contract-fixture-secret';
process.env.DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/fixture';
process.env.MINIO_ACCESS_KEY = 'isolated-fixture-key';
process.env.MINIO_SECRET_KEY = 'isolated-fixture-secret';
process.env.NODE_ENV = 'test';
const requireWfc = createRequire(path.join(wfc, 'package.json'));
const express = requireWfc('express');
const { createPreparerRouter, preparerHttpFetch } = await import(pathToFileURL(path.join(wfc, 'server/routes/preparerRoutes.ts')));
const { signAccessToken, verifyAccessToken } = await import(pathToFileURL(path.join(wfc, 'server/auth.ts')));
const { pool } = await import(pathToFileURL(path.join(wfc, 'server/db.ts')));
const USER = '380e4cb8-32ea-4ae0-92fa-4011a5abe0a0';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

test('actual WFC gateway hands off to the actual Preparer server, enforces authority and revokes logout', async t => {
  const parent = await fs.realpath(os.tmpdir()), root = await fs.mkdtemp(path.join(parent, 'preparer-wfc-contract-'));
  const control = { role: 'admin', revoked: false, accountRequests: 0 };
  const originalQuery = pool.query;
  pool.query = async (sql, values) => {
    assert.match(sql, /^SELECT is_admin FROM users WHERE id = \$1$/);
    assert.deepEqual(values, [USER]);
    return { rows: [{ is_admin: control.role === 'admin' }] };
  };
  const authority = http.createServer((req, res) => {
    assert.equal(req.url, '/api/users/me'); assert.equal(req.method, 'GET'); control.accountRequests++;
    let valid = false;
    try { valid = verifyAccessToken(String(req.headers.authorization || '').replace(/^Bearer /, '')).sub === USER; } catch { }
    res.setHeader('Content-Type', 'application/json');
    if (!valid || control.revoked) { res.writeHead(401); res.end(JSON.stringify({ error: 'Fixture token refused' })); return; }
    res.end(JSON.stringify({ user: { id: USER, email: 'contract@example.test', role: control.role, isAdmin: control.role === 'admin' } }));
  });
  const authorityOrigin = await listen(authority);
  const config = { mode: 'live', wfcOrigin: authorityOrigin, host: '127.0.0.1', port: 0, publicOrigin: 'http://127.0.0.1:0', configuration: {}, sdkDirectory: null,
    packageModulePath: fileURLToPath(new URL('../../routings-model-package/index.mjs', import.meta.url)) };
  for (const key of ['dataDirectory', 'workDirectory', 'outputDirectory', 'sourceRoot', 'importRoot']) { config[key] = path.join(root, key); await fs.mkdir(config[key]); }
  // The production gateway permits the fixed public port 8083. Its native
  // transport must pin that Host/Origin while connecting to our ephemeral port.
  const publicOrigin = 'http://127.0.0.1:8083';
  // A fixed public origin with an ephemeral listener preserves the actual
  // Host/Origin checks instead of weakening the gateway destination validator.
  config.publicOrigin = publicOrigin;
  const addressReservation = http.createServer(); const internalOrigin = await listen(addressReservation);
  config.port = addressReservation.address().port; await close(addressReservation);
  const service = await createWorkspaceService({ config, env: {}, apsFetch() { assert.fail('No Autodesk calls allowed'); } });
  await service.listen();
  const app = express(); app.use(express.json());
  app.use('/api/preparer', createPreparerRouter({ env: { WFC_PREPARER_INTERNAL_ORIGIN: internalOrigin, WFC_PREPARER_PUBLIC_ORIGIN: publicOrigin } }));
  const gateway = http.createServer(app), gatewayOrigin = await listen(gateway);
  t.after(async () => { await close(gateway); await service.close(); await close(authority); pool.query = originalQuery; await pool.end(); assert.equal(path.dirname(root), parent); await fs.rm(root, { recursive: true, force: true }); });
  const token = signAccessToken(USER, 'contract@example.test', true).token;
  const gatewayCall = (method = 'POST', cookie, bearer = token) => fetch(gatewayOrigin + '/api/preparer/session', { method, headers: { Authorization: 'Bearer ' + bearer, ...(cookie ? { Cookie: cookie } : {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) });
  const direct = (route, options = {}) => preparerHttpFetch(internalOrigin + route, { ...options, headers: { Host: new URL(publicOrigin).host, Origin: publicOrigin, ...options.headers } });
  const challenge = await (await direct('/api/session')).json();
  const post = (input, headers = {}) => direct('/api/session/handoff', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Preparer-CSRF': challenge.csrfToken, ...headers }, body: JSON.stringify(input) });
  for (const body of [{}, { token, extra: true }, [], null]) { const r = await post(body); assert.equal(r.status, 400); }
  for (const value of ['', null, 4, 'white space']) assert.equal((await post({ token: value })).status, 401);
  assert.equal(control.accountRequests, 0, 'Malformed requests must not reach WFC');
  assert.equal((await post({ token }, { 'X-Preparer-CSRF': 'wrong' })).status, 403);
  assert.equal((await post({ token }, { Origin: 'http://foreign.invalid' })).status, 403);
  assert.equal((await post({ token }, { Host: 'foreign.invalid' })).status, 403);
  assert.equal((await post({ token: 'invalid-token' })).status, 401);
  control.revoked = true; assert.equal((await post({ token })).status, 401); control.revoked = false;
  control.role = 'basic'; assert.equal((await post({ token })).status, 403);
  control.role = 'engineer'; assert.equal((await gatewayCall()).status, 403, 'WFC entry remains administrator-only');
  const engineerResponse = await post({ token }); assert.equal(engineerResponse.status, 200);
  assert.equal((await engineerResponse.json()).user.isAdmin, false, 'Direct engineer access remains available');
  control.role = 'admin';
  const response = await gatewayCall(); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { url: publicOrigin });
  const cookieHeader = response.headers.get('set-cookie');
  assert.match(cookieHeader, /^preparer_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28[0-9]{3}$/);
  const cookie = cookieHeader.split(';')[0];
  const session = await (await direct('/api/session', { headers: { Cookie: cookie } })).json();
  assert.equal(session.authenticated, true); assert.equal(session.user.id, USER); assert.equal(session.user.isAdmin, true);
  assert.equal(JSON.stringify(session).includes(token), false);
  control.revoked = true;
  assert.equal((await (await direct('/api/session', { headers: { Cookie: cookie } })).json()).authenticated, false);
  control.revoked = false;
  const next = await gatewayCall(), nextCookie = next.headers.get('set-cookie').split(';')[0]; assert.equal(next.status, 200);
  const logout = await gatewayCall('DELETE', nextCookie); assert.equal(logout.status, 200); assert.deepEqual(await logout.json(), { revoked: true });
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await (await direct('/api/session', { headers: { Cookie: nextCookie } })).json()).authenticated, false);
});
