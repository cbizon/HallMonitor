/* Storage, and turning raw records into dated readings. */
{
const INTERVAL = 900; // seconds between records

/* ---- IndexedDB ---- */
const done = tx => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error ?? new Error('Storage failed')); });
const value = rq => new Promise((ok, no) => { rq.onsuccess = () => ok(rq.result); rq.onerror = () => no(rq.error); });

class Store {
  static async open() {
    const rq = indexedDB.open('hallmonitor', 1);
    rq.onupgradeneeded = () => {
      rq.result.createObjectStore('records', { keyPath: ['log', 'index'] });
      rq.result.createObjectStore('logs', { keyPath: 'log' });
    };
    const s = new Store();
    s.db = await value(rq);
    return s;
  }
  async put(name, row) {
    const tx = this.db.transaction(name, 'readwrite');
    tx.objectStore(name).put(row);
    await done(tx); // resolved only once the row is committed
  }
  logs() { return value(this.db.transaction('logs').objectStore('logs').getAll()); }
  records(log) { return value(this.db.transaction('records').objectStore('records').getAll(IDBKeyRange.bound([log, 0], [log, Infinity]))); }
}

/* ---- Readings ---- */

/* Split into runs: stretches between restarts. Within a run, time_s advances
   900 s per index; anything else means the clock was reset. `anchors` are
   {index, time_s, at}: the newest record and the wall clock (ms) when the Monty
   reported it as newest, which bounds the power-on time to a 15-minute window. */
function buildRuns(rows, anchors) {
  const runs = [];
  let last = null;
  for (const { index, raw } of [...rows].sort((a, b) => a.index - b.index)) {
    const r = JSON.parse(raw);
    if (!r.bme680_bp) continue; // written at power-down: all zeros
    if (!last || Math.abs(r.time_s - last.time_s - (index - last.index) * INTERVAL) > INTERVAL / 3) runs.push({ points: [] });
    last = { index, time_s: r.time_s };
    runs.at(-1).points.push({ index, s: r.time_s, temp: r.ntc_temp / 100, rh: r.bme680_rh / 100, batt: r.batt_level });
  }
  for (const run of runs) {
    // On the charger the battery reads 100 and heat reaches the sensors; they
    // took about 3 h to cool afterwards in both charges seen in the export.
    let warmUntil = -1;
    for (const p of run.points) {
      if (p.batt >= 100) warmUntil = p.s + 3 * 3600;
      p.warm = p.s <= warmUntil;
    }
    const first = run.points[0];
    const mine = anchors.filter(a => Math.abs(a.time_s - first.s - (a.index - first.index) * INTERVAL) <= INTERVAL / 3)
      .sort((a, b) => b.at - a.at);
    if (!mine.length) continue;
    // Newest first; an older window that no longer overlaps (clock drift) is ignored.
    let from = -Infinity, to = Infinity;
    for (const a of mine) {
      const hi = a.at - a.time_s * 1000, lo = hi - INTERVAL * 1000;
      if (Math.max(lo, from) <= Math.min(hi, to)) { from = Math.max(lo, from); to = Math.min(hi, to); }
    }
    run.start = (from + to) / 2;
    run.error = (to - from) / 2;
    for (const p of run.points) p.at = run.start + p.s * 1000;
  }
  return runs;
}

/* ---- Sync ---- */

/* Fetch what is not stored yet, newest first, saving each record as it lands.
   On the very first sync only the current run is fetched. `log` is mutated and
   saved. Throws if the connection drops; calling again continues. */
async function syncOnce(link, store, name, onProgress) {
  const logs = (await store.logs()).filter(l => l.name === name).sort((a, b) => a.epoch - b.epoch);
  let log = logs.at(-1);
  const fresh = epoch => ({ log: `${name}/${epoch}`, name, epoch, floor: null, skip: {}, anchors: [], synced: null });
  log ??= fresh(0);
  let have = new Set((await store.records(log.log)).map(r => r.index));
  let failed = [];          // not yet known to be the record's fault rather than the connection's
  const tried = new Set();  // given up on for this sync
  const blame = () => { for (const i of failed) log.skip[i] = (log.skip[i] || 0) + 1; failed = []; };
  const get = async index => {
    const raw = await link.record(index);
    if (!raw) {
      failed.push(index);
      tried.add(index);
      if (failed.length >= 4) { link.close(); throw new Error('Monty stopped answering'); }
      return null;
    }
    await store.put('records', { log: log.log, index, raw });
    have.add(index);
    blame();
    return JSON.parse(raw);
  };

  let got = 0;
  for (let pass = 0; pass < 5; pass++) {
    const [lo, hi] = await link.bounds();
    const at = Date.now();
    blame(); // it still answers
    if (have.size && hi < Math.max(...have)) { // memory was wiped: keep the old log, start another
      log = fresh(log.epoch + 1);
      have = new Set();
    }
    const known = have.has(hi) || tried.has(hi) || log.skip[hi] >= 3;
    let newest = null;
    if (have.has(hi)) newest = JSON.parse((await store.records(log.log)).find(r => r.index === hi).raw);
    else if (!known) { newest = await get(hi); if (newest) got++; }
    if (newest) {
      log.anchors.push({ index: hi, time_s: newest.time_s, at });
      log.floor ??= Math.max(lo, hi - Math.floor(newest.time_s / INTERVAL));
      await store.put('logs', log);
    }
    if (log.floor === null) throw new Error('Could not read the newest record');
    const todo = [];
    for (let i = hi; i >= Math.max(lo, log.floor); i--) if (!have.has(i) && !(log.skip[i] >= 3) && !tried.has(i)) todo.push(i);
    if (known && !todo.length) break;
    const start = Date.now();
    for (const [n, i] of todo.entries()) {
      onProgress({ got, left: todo.length - n, ms: n >= 5 ? (Date.now() - start) / n : null });
      if (await get(i)) got++;
    }
  }
  log.synced = Date.now();
  await store.put('logs', log);
  return got;
}

Object.assign(globalThis, { Store, buildRuns, syncOnce });
}
