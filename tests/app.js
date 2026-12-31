// Drives index.html against a simulated Monty. Run: node tests/app.js
// Reply format and pacing follow the 2026-12-31 device log; faults are invented.
const { chromium } = require('playwright');
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const TYPES = { html: 'text/html', js: 'text/javascript', svg: 'image/svg+xml', webmanifest: 'application/manifest+json' };

/* cfg: lo, hi, runStart (index at power-on), and faults. window.monty is live. */
function fakeMonty(cfg) {
  const m = window.monty = { lossy: 0, dead: [], dropAt: 0, resets: [], ...cfg, ...JSON.parse(sessionStorage.monty || '{}'), sent: [], connects: 0, open: 0, overlap: false };
  const dev = Object.assign(new EventTarget(), { name: 'MONTY00' });
  let notify, busy = false, chunk = 0;
  const reading = i => {
    const start = m.runs.filter(r => r <= i).at(-1), n = i - start;
    const charging = n < 40 && m.charge;
    return `{"time_s":${n * 900 + 11},"index":${i},"batt_level":${charging ? 100 : 80},"bme680_temp":2100,"bme680_rh":${i % 300 > 250 ? 10000 : 5000 + i % 300 * 10},"bme680_bp":${m.zero === i ? 0 : 996},"bme680_gas_adc":1,"bme680_gas_iaq":25,"ntc_temp":${Math.round(4500 + 900 * Math.sin(i / 60) + (charging ? 1000 : 0))},"si7021_temp":0,"si7021_rh":0,"shtc3_temp":2081,"si7021_rh":0,"sgpc3_gas_adc":2,"sgpc3_gas_etvoc":0}`;
  };
  const drop = () => { m.open = 0; dev.dispatchEvent(new Event('gattserverdisconnected')); };
  const write = async bytes => {
    if (!m.open) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
    const c = new TextDecoder().decode(bytes);
    m.sent.push(c);
    if (busy) m.overlap = true;
    if (m.dropAt && m.sent.length === m.dropAt) { setTimeout(drop, 1); return; }
    const q = c.match(/^;QM (\d+),(\d+)\r\n$/);
    if (q && m.dead.includes(+q[1])) return;
    const text = c === ';QA\r\n' ? `;RA ${m.lo},${m.hi}\r\n` : `;RR ${reading(+q[1])}\r\n`;
    busy = true;
    const id = m.connects;
    setTimeout(() => {
      const b = new TextEncoder().encode(text);
      for (let k = 0; k < b.length; k += 60) {
        if (m.lossy && ++chunk % m.lossy === 0) continue;
        if (id !== m.connects || !m.open) break;
        notify.value = new DataView(b.slice(k, k + 60).buffer);
        notify.dispatchEvent(new Event('characteristicvaluechanged'));
      }
      busy = false;
    }, 0);
  };
  dev.gatt = {
    disconnect() { if (m.open) drop(); },
    async connect() {
      if (m.refuse) throw new DOMException('Connection attempt failed.', 'NetworkError');
      m.connects++; m.open = 1; busy = false;
      notify = Object.assign(new EventTarget(), { startNotifications: async () => {} });
      return { getPrimaryService: async () => ({ getCharacteristic: async u => u.startsWith('6e400002') ? { writeValueWithResponse: write } : notify }) };
    },
  };
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: async () => dev } });
}

