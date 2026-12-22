// Run by the integration owner in one browser session against the ONE local dev server.
// Only the SDK request is replaced in this fresh QA page; production auth/data are never changed.
import assert from 'node:assert/strict'
import { dashboardFixture, FIXED_NOW } from './dashboard-fixtures.js'

const SDK_STUB = `
export function createClient(_url, _key, options) {
  const state = window.__obsrvQA;
  state.transportFetch = options?.global?.fetch;
  const callbacks = [];
  const session = () => state.signedIn ? {user:{id:'operator-test',email:'operator@example.test'}} : null;
  const emit = (event) => callbacks.forEach(cb => cb(event,session()));
  const query = (table) => {
    let single = false, signal;
    const builder = {
      select(){return this}, order(){return this}, limit(){return this}, eq(){return this}, is(){return this},
      maybeSingle(){single=true;return this}, single(){single=true;return this}, abortSignal(value){signal=value;return this},
      then(resolve,reject){
        state.calls[table]=(state.calls[table]||0)+1;
        const data = structuredClone(state.data[table] ?? []);
        const error = state.errors[table] ?? null;
        return new Promise((done,fail)=>{
          const timer=setTimeout(()=>done({data:error?null:(single?data[0]??null:data),error}),state.delays[table]??0);
          if(signal){
            const abort=()=>{clearTimeout(timer);fail(new DOMException('Request aborted','AbortError'))};
            if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
          }
        }).then(resolve,reject);
      }
    };return builder;
  };
  return {from:query,auth:{
    onAuthStateChange(cb){callbacks.push(cb);setTimeout(()=>cb('INITIAL_SESSION',session()),0);return {data:{subscription:{unsubscribe(){}}}}},
    async getSession(){return {data:{session:session()},error:null}},
    async getUser(){return {data:{user:session()?.user??null},error:null}},
    async signInWithPassword(){state.loginCalls++;await new Promise(r=>setTimeout(r,state.loginDelay));
      if(state.loginError)return {data:{session:null},error:{message:state.loginError}};
      state.signedIn=true;emit('SIGNED_IN');return {data:{session:session()},error:null}},
    async signOut(){
      await new Promise(r=>setTimeout(r,state.logoutDelay??0));
      if(state.logoutError)return {error:{message:state.logoutError}};
      state.signedIn=false;emit('SIGNED_OUT');return {error:null}
    }
  }};
}`

