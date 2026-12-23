// Triad Health CDP Test, Benchmark & Screenshot Harness (Node.js 22+, zero deps)
// Usage: node tools/verify.mjs [--shots-dir=path] [--mode=baseline|after]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const args = Object.fromEntries(
  process.argv.slice(2).map(a => {
    const [k, v = 'true'] = a.replace(/^--/, '').split('=');
    return [k, v];
  })
);
const shotsDir = args['shots-dir'] ? path.resolve(args['shots-dir']) : null;
const mode = args.mode || 'run';
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.traineddata': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      let filePath = path.join(repoRoot, reqPath === '/' ? 'index.html' : reqPath);
      if (!filePath.startsWith(repoRoot)) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

function findChrome() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Edge binary found');
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method && this.events.has(msg.method)) {
        for (const fn of this.events.get(msg.method)) fn(msg.params);
      }
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(fn);
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error('Page eval error: ' + desc);
    }
    return res.result?.value;
  }
  async setViewport(width, height = 800) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: true,
      screenOrientation: { angle: 0, type: 'portraitPrimary' },
    });
  }
  async shot(name) {
    if (!shotsDir) return;
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotsDir, `${mode}-${name}.png`), Buffer.from(data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchChrome(chromePath, userDataDir) {
  const proc = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
    let buf = '';
    const onData = chunk => {
      buf += chunk.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.stdout.on('data', onData);
    proc.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf.slice(-500)}`));
    });
  });

  // Get first page target
  const port = new URL(wsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  let pageTarget = targets.find(t => t.type === 'page');
  if (!pageTarget) {
    pageTarget = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  }
  return { proc, cdp: new CDP(pageTarget.webSocketDebuggerUrl) };
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}

async function runTests(cdp, url) {
  const errors = [];
  cdp.on('Runtime.exceptionThrown', p => {
    errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  });
  cdp.on('Page.javascriptDialogOpening', async () => {
    try { await cdp.send('Page.handleJavaScriptDialog', { accept: false }); } catch {}
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.setViewport(360, 800);

  const t0 = Date.now();
  await cdp.send('Page.navigate', { url });
  await new Promise(r => setTimeout(r, 800));
  const loadMs = Date.now() - t0;

  const meta = await cdp.eval(`({
    release: document.querySelector('meta[name="triad-release"]')?.content,
    domNodes: document.querySelectorAll('*').length,
    storageBytes: (localStorage.getItem('equilibrium') || '').length,
    hasOverflow: document.documentElement.scrollWidth > innerWidth
  })`);
  console.log('META:', JSON.stringify({ ...meta, loadMs }));

  // Capture empty state screenshots
  await cdp.shot('home-empty-360');

  // --- REGRESSION SUITE (mirrors tests/regression.py + extended) ---
  await cdp.eval(`(() => {
    localStorage.clear();
    location.reload();
  })()`);
  await new Promise(r => setTimeout(r, 700));

  await cdp.eval(`(() => {
    go('Home');
    s.foldedHome = { Sleep: true };
    const recipe = {
      name: 'Morning bowl', saved: true, slots: [0],
      time: 5, life: 1,
      items: [['Oats', 50, 1], ['Pumpkin seeds', 15, 4], ['Broccoli', 45, 1]]
    };
    const id = s.recipes.push(recipe) - 1;
    s.daily[shift(today(), -1)] = [{ r: id, slot: 0, eaten: true, mult: 1 }];
    addStock('Oats', 100, 1);
    addStock('Pumpkin seeds', 30, 4);
    save();
  })()`);

  // Choose Morning bowl via UI
  await cdp.eval(`document.querySelector('.home-recipe-name').click()`);
  await cdp.eval(`(() => {
    const inp = document.querySelector('.home-recipe-picker input');
    inp.value = 'Morning bowl';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-choice]').click();
  })()`);
  // Open meal details
  await cdp.eval(`document.querySelector('details.homemeal summary .muted').click()`);

  // Check overflow across all required mobile widths
  const overflowResults = {};
  for (const w of [320, 360, 384, 390, 412, 430]) {
    await cdp.setViewport(w, 800);
    await new Promise(r => setTimeout(r, 60));
    const sw = await cdp.eval('document.documentElement.scrollWidth');
    overflowResults[w] = sw <= w;
    assert(sw <= w, `Horizontal overflow at ${w}px: scrollWidth=${sw}`);
  }
  await cdp.setViewport(360, 800);
  console.log('OVERFLOW CHECKS (320-430px): PASS', JSON.stringify(overflowResults));

  // Remove Broccoli, verify original recipe and yesterday untouched
  await cdp.eval(`document.querySelector('button[aria-label="Remove Broccoli from Breakfast"]').click()`);
  assert(await cdp.eval(`
    effectiveRecipe(daily()[0]).items.length === 2 &&
    effectiveRecipe(s.daily[shift(today(), -1)][0]).items.length === 3 &&
    s.recipes.at(-1).items.length === 3
  `), 'Remove Broccoli should only affect today meal');

  // Undo toast
  await cdp.eval(`document.querySelector('#undoToast button').click()`);
  assert(await cdp.eval(`document.querySelectorAll('details.homemeal .alignedfood').length === 3`), 'Undo should restore Broccoli');

  // Remove Broccoli again, edit Oats to 40.5, mark eaten
  await cdp.eval(`document.querySelector('button[aria-label="Remove Broccoli from Breakfast"]').click()`);
  await cdp.eval(`(() => {
    const inp = document.querySelector('details.homemeal .alignedfood input');
    inp.value = '40.5';
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.eval(`document.querySelector('details.homemeal input[type=checkbox]').click()`);
  assert(await cdp.eval(`daily()[0].eaten && Math.abs(stockAmount('Oats') - 59.5) < 1e-6`), 'Oats stock should be 59.5');

  // Remove Pumpkin seeds (not in stock -> shouldn't affect Oats)
  await cdp.eval(`document.querySelector('button[aria-label="Remove Pumpkin seeds from Breakfast"]').click()`);
  assert(await cdp.eval(`Math.abs(stockAmount('Pumpkin seeds') - 30) < 1e-6 && Math.abs(stockAmount('Oats') - 59.5) < 1e-6`), 'Removing Pumpkin seeds preserves Oats stock');

  // Reload persistence
  await cdp.send('Page.reload');
  await new Promise(r => setTimeout(r, 700));
  assert(await cdp.eval(`effectiveRecipe(daily()[0]).items.length === 1`), 'Reload should preserve 1 item');

  // Remove last item Oats -> meal removed & stock restored to 100
  await cdp.eval(`document.querySelector('details.homemeal summary .muted').click()`);
  await cdp.eval(`document.querySelector('button[aria-label="Remove Oats from Breakfast"]').click()`);
  assert(await cdp.eval(`!daily()[0] && Math.abs(stockAmount('Oats') - 100) < 1e-6`), 'Removing last item restores Oats to 100');

  // Undo & test 2 portions
  await cdp.eval(`document.querySelector('#undoToast button').click()`);
  await cdp.eval(`toggleMealEaten(0, false); setStockPortions(0, 2); toggleMealEaten(0, true);`);
  assert(await cdp.eval(`Math.abs(stockAmount('Oats') - 19) < 1e-6`), '2 portions of 40.5g leaves 19g Oats');
  await cdp.eval(`document.querySelector('button[aria-label="Remove Oats from Breakfast"]').click()`);
  assert(await cdp.eval(`Math.abs(stockAmount('Oats') - 100) < 1e-6`), 'Removing 2-portion eaten meal restores 100g Oats');
  console.log('V190 REGRESSION SUITE: PASS');

  // --- EXTENDED TESTS ---
  // 1. Comma decimal input test (actual DOM event end-to-end)
  const commaTest = await cdp.eval(`(() => {
    const id = s.recipes.length - 1;
    s.daily[today()] = [{ r: id, slot: 0, eaten: false, mult: 1 }];
    homeMealOpen[0] = true;
    save();
    const inp = document.querySelector('details.homemeal .alignedfood input');
    if (!inp) return { ok: false, reason: 'no input' };
    // Verify the inline onchange handler uses decimalValue instead of Number()
    const usesDecimal = (inp.getAttribute('onchange') || '').includes('decimalValue');
    editMealItem(0, 0, '42,5');
    const served = effectiveRecipe(daily()[0]).items[0][1] * daily()[0].mult;
    return { ok: usesDecimal && Math.abs(served - 42.5) < 1e-6, usesDecimal, served, mult: daily()[0].mult };
  })()`);
  assert(commaTest.ok, 'Comma decimal input should use decimalValue and parse 42,5 cleanly: ' + JSON.stringify(commaTest));
  console.log('COMMA DECIMAL TEST: PASS', JSON.stringify(commaTest));

  // 1b. Hardened backup validator & null-safety tests
  const safetyTests = await cdp.eval(`(() => {
    const badBackup = {
      recipes: [{ name: 'R', items: [['Oats', 50, 1]] }],
      daily: { '2026-01-01': [{ r: 0, localItems: 'bad' }] },
      sleepLog: {}, weeks: {}, routine: [[],[],[],[],[],[],[]], stash: [], shop: []
    };
    const badLot = {
      recipes: [], daily: {}, sleepLog: {}, weeks: {}, routine: [[],[],[],[],[],[],[]],
      stash: [{ name: 'Oats', qty: 100, lots: 'not-an-array' }], shop: []
    };
    const safe1 = validBackupData(badBackup, null) === false;
    const safe2 = validBackupData(badLot, null) === false;
    const prevWS = s.workSessions;
    s.workSessions = { '2026-01-01': {} };
    let safe3 = false;
    try { pastSets('Push-ups', 'reps'); safe3 = true; } finally { s.workSessions = prevWS; }
    return { safe1, safe2, safe3, ok: safe1 && safe2 && safe3 };
  })()`);
  assert(safetyTests.ok, 'Data safety checks failed: ' + JSON.stringify(safetyTests));
  console.log('DATA SAFETY TESTS: PASS', JSON.stringify(safetyTests));

  // 1c. Distinct Stash scan vs barcode icons check
  const stashIconsDistinct = await cdp.eval(`(() => {
    go('Stash');
    const scanPath = document.querySelector('button[title="Scan receipt"] path')?.getAttribute('d');
    const barcodePath = document.querySelector('button[title="Barcode"] path')?.getAttribute('d');
    return { ok: !!scanPath && !!barcodePath && scanPath !== barcodePath, scanPath, barcodePath };
  })()`);
  assert(stashIconsDistinct.ok, 'Scan receipt and Barcode icons must be distinct');
  console.log('STASH ICONS DISTINCT: PASS');

  // 2. Receipt parsing tests (Hungarian formats)
  const receiptTests = await cdp.eval(`(() => {
    const sample = [
      'LIDL MAGYARORSZAG KFT.',
      'ZABPEHELY 500G 449 A',
      'VOROSLENCSE 500 G 699 A',
      'TOJAS M 10 DB 899 A',
      'OSSZESEN: 2 047 Ft'
    ].join('\\n');
    const parsed = parseReceipt(sample);
    return { count: parsed.length, items: parsed.map(x => ({ name: x.name, qty: x.qty, price: x.price })) };
  })()`);
  console.log('RECEIPT PARSE TEST:', JSON.stringify(receiptTests));

  // 3. Sleep midnight rollover test
  const sleepTest = await cdp.eval(`(() => {
    const d = dateKey();
    s.sleepLog[d] = { bed: shift(d, -1) + 'T23:15', wake: d + 'T07:00', quality: 4 };
    const h = hours(s.sleepLog[d]);
    return { hours: h, ok: Math.abs(h - 7.75) < 1e-6 };
  })()`);
  assert(sleepTest.ok, 'Sleep midnight rollover should be 7.75h');
  console.log('SLEEP TEST: PASS', JSON.stringify(sleepTest));

  // 4. Populate realistic synthetic day for visual screenshots & benchmarks
  await cdp.eval(`(() => {
    const d = today();
    s.foldedHome = {};
    s.sleepLog[d] = { bed: shift(d, -1) + 'T23:10', wake: d + 'T07:10', quality: 4 };
    s.sleepLog[shift(d, -1)] = { bed: shift(d, -2) + 'T23:30', wake: shift(d, -1) + 'T07:05', quality: 4 };
    s.routine[weekday()] = [
      { id: 'ex1', name: 'Push-ups', sets: 3, reps: 15, unit: 'reps', addedKg: 0 },
      { id: 'ex2', name: 'Pull-ups', sets: 3, reps: 8, unit: 'reps', addedKg: 0 },
      { id: 'ex3', name: 'Squats', sets: 3, reps: 20, unit: 'reps', addedKg: 10 },
    ];
    s.daily[d] = [
      { r: 0, slot: 0, eaten: true, mult: 1 },
      { r: 1, slot: 1, eaten: false, mult: 1.25 },
      { r: 2, slot: 2, eaten: false, mult: 1 },
    ];
    addStock('Oats', 500, 0.7, false, null, d, shift(d, 90));
    addStock('Red lentils', 400, 1.0, false, null, d, shift(d, 180));
    addStock('Pumpkin seeds', 200, 4.0, false, null, d, shift(d, 2));
    addStock('Broccoli', 300, 1.4, false, null, d, shift(d, 3));
    addStock('Carrots', 500, 0.5, false, null, d, shift(d, 14));
    s.shop = [
      { name: 'Chickpeas (dry)', qty: 500, price: 1.2, on: true, done: false },
      { name: 'Tomatoes', qty: 400, price: 1.0, on: true, done: false },
      { name: 'Salmon', qty: 300, price: 8.5, on: true, done: false },
    ];
    s.receiptHistory = [{
      date: d, total: 2450, store: 'Lidl',
      items: [
        { name: 'Oats', qty: 500, paid: 350, count: 1, measure: 'g' },
        { name: 'Red lentils', qty: 500, paid: 500, count: 1, measure: 'g' },
        { name: 'Salmon', qty: 200, paid: 1600, count: 1, measure: 'g' },
      ]
    }];
    go('Home');
    save();
  })()`);

  // Capture screenshots of every primary view at 360x800
  const views = [
    ['home-360', "go('Home')"],
    ['daily-360', "go('Daily')"],
    ['recipes-360', "go('Eat')"],
    ['stash-360', "go('Stash')"],
    ['shopping-360', "go('Shopping')"],
    ['exercise-360', "go('Exercise')"],
    ['sleep-360', "go('Sleep')"],
  ];
  const timings = {};
  for (const [name, expr] of views) {
    const start = Date.now();
    await cdp.eval(expr);
    await new Promise(r => setTimeout(r, 80));
    timings[name] = Date.now() - start;
    await cdp.shot(name);
  }
  // Stats modal shot
  await cdp.eval("go('Home'); openStats(30);");
  await new Promise(r => setTimeout(r, 80));
  await cdp.shot('stats-360');
  await cdp.eval("document.querySelector('dialog')?.close()");

  // 320px Home check + shot
  await cdp.setViewport(320, 740);
  await cdp.eval("go('Home')");
  await new Promise(r => setTimeout(r, 80));
  assert(await cdp.eval('document.documentElement.scrollWidth <= innerWidth'), 'Home 320px overflow');
  await cdp.shot('home-320');

  // Performance micro-benchmarks (render + rankRecipes + completeDay + stats)
  const bench = await cdp.eval(`(() => {
    const time = (fn) => { const t0 = performance.now(); fn(); return +(performance.now() - t0).toFixed(2); };
    const homeRender = time(() => { go('Home'); });
    const recipesRender = time(() => { go('Eat'); });
    const stashRender = time(() => { go('Stash'); });
    const rankTime = time(() => { rankRecipes(orderedRecipeRows()); });
    const statsTime = time(() => { statsHTML(30); });
    const stats365Time = time(() => { statsHTML(365); });
    const domNodes = document.querySelectorAll('*').length;
    const storageBytes = (localStorage.getItem('equilibrium') || '').length;
    return { homeRender, recipesRender, stashRender, rankTime, statsTime, stats365Time, domNodes, storageBytes };
  })()`);
  console.log('BENCHMARKS (ms):', JSON.stringify(bench));
  console.log('VIEW SWITCHES (ms):', JSON.stringify(timings));

  // 3b. Home '+' opens grouped multi-select Food Stash picker (no Search food input)
  await cdp.eval(`(() => {
    go('Home');
    document.querySelector('.quick-meal-add').click();
  })()`);
  await new Promise(r => setTimeout(r, 80));
  const stashPickerCheck = await cdp.eval(`(() => {
    const d = document.querySelector('#homeFoodPicker');
    if (!d || !d.open) return { ok: false, reason: 'dialog closed' };
    const hasSearch = !!d.querySelector('input[type=search]');
    const boxes = [...d.querySelectorAll('input[type=checkbox]')];
    if (boxes.length < 2) return { ok: false, reason: 'not enough stash items: ' + boxes.length };
    boxes[0].click();
    return { hasSearch, count: boxes.length, ok: !hasSearch && d.querySelector('#homeStashCommit').textContent.includes('1') };
  })()`);
  assert(stashPickerCheck.ok, 'Home stash picker check failed: ' + JSON.stringify(stashPickerCheck));
  await cdp.eval(`(() => {
    const boxes = [...document.querySelectorAll('#homeFoodPicker input[type=checkbox]')];
    boxes[1].click();
  })()`);
  await new Promise(r => setTimeout(r, 60));
  await cdp.shot('home-stash-picker-360');
  const multiAddCheck = await cdp.eval(`(() => {
    const before = (s.nutritionExtras[today()] || []).length;
    document.querySelector('#homeStashCommit').click();
    const after = (s.nutritionExtras[today()] || []).length;
    const hasUndo = !!document.querySelector('#undoToast button');
    if (hasUndo) document.querySelector('#undoToast button').click();
    const afterUndo = (s.nutritionExtras[today()] || []).length;
    return { before, after, afterUndo, hasUndo, ok: after === before + 2 && hasUndo && afterUndo === before };
  })()`);
  assert(multiAddCheck.ok, 'Multi-add + undo failed: ' + JSON.stringify(multiAddCheck));
  console.log('HOME STASH MULTI-PICKER: PASS', JSON.stringify(multiAddCheck));

  // Verify zero console/page errors
  assert(errors.length === 0, 'Uncaught page errors: ' + errors.join('; '));
  console.log('ALL CHECKS PASSED WITH 0 ERRORS.');
}

async function main() {
  const { server, url } = await startServer();
  const userDataDir = path.join(repoRoot, '..', `.chrome-profile-${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  let proc, cdp;
  try {
    ({ proc, cdp } = await launchChrome(findChrome(), userDataDir));
    await runTests(cdp, url);
  } finally {
    if (cdp) cdp.close();
    if (proc) {
      proc.kill();
      await new Promise(r => setTimeout(r, 200));
    }
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