(async () => {
  let online = true;
  const server = http.createServer((q, s) => {
    const f = path.join(ROOT, q.url === '/' ? 'index.html' : q.url);
    if (!online) { q.socket.destroy(); return; }
    if (!fs.existsSync(f)) { s.writeHead(404).end(); return; }
    s.writeHead(200, { 'Content-Type': TYPES[f.split('.').pop()] ?? 'text/plain' }).end(fs.readFileSync(f));
  }).listen(0);
  const base = `http://localhost:${server.address().port}/`;
  const browser = await chromium.launch();
  const errors = [];
  const start = async (cfg, opts = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US', timezoneId: 'America/New_York', ...opts });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(fakeMonty, cfg);
    await page.goto(base);
    return page;
  };
  const sync = async page => {
    await page.click('#sync');
    await page.waitForFunction(() => document.querySelector('#sync').textContent.startsWith('Sync'), null, { timeout: 90000 });
    return page.textContent('#status');
  };
  const stored = page => page.evaluate(async () => { const s = await Store.open(); const l = (await s.logs()); return { logs: l, rows: (await s.records(l.at(-1).log)).map(r => r.index) }; });
  const set = (page, o) => page.evaluate(v => Object.assign(window.monty, v), o);
  const shot = (page, name) => process.env.SHOT && page.screenshot({ path: `${process.env.SHOT}/${name}.png`, fullPage: true });

  try {
    await Promise.all([
      async () => {
    let page, s, sent;
    /* First sync takes only the current run; later syncs only what is new. */
    page = await start({ lo: 1000, hi: 3000, runs: [0, 2000], charge: true });
    assert(await page.isVisible('#empty'));
    assert.match(await sync(page), /1001 new readings saved/);
    s = await stored(page);
    assert.deepStrictEqual([Math.min(...s.rows), Math.max(...s.rows)], [2000, 3000]);
    sent = await page.evaluate(() => window.monty.sent);
    assert.deepStrictEqual(sent.slice(0, 3), [';QA\r\n', ';QM 3000,3000\r\n', ';QM 2999,2999\r\n']);
    assert(!await page.evaluate(() => window.monty.overlap), 'requests overlapped');
    assert.strictEqual(await page.evaluate(() => window.monty.open), 0, 'left connected');
    await page.click('#ranges button:nth-child(4)');
    assert(await page.isVisible('#warmNote'));
    await shot(page, 'app-all');
    await page.click('#ranges button:nth-child(2)');
    await page.locator('#tempChart').click({ position: { x: 200, y: 80 } });
    assert.match(await page.textContent('#readout'), /°F, \d+% at about/);
    await page.click('#daily summary');
    await shot(page, 'app-week');
    await set(page, { hi: 3010, sent: [] });
    assert.match(await sync(page), /10 new readings/);
    assert.strictEqual(await page.evaluate(() => window.monty.sent.length), 12);
    assert.match(await sync(page), /Nothing new/);
    const [file] = await Promise.all([page.waitForEvent('download'), page.click('#csv')]);
    assert.strictEqual(fs.readFileSync(await file.path(), 'utf8').trim().split('\r\n').length, 1012);
    assert(await page.evaluate(() => document.documentElement.scrollWidth) <= 390);
    /* Opens with no network, data intact. */
    await page.evaluate(() => navigator.serviceWorker.ready);
    online = false;
    await page.reload();
    await page.waitForFunction(() => /°F/.test(document.querySelector('#temp').textContent), null, { timeout: 5000 });
    online = true;
    console.log('ok first sync, increments, offline');
    /* Memory wiped: the old log is kept, a new one started. */
    await set(page, { lo: 0, hi: 5, runs: [0], sent: [] });
    assert.match(await sync(page), /6 new readings/);
    s = await stored(page);
    assert.strictEqual(s.logs.length, 2);
    assert.strictEqual(s.rows.length, 6);
    await page.context().close();
    console.log('ok memory wiped');
      },
      async () => {
    let page, s, sent;
    /* Losing the link mid-sync reconnects and loses nothing. */
    page = await start({ lo: 0, hi: 200, runs: [0], dropAt: 50 });
    assert.match(await sync(page), /201 new readings/);
    assert.strictEqual(await page.evaluate(() => window.monty.connects), 2);
    assert.strictEqual((await stored(page)).rows.length, 201);
    await page.context().close();
    console.log('ok reconnect');
      },
      async () => {
    let page, s, sent;
    /* Lost notifications: no damaged record is stored, all are recovered. */
    page = await start({ lo: 0, hi: 60, runs: [0], lossy: 23 });
    assert.match(await sync(page), /61 new readings/);
    await page.context().close();
    console.log('ok lost notifications');
      },
      async () => {
    let page, s, sent;
    /* An unreadable record is skipped, and given up after three syncs. */
    page = await start({ lo: 0, hi: 20, runs: [0], dead: [10], zero: 5 });
    for (let n = 0; n < 3; n++) await sync(page);
    await set(page, { sent: [] });
    await sync(page);
    assert(!(await page.evaluate(() => window.monty.sent)).some(c => c.includes('10,10')), 'still asking for a dead record');
    assert.strictEqual((await stored(page)).rows.length, 20);
    await page.context().close();
    console.log('ok unreadable record');
      },
      async () => {
    let page, s, sent;
    /* Stop keeps what arrived; out of range says so. */
    page = await start({ lo: 0, hi: 3000, runs: [0] });
    await page.click('#sync');
    await page.waitForFunction(() => window.monty.sent.length > 100);
    await page.click('#sync');
    await page.waitForFunction(() => /Stopped/.test(document.querySelector('#status').textContent));
    const kept = (await stored(page)).rows.length;
    assert(kept > 50 && kept < 3000);
    assert.match(await sync(page), /Up to date/);
    assert.strictEqual((await stored(page)).rows.length, 3001);
    await set(page, { refuse: true });
    assert.match(await sync(page), /Move closer/);
    await page.context().close();
    console.log('ok stop and out of range');
      },
      async () => {
    let page, s, sent;
    /* A run that began and ended between syncs has no dates. */
    page = await start({ lo: 0, hi: 100, runs: [0] }, { colorScheme: 'dark' });
    await sync(page);
    await set(page, { hi: 900, runs: [0, 150, 700], charge: false });
    await sync(page);
    assert.match(await page.textContent('#run'), /Undated run, 5\.7 days/);
    await shot(page, 'app-dark');
    await page.selectOption('#run', '1');
    assert.match(await page.textContent('#tempChart'), /Day \d/);
    const err = await page.evaluate(() => { const at = 1e12; const rows = [0, 1, 2].map(i => ({ index: i, raw: JSON.stringify({ time_s: i * 900, bme680_bp: 1, ntc_temp: 1, bme680_rh: 1, batt_level: 1 }) })); return buildRuns(rows, [{ index: 1, time_s: 900, at }, { index: 2, time_s: 1800, at: at + 60e3 }])[0]; });
    assert.strictEqual(err.error, 30000); // two sightings a minute apart straddling a record pin it to +/- 30 s
    await page.context().close();
    console.log('ok restarts and dates');
      },
    ].map(f => f()));
    assert.deepStrictEqual(errors, []);
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
