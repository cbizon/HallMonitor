// Drives test.html against a simulated Monty. Run: node tests/test-page.js
// The simulator encodes guesses about the device; it does not prove how a real one behaves.
const { chromium } = require('playwright');
const assert = require('assert');
const path = require('path');

function fakeMonty(cfg) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  window.sent = [];
  const notify = new EventTarget();
  notify.startNotifications = async () => {};
  const dev = new EventTarget();
  const lo = 12411, hi = 16060;
  const rec = i => ';RM' + JSON.stringify({ time_s: (i - lo) * 900 + 11, index: i, batt_level: 50, bme680_temp: 2100, bme680_rh: 5000, bme680_bp: 996, bme680_gas_adc: 1, bme680_gas_iaq: 25, ntc_temp: 2097, si7021_temp: 0, si7021_rh: 0, shtc3_temp: 2081, shtc3_rh: 5100, sgpc3_gas_adc: 2, sgpc3_gas_etvoc: 0 }) + '\r\n';
  let chain = Promise.resolve(), dropped = 0;
  const emit = text => {
    chain = chain.then(async () => {
      const b = enc.encode(text);
      for (let k = 0; k < b.length; k += 100) {
        await new Promise(r => setTimeout(r, 1));
        if (cfg.dropEvery && ++dropped % cfg.dropEvery === 0) continue;
        notify.value = new DataView(b.slice(k, k + 100).buffer);
        notify.dispatchEvent(new Event('characteristicvaluechanged'));
      }
    });
  };
  const handle = async bytes => {
    const c = dec.decode(bytes);
    window.sent.push(c);
    if (cfg.dieAfter && window.sent.length === cfg.dieAfter) { dev.dispatchEvent(new Event('gattserverdisconnected')); return; }
    const m = c.match(/^;QM (\d+),(\d+)\r\n$/);
    if (m) {
      const a = +m[1], b = cfg.batch ? +m[2] : +m[1];
      for (let i = a; i <= b; i++) emit(cfg.nack?.includes(i) ? ';NACK\r\n' : rec(i));
    } else if (c === ';QA\r\n') emit(`;RA ${lo},${hi}` + (cfg.bare ? '' : '\r\n'));
    else if (c.startsWith(';QR')) emit(';NACK\r\n');
    else emit(';R' + c[2] + ' 1\r\n');
  };
  const writer = { properties: { write: true, writeWithoutResponse: true }, writeValueWithResponse: handle, writeValueWithoutResponse: handle };
  dev.name = 'MONTY00';
  dev.gatt = { disconnect() {}, connect: async () => ({ getPrimaryService: async () => ({ getCharacteristic: async u => (u.startsWith('6e400002') ? writer : notify) }) }) };
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: async o => {
    if (o.filters?.[0].services) throw new DOMException('User cancelled', 'NotFoundError');
    return dev;
  } } });
}

async function scenario(browser, name, cfg, check) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(fakeMonty, cfg);
  await page.goto('file://' + path.join(__dirname, '..', 'test.html'));
  await page.click('#byService');
  await page.click('#byName');
  await page.click('#run:enabled');
  await page.waitForFunction(() => /Finished|Reconnect,/.test(document.querySelector('#status').textContent), null, { timeout: 120000 });
  const out = await page.evaluate(() => ({
    text: document.querySelector('#results').innerText, log: document.querySelector('#log').textContent, sent: window.sent,
    wide: document.documentElement.scrollWidth, status: document.querySelector('#status').textContent }));
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png`, fullPage: true });
  assert.deepStrictEqual(errors, []);
  assert(out.wide <= 390, 'page wider than the phone');
  assert(out.sent.every(c => /^;Q[AMPRSV]/.test(c)), 'sent something other than a read');
  try { await check(out, page); } catch (e) { console.log(out.text); throw e; }
  await context.close();
  console.log('ok', name);
}

(async () => {
  const browser = await chromium.launch();
  try {
    await scenario(browser, 'batches', { batch: true }, async (o, page) => {
      assert.match(o.text, /by service\s+nothing chosen/);
      assert.match(o.text, /Batch of 200\s+200 of 200/);
      assert.match(o.text, /10 of 10 identical/);
      assert.match(o.text, /Missing records, asked again\s+135 of 135 came back/);
      assert.match(o.text, /Overlapped, 4 at a time\s+20 of 20/);
      await page.reload();
      assert.match(await page.innerText('#results'), /Batch verdict/);
    });
    await scenario(browser, 'singles-only', { batch: false, bare: true, nack: [14040, 14041] }, o => {
      assert.match(o.text, /batches do not work/);
      assert(!/Batch of 10/.test(o.text));
      assert.match(o.text, /no \\r\\n/);
      assert.match(o.text, /133 of 135 came back complete; 2 refused/);
    });
    await scenario(browser, 'lossy', { batch: true, dropEvery: 41 }, o => {
      assert.match(o.log, /damaged/);
      assert.match(o.status, /Finished/);
      assert(!/Batch of 200\s+200 of 200/.test(o.text));
    });
    await scenario(browser, 'disconnect', { batch: true, dieAfter: 30 }, o => {
      assert.match(o.text, /Run ended early\s+Disconnected/);
    });
    const page = await browser.newPage();
    await page.goto('file://' + path.join(__dirname, '..', 'test.html'));
    console.log('file page: secure context', await page.evaluate(() => isSecureContext));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
