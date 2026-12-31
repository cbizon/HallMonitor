/* Talking to the Monty over Web Bluetooth. Read-only by design.
   Measured on one device (firmware 00030004, Mac, 2026-12-31): one request at a
   time is reliable at about 90 ms; overlapping or multi-record requests lose data. */
{
const SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const WRITE = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NOTIFY = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

// Nothing else may be sent. ;CF is a factory reset and ;CR a reboot.
const ALLOWED = /^;(QA|QM (\d+),\2)$/;

// A record lacking any of these lost a notification on the way.
const FIELDS = ['time_s', 'index', 'batt_level', 'bme680_temp', 'bme680_rh', 'bme680_bp', 'bme680_gas_adc', 'bme680_gas_iaq', 'ntc_temp', 'si7021_temp', 'si7021_rh', 'shtc3_temp', 'sgpc3_gas_adc', 'sgpc3_gas_etvoc'];

const REPLY_MS = 2000, WRITE_MS = 5000, CONNECT_MS = 20000, SETTLE_MS = 250;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const limit = (promise, ms, what) => {
  let t;
  return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new Error(what + ' timed out')), ms); })])
    .finally(() => clearTimeout(t));
};

class MontyLink {
  constructor(device) {
    this.device = device;
    this.up = false;
    this.buffer = '';
    this.waiter = null;
    this.onNotify = this.onNotify.bind(this);
    this.onGone = this.onGone.bind(this);
    device.addEventListener('gattserverdisconnected', this.onGone);
  }

  static pick() {
    return navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'MONTY' }], optionalServices: [SERVICE] });
  }

  async open() {
    if (this.up) return;
    try {
      await limit((async () => {
        const server = await this.device.gatt.connect();
        const service = await server.getPrimaryService(SERVICE);
        this.writer = await service.getCharacteristic(WRITE);
        const notify = await service.getCharacteristic(NOTIFY);
        notify.addEventListener('characteristicvaluechanged', this.onNotify);
        await notify.startNotifications();
      })(), CONNECT_MS, 'Connecting');
      this.buffer = '';
      this.up = true;
    } catch (e) { this.close(); throw e; }
  }
  close() {
    this.onGone();
    try { this.device.gatt.disconnect(); } catch (e) { /* already down */ }
  }
  onGone() {
    this.up = false;
    this.waiter?.fail(new Error('Connection lost'));
  }

  onNotify(event) {
    this.buffer += new TextDecoder().decode(event.target.value);
    const lines = this.buffer.split('\r\n');
    this.buffer = lines.pop();
    for (const line of lines) if (line) this.waiter?.line(line);
  }

  /* Send one command; `match` returns undefined to keep waiting, or a value to
     finish. Resolves null if no complete answer comes. */
  async ask(command, match) {
    if (!ALLOWED.test(command)) throw new Error('Refusing to send ' + command);
    if (!this.up) throw new Error('Connection lost');
    this.buffer = '';
    let timer;
    const reply = new Promise((resolve, reject) => {
      this.waiter = {
        line: text => { const v = match(text); if (v !== undefined) resolve(v); },
        fail: reject,
      };
      timer = setTimeout(() => resolve(null), REPLY_MS);
    });
    reply.catch(() => {}); // also awaited below; the write may throw first
    try {
      await limit(this.writer.writeValueWithResponse(new TextEncoder().encode(command + '\r\n')), WRITE_MS, 'Sending');
      return await reply;
    } finally { clearTimeout(timer); this.waiter = null; }
  }

  async bounds() {
    for (let n = 0; n < 3; n++) {
      const r = await this.ask(';QA', line => {
        const m = line.match(/^;RA\s*(\d+),(\d+)/);
        return m ? [+m[1], +m[2]] : undefined;
      });
      if (r) return r;
      await sleep(SETTLE_MS);
    }
    throw new Error('Monty did not report its record range');
  }

  /* The raw JSON text of one record, or null after three attempts. */
  async record(index) {
    for (let n = 0; n < 3; n++) {
      const raw = await this.ask(`;QM ${index},${index}`, line => {
        const at = line.indexOf('{');
        if (at < 0) return null; // refused, or the tail of a damaged record
        let rec;
        try { rec = JSON.parse(line.slice(at)); } catch (e) { return null; }
        if (rec.index !== undefined && rec.index !== index) return undefined; // late answer to an earlier request
        return FIELDS.every(f => Number.isFinite(rec[f])) ? line.slice(at) : null;
      });
      if (raw) return raw;
      await sleep(SETTLE_MS); // let leftovers arrive before asking again
    }
    return null;
  }
}
globalThis.MontyLink = MontyLink;
}