export async function runDashboardBrowserChecks(page, baseURL) {
  const results = []
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.setRequestInterception(true)
  const iconRequests = new Map()
  page.on('request', request => {
    if (request.url().startsWith('https://favicon-test.invalid/')) {
      iconRequests.set(request.url(), (iconRequests.get(request.url()) ?? 0) + 1)
      request.respond(request.url().endsWith('/missing.ico')
        ? { status: 404, body: 'Missing icon' }
        : { status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="blue"/></svg>' })
      return
    }
    if (request.url().startsWith('https://esm.sh/@supabase/supabase-js')) {
      request.respond({ status: 200, contentType: 'application/javascript', body: SDK_STUB, headers: { 'access-control-allow-origin': '*' } })
    } else request.continue()
  })
  let scriptId
  const reset = async ({ signedIn = true, data = dashboardFixture(), errors = {}, delays = {}, hash = '' } = {}) => {
    if (scriptId) await page.removeScriptToEvaluateOnNewDocument(scriptId)
    const script = await page.evaluateOnNewDocument((state, now) => {
      window.__obsrvQA = state
      Date.now = () => window.__obsrvQA.now
    }, { signedIn, data, errors, delays, calls: {}, now: FIXED_NOW, loginCalls: 0, loginDelay: 0, loginError: null }, FIXED_NOW)
    scriptId = script.identifier
    // A hash-only navigation does not create a document or apply the new fixture.
    await page.goto('about:blank')
    await page.goto(baseURL + hash, { waitUntil: 'networkidle0' })
    await page.waitForFunction(() => !document.getElementById(window.__obsrvQA.signedIn ? 'board' : 'login').hidden)
  }
  const ready = () => page.waitForFunction(() => document.querySelectorAll('[data-site-id]').length === 6)
  const refresh = async () => {
    await page.waitForFunction(() => document.getElementById('refresh-now').getAttribute('aria-busy') !== 'true')
    await page.click('#refresh-now')
    await page.waitForFunction(() => document.getElementById('refresh-now').getAttribute('aria-busy') !== 'true')
  }
  const check = async (name, run) => {
    try { await run(); results.push({ name, status: 'passed' }) }
    catch (error) { error.message = `${name}: ${error.message}`; throw error }
  }

  await check('six monitor desktop grid and safe mobile/zoom reflow', async () => {
    await reset(); await ready()
    for (const viewport of [{ width: 1365, height: 768 }, { width: 1024, height: 768 }, { width: 768, height: 1024 }, { width: 390, height: 844 }, { width: 320, height: 640 }, { width: 844, height: 390 }, { width: 683, height: 384 }]) {
      await page.setViewport({ ...viewport, deviceScaleFactor: 1 })
      const geometry = await page.evaluate(() => ({
        width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
        sites: [...document.querySelectorAll('[data-site-id]')].map(n => ({ top: n.getBoundingClientRect().top, bottom: n.getBoundingClientRect().bottom, left: n.getBoundingClientRect().left })),
      }))
      assert.ok(geometry.scrollWidth <= geometry.width + 1, `${viewport.width}px horizontal overflow`)
      if (viewport.width >= 1024) {
        assert.ok(geometry.sites.every(s => s.top >= 0 && s.bottom <= 768), `not all six fit at ${viewport.width}x768`)
        assert.ok(new Set(geometry.sites.map(s => s.left)).size === 2, 'expected two desktop columns')
      }
    }
  })

  await check('favicon failures keep initials and recover when the configured icon changes', async () => {
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 })
    const data = dashboardFixture()
    data.site_overview[0].favicon_url = 'https://favicon-test.invalid/missing.ico'
    await reset({ data }); await ready()
    const icon = '[data-site-id="1"] [data-site-favicon]'
    await page.waitForFunction(() => document.querySelector('[data-site-id="1"] [data-site-favicon]')?.hidden)
    assert.equal(await page.$eval('[data-site-id="1"] .site-icon > span', n => n.textContent), 'Y')
    await refresh()
    assert.ok(await page.$eval(icon, n => n.hidden))
    assert.equal(iconRequests.get('https://favicon-test.invalid/missing.ico'), 1, 'Refresh must not retry a failed icon')
    await page.evaluate(() => { window.__obsrvQA.data.site_overview[0].favicon_url = 'https://favicon-test.invalid/working.svg' })
    await refresh()
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-site-id="1"] [data-site-favicon]')
      return image && !image.hidden && image.complete && image.naturalWidth > 0
    })
    assert.deepEqual(await page.$eval(icon, n => [n.getBoundingClientRect().width, n.getBoundingClientRect().height]), [24, 24])
  })

  await check('site details remain open and focused across refresh', async () => {
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 })
    const summary = '[data-site-id="1"] details > summary'
    await page.click(summary)
    await page.focus(summary)
    await page.evaluate(() => { window.__obsrvQA.data.site_overview[0].last_latency_ms = 345 })
    // Clicking Refresh would legitimately move focus. Invoke its keyboard action programmatically
    // while retaining the detail summary as the focus under test.
    await page.evaluate(() => document.getElementById('refresh-now').click())
    await page.waitForFunction(() => document.getElementById('refresh-now').getAttribute('aria-busy') !== 'true')
    assert.ok(await page.$eval('[data-site-id="1"] details', n => n.open))
    assert.ok(await page.evaluate(() => document.activeElement?.closest('[data-site-id]')?.dataset.siteId === '1'))
  })

  await check('unknown and provisional failures are honest, attention filters work', async () => {
    await reset(); await ready()
    await page.evaluate(() => {
      const [unknown, failing] = window.__obsrvQA.data.site_overview
      Object.assign(unknown, { status: 'unknown', last_checked_at: null, consecutive_failures: 0 })
      Object.assign(failing, { consecutive_failures: 1, last_error: 'HTTP 503' })
    })
    await refresh()
    assert.ok(!await page.$eval('#headline', n => /^All .* up$/i.test(n.textContent)))
    assert.match(await page.$eval('[data-site-id="2"]', n => n.textContent), /1\s*\/\s*3/)
    assert.match(await page.$eval('[data-site-id="2"]', n => n.textContent), /HTTP 503/)
    await page.click('#filter-attention')
    assert.equal(await page.$$eval('[data-site-id]', ns => ns.filter(n => !n.hidden).length), 2)
    await page.click('#filter-all')
    assert.equal(await page.$$eval('[data-site-id]', ns => ns.filter(n => !n.hidden).length), 6)
  })

  await check('overdue site and account evidence is not healthy', async () => {
    await reset(); await ready()
    await page.evaluate(() => {
      window.__obsrvQA.now += 900_000
    })
    await refresh()
    assert.ok(!await page.$eval('#headline', n => /^All .* up$/i.test(n.textContent)))
    assert.match(await page.$eval('[data-site-id="1"]', n => n.textContent), /stale|overdue/i)
    assert.match(await page.$eval('#health-warning', n => n.textContent), /overdue|stale/i)
  })

  await check('failed deployment query does not hide available site results', async () => {
    await reset({ errors: { deployments: { message: 'Test service unavailable', status: 503 } } }); await ready()
    assert.match(await page.$eval('#deploys-error', n => n.textContent), /retry|refresh|unavailable|load/i)
    assert.equal(await page.$$eval('[data-site-id]', ns => ns.length), 6)
    await page.evaluate(() => { delete window.__obsrvQA.errors.deployments })
    await refresh()
    assert.ok(await page.$eval('#deploys-error', n => n.hidden))
  })

  await check('initial account deep link survives a failed fetch and retry', async () => {
    await reset({ errors: { account_overview: { message: 'Test connection unavailable', status: 503 } }, hash: '#account-1' })
    await ready()
    assert.equal(await page.$$eval('#account-1', ns => ns.length), 0)
    await page.evaluate(() => {
      document.getElementById('accounts-panel').open = false
      delete window.__obsrvQA.errors.account_overview
    })
    await refresh()
    assert.ok(await page.$eval('#accounts-panel', n => n.open))
  })

  await check('failed site fetch shows failure not empty or all-up, retry recovers', async () => {
    await reset({ errors: { site_overview: { message: 'Network unavailable', status: 503 } } })
    assert.ok(!await page.$eval('#load-error', n => n.hidden))
    assert.ok(!await page.$eval('#headline', n => /^All .* up$/i.test(n.textContent)))
    await page.evaluate(() => { delete window.__obsrvQA.errors.site_overview })
    await refresh(); await ready()
  })

  await check('no operator access is different from no configured monitors', async () => {
    const data = dashboardFixture(); data.monitor_operators = []; data.site_overview = []
    await reset({ data })
    const body = await page.$eval('body', n => n.textContent)
    assert.match(body, /operator|permission|access/i)
    assert.ok(!await page.$eval('#headline', n => /no sites yet|no monitors configured/i.test(n.textContent)))
  })

  await check('all paused and genuine empty states are distinct', async () => {
    const paused = dashboardFixture(); paused.site_overview.forEach(s => { s.enabled = false })
    await reset({ data: paused }); await ready()
    assert.match(await page.$eval('#headline', n => n.textContent), /paused/i)
    const empty = dashboardFixture(); empty.site_overview = []
    await reset({ data: empty })
    assert.match(await page.$eval('#headline', n => n.textContent), /no .*monitor|no .*site/i)
    assert.ok(!await page.$eval('#headline', n => /all.*up/i.test(n.textContent)))
  })

  await check('long, RTL and CJK names remain usable at narrow widths', async () => {
    const data = dashboardFixture()
    data.site_overview[0].name = 'Long client organisation name '.repeat(7)
    data.site_overview[1].name = '監視サイト・保険プラットフォーム・運用状況'
    data.site_overview[2].name = 'مراقبة الموقع — آزمایش نیم‌فاصله'
    await reset({ data }); await ready()
    await page.setViewport({ width: 320, height: 640, deviceScaleFactor: 1 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    assert.match(await page.$eval('[data-site-id="2"]', n => n.textContent), /監視サイト/)
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await page.evaluate(() => { document.documentElement.style.fontSize = '' })
  })

  await check('20 monitors remain usable with touch disclosure and page scrolling', async () => {
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
    const data = dashboardFixture()
    const seed = data.site_overview[0]
    data.site_overview = Array.from({ length: 20 }, (_, i) => ({
      ...seed, id: i + 1, name: `Project ${String(i + 1).padStart(2, '0')}`,
      url: `https://project-${i}.example.test/`,
    }))
    await reset({ data })
    await page.waitForFunction(() => document.querySelectorAll('[data-site-id]').length === 20)
    await page.evaluate(() => scrollTo(0, 0))
    const summary = await page.$('[data-site-id="1"] .site-details > summary')
    const box = await summary.boundingBox()
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
    assert.ok(await page.$eval('[data-site-id="1"] .site-details', n => n.open))
    await page.touchscreen.touchStart(200, 700)
    await page.touchscreen.touchMove(200, 300)
    await page.touchscreen.touchEnd()
    await page.waitForFunction(() => scrollY > 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  })
  await check('transport timeout aborts the actual network request', async () => {
    const transport = await page.evaluate(async () => {
      const originalFetch = window.fetch
      const originalTimeout = AbortSignal.timeout
      let timeoutMs, aborted = false, errorName
      AbortSignal.timeout = (ms) => {
        timeoutMs = ms
        const controller = new AbortController()
        queueMicrotask(() => controller.abort(new DOMException('Test network timeout', 'TimeoutError')))
        return controller.signal
      }
      window.fetch = (_input, init) => new Promise((_resolve, reject) => {
        const fail = () => { aborted = true; reject(init.signal.reason) }
        if (init.signal.aborted) fail()
        else init.signal.addEventListener('abort', fail, { once: true })
      })
      try { await window.__obsrvQA.transportFetch('https://network.example.test/') }
      catch (error) { errorName = error.name }
      finally { window.fetch = originalFetch; AbortSignal.timeout = originalTimeout }
      return { timeoutMs, aborted, errorName }
    })
    assert.equal(transport.timeoutMs, 20_000)
    assert.equal(transport.aborted, true)
    assert.equal(transport.errorName, 'TimeoutError')
  })
  await check('sign-in prevents duplicate submission and preserves fields after failure', async () => {
    await reset({ signedIn: false })
    await page.evaluate(() => { window.__obsrvQA.loginDelay = 250; window.__obsrvQA.loginError = 'Invalid login credentials' })
    await page.type('input[name="email"]', 'operator@example.test')
    await page.type('input[name="password"]', 'private-test-only-password')
    await page.evaluate(() => {
      const form = document.getElementById('login-form')
      for (let i = 0; i < 10; i++) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await page.waitForFunction(() => !document.getElementById('login-error').hidden)
    assert.equal(await page.evaluate(() => window.__obsrvQA.loginCalls), 1)
    assert.equal(await page.$eval('input[name="email"]', n => n.value), 'operator@example.test')
    await page.evaluate(() => { window.__obsrvQA.loginError = null })
    await page.click('#login-form button[type="submit"]'); await ready()
  })

  await check('logout pending hides data and failed logout is not reported complete', async () => {
    await page.evaluate(() => { window.__obsrvQA.logoutDelay = 250; window.__obsrvQA.logoutError = 'Test network unavailable' })
    await page.click('#sign-out')
    await page.waitForFunction(() => !document.getElementById('auth-pending').hidden)
    assert.equal(await page.$$eval('[data-site-id]', ns => ns.length), 0)
    assert.ok(await page.$eval('#login', n => n.hidden))
    await page.waitForFunction(() => !document.getElementById('board').hidden)
    assert.match(await page.$eval('#auth-error', n => n.textContent), /still active|still signed in/i)
    assert.ok(await page.$eval('#login', n => n.hidden))
    await page.evaluate(() => { window.__obsrvQA.logoutDelay = 0; window.__obsrvQA.logoutError = null })
  })

  await check('sign-out clears authenticated monitor content', async () => {
    await page.click('#sign-out')
    await page.waitForFunction(() => !document.getElementById('login').hidden)
    assert.equal(await page.$$eval('[data-site-id]', ns => ns.length), 0)
    assert.ok(await page.$eval('#board', n => n.hidden))
  })

  assert.deepEqual(pageErrors, [], 'uncaught browser errors')
  return { results, total: results.length, pageErrors }
}
