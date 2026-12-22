const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const config = require('../config');
const { WebServer } = require('../webServer');

const TEST_PASSWORD = 'test-only-password';

function withPassword(pw, fn) {
  const prev = config.DASHBOARD_PASSWORD;
  config.DASHBOARD_PASSWORD = pw;
  try { return fn(); } finally { config.DASHBOARD_PASSWORD = prev; }
}

function waitListening(ws) {
  return new Promise(r => ws.server.listening ? r() : ws.server.once('listening', r));
}

function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      headers: Object.assign({ Connection: 'close' }, body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}, headers)
    }, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

function post(url, data, password = TEST_PASSWORD) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(data);
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        'x-dashboard-password': password,
        Connection: 'close'
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

test('WebServer - GET /health and /logs', async () => {
  const ws = withPassword(TEST_PASSWORD, () => new WebServer(55541, '127.0.0.1', () => ({ botStatus: 'afk_active' }), null));
  ws.start();

  await new Promise(r => setTimeout(r, 100));

  try {
    // 1. /health
    const health = await get('http://127.0.0.1:55541/health');
    assert.strictEqual(health.status, 200);
    const healthJson = JSON.parse(health.body);
    assert.strictEqual(healthJson.status, 'healthy');
    assert.strictEqual(healthJson.data, undefined);

    // 2. /logs
    const logs = await get('http://127.0.0.1:55541/logs');
    assert.strictEqual(logs.status, 200);
    assert.ok(logs.body.includes('Minecraft 24/7 AFK Bot'));
    assert.ok(logs.body.includes('dash-shards-total'));
    assert.ok(logs.body.includes('dash-subserver-badge'));
    assert.ok(logs.body.includes('btn-hero-recover'));
    assert.ok(logs.body.includes('recoverAfkAction'));
  } finally {
    ws.stop();
  }
});

test('WebServer - POST actions and new AFK recovery & shards routing', async () => {
  const actionHandler = (path, payload) => {
    if (path === '/api/bot/chat') {
      return { success: true, text: payload.text };
    }
    if (path === '/api/bot/recover_afk') {
      return { success: true, message: 'Recover triggered' };
    }
    if (path === '/api/shards/check') {
      return { success: true, message: 'Shards check triggered' };
    }
    return { success: false };
  };

  const ws = withPassword(TEST_PASSWORD, () => new WebServer(55542, '127.0.0.1', null, actionHandler));
  ws.start();

  await new Promise(r => setTimeout(r, 100));

  try {
    const res1 = await post('http://127.0.0.1:55542/api/bot/chat', { text: '/server economy' });
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res1.body.success, true);
    assert.strictEqual(res1.body.text, '/server economy');

    const res2 = await post('http://127.0.0.1:55542/api/bot/recover_afk', { bot: 'all' });
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res2.body.success, true);
    assert.strictEqual(res2.body.message, 'Recover triggered');

    const res3 = await post('http://127.0.0.1:55542/api/shards/check', {});
    assert.strictEqual(res3.status, 200);
    assert.strictEqual(res3.body.success, true);
    assert.strictEqual(res3.body.message, 'Shards check triggered');
  } finally {
    ws.stop();
  }
});

test('WebServer auth - password set: /health public, data/POST protected', async () => {
  const calls = [];
  const handler = (p, payload) => { calls.push({ p, payload }); return { success: true, path: p }; };
  const ws = withPassword(TEST_PASSWORD, () => new WebServer(55543, '127.0.0.1', () => ({ botStatus: 'ok' }), handler));
  ws.start();
  await waitListening(ws);
  const base = 'http://127.0.0.1:55543';
  try {
    const health = await request(base + '/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.status, 'healthy');

    const page = await request(base + '/');
    assert.strictEqual(page.status, 200);
    assert.ok(page.raw.includes('x-dashboard-password'));

    assert.strictEqual((await request(base + '/api/logs')).status, 401);
    assert.strictEqual((await request(base + '/api/captcha.png')).status, 401);
    assert.strictEqual(health.body.data, undefined, '/health maxfiy holatni oshkor qilmasin');
    assert.strictEqual((await request(base + '/api/logs', { headers: { 'x-dashboard-password': 'wrong' } })).status, 401);
    const logsOk = await request(base + '/api/logs', { headers: { 'x-dashboard-password': TEST_PASSWORD } });
    assert.strictEqual(logsOk.status, 200);
    assert.ok(Array.isArray(logsOk.body.logs));

    const noPw = await request(base + '/api/bot/chat', { method: 'POST', body: '{"text":"hi"}' });
    assert.strictEqual(noPw.status, 401);
    assert.strictEqual(noPw.body.success, false);
    const wrongPw = await request(base + '/api/bot/stop', { method: 'POST', body: '{}', headers: { 'x-dashboard-password': TEST_PASSWORD + 'x' } });
    assert.strictEqual(wrongPw.status, 401);
    assert.strictEqual(calls.length, 0, 'action callback must not run without valid password');

    const ok = await request(base + '/api/bot/chat', { method: 'POST', body: '{"text":"hi"}', headers: { 'x-dashboard-password': TEST_PASSWORD } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.path, '/api/bot/chat');
    assert.deepStrictEqual(calls, [{ p: '/api/bot/chat', payload: { text: 'hi' } }]);

    const big = '{"text":"' + 'a'.repeat(70 * 1024) + '"}';
    const tooBig = await request(base + '/api/bot/chat', { method: 'POST', body: big, headers: { 'x-dashboard-password': TEST_PASSWORD } });
    assert.strictEqual(tooBig.status, 413);
    assert.strictEqual(calls.length, 1);
  } finally {
    ws.stop();
  }
});

test('WebServer auth - no password configured: GET readable, POST refused with 403', async () => {
  let called = false;
  const ws = withPassword('', () => new WebServer(55544, '127.0.0.1', () => ({}), () => { called = true; return { success: true }; }));
  ws.start();
  await waitListening(ws);
  const base = 'http://127.0.0.1:55544';
  try {
    assert.strictEqual((await request(base + '/health')).status, 200);
    assert.strictEqual((await request(base + '/api/logs')).status, 200);
    const r = await request(base + '/api/bot/start', { method: 'POST', body: '{}' });
    assert.strictEqual(r.status, 403);
    assert.ok(/DASHBOARD_PASSWORD/.test(r.body.error));
    const r2 = await request(base + '/api/bot/chat', { method: 'POST', body: '{"text":"x"}', headers: { 'x-dashboard-password': '' } });
    assert.strictEqual(r2.status, 403);
    assert.strictEqual(called, false);
  } finally {
    ws.stop();
  }
});
