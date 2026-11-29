const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('../frontend/node_modules/playwright');
const { AcademicBrowser, allowed } = require('../scripts/academic-browser.cjs');

test('real Chromium session scopes cookies, shares the identity session across services and clears on logout', async () => {
  const login = new AcademicBrowser(async () => {
    const browser = await chromium.launch({ headless: true });
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async options => {
      const context = await newContext(options);
      // Fulfill school navigation locally: no credentials or campus traffic.
      await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic university login</h1>' }));
      return context;
    };
    return browser;
  });
  try {
    assert.equal((await login.command({ action: 'cookies', system: 'undergraduate' })).status, 401);
    assert.deepEqual(await login.command({ action: 'login', system: 'undergraduate' }), { ok: true });
    await login.context.addCookies([
      { name: 'session', value: 'synthetic-secret', domain: 'fdjwgl.fudan.edu.cn', path: '/', httpOnly: true },
      { name: 'identity', value: 'synthetic-id', domain: 'id.fudan.edu.cn', path: '/' },
      { name: 'unrelated', value: 'must-not-transfer', domain: 'other.example', path: '/' },
    ]);
    const result = await login.command({ action: 'cookies', system: 'undergraduate' });
    assert.deepEqual(result.cookies.map(cookie => cookie.name), ['session']);
    assert.equal(result.cookies[0].value, 'synthetic-secret');
    await assert.rejects(login.page.goto('https://foreign.example/'));
    assert.equal((await login.command({ action: 'cookies', system: 'postgraduate' })).status, 401);
    const previous = login.browser;
    assert.deepEqual(await login.command({ action: 'login', system: 'postgraduate' }), { ok: true });
    assert.equal(previous, login.browser);
    assert.deepEqual((await login.context.cookies('https://id.fudan.edu.cn')).map(cookie => cookie.name), ['identity']);
    assert.deepEqual((await login.command({ action: 'cookies', system: 'postgraduate' })).cookies, []);
    await login.page.close();
    assert.deepEqual(await login.command({ action: 'login', system: 'postgraduate' }), { ok: true });
    const current = login.browser;
    assert.deepEqual(await login.command({ action: 'logout' }), { ok: true });
    assert.equal(current.isConnected(), false);
    assert.equal((await login.command({ action: 'cookies', system: 'postgraduate' })).status, 401);
  } finally { await login.close(); }
});

test('launch failures are actionable and never return raw browser diagnostics', async () => {
  const browser = new AcademicBrowser(async () => { throw new Error('synthetic-secret'); });
  const result = await browser.command({ action: 'login', system: 'undergraduate' });
  assert.equal(result.status, 503);
  assert.match(result.error, /scripts\/setup.py/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
  assert.equal(allowed('https://fdjwgl.fudan.edu.cn/'), true);
  assert.equal(allowed('https://fudan.edu.cn.evil.example/'), false);
});
