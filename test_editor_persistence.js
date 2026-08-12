'use strict';

/**
 * Editor persistence + track-switch warning test for src/main.js / server.js
 * (Charchit's QA doc, Section 2, bullets 3 & 4).
 *
 * The SQL editor's contents lived only in the in-memory CodeMirror instance
 * and were never persisted anywhere, so ANY navigation — a refresh, or
 * clicking the track-switch nav link — silently wiped it back to
 * STARTER_SQL. This covers both halves of the fix:
 *   (A) a confirm() warning before a track switch discards non-default SQL
 *   (B) a debounced server-side auto-save (session.editorSql) so a refresh
 *       restores it instead
 *
 * Both only exist in real browser JS (fetch + DOM + a native confirm()
 * dialog), so this drives real headless Chrome over the Chrome DevTools
 * Protocol using Node's built-in WebSocket/fetch — same convention as
 * test_track_switch_session.js and test_problem_rehydrate.js. No
 * puppeteer/playwright, no mocked fetch, no stubbed DOM, no synthesized
 * keystrokes (SQL is set via a direct CodeMirror transaction dispatch,
 * exposed for tests at window.__pulsepointEditor — see src/main.js).
 *
 * Requires a local Chrome/Chromium binary. Set CHROME_PATH to override the
 * default macOS location.
 *
 * Usage:  node test_editor_persistence.js
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const PORT = Number(process.env.EDITORPERSIST_PORT || 3315);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = Number(process.env.EDITORPERSIST_CDP_PORT || 9337);

const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const STARTER_SQL = 'SELECT 1 AS example;';
const CUSTOM_SQL_MILESTONE =
  'SELECT device, COUNT(*) FROM vendor_table3_raw GROUP BY device;';
const CUSTOM_SQL_SCREENING = 'SELECT region, COUNT(*) FROM sales_reps GROUP BY region;';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function poll() {
      fetch(url)
        .then(() => resolve())
        .catch(() => {
          if (Date.now() > deadline) reject(new Error(`server never came up: ${url}`));
          else setTimeout(poll, 200);
        });
    })();
  });
}

function waitForCdp(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function poll() {
      fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)
        .then((r) => r.json())
        .then(resolve)
        .catch(() => {
          if (Date.now() > deadline) reject(new Error('Chrome DevTools endpoint never came up'));
          else setTimeout(poll, 200);
        });
    })();
  });
}

// ---------------------------------------------------------------------------
// Minimal CDP client. Chrome's HTTP debugging endpoint opens tabs; a raw
// WebSocket carries the JSON-RPC protocol itself. Extended (beyond the
// version in test_track_switch_session.js / test_problem_rehydrate.js) with
// a small event pub-sub: CDP EVENTS (e.g. Page.javascriptDialogOpening)
// arrive as messages with a `method` field and no `id`, so they never match
// a pending RPC call and need their own dispatch path.
// ---------------------------------------------------------------------------

async function openTab(url) {
  const res = await fetch(
    `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`,
    { method: 'PUT' }
  );
  return res.json();
}

async function closeTab(id) {
  try {
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${id}`);
  } catch (_e) {
    // best-effort cleanup; the Chrome process gets killed regardless.
  }
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const listeners = new Map(); // CDP event method -> handler(params)
    let nextId = 1;

    function send(method, params = {}, timeoutMs = 10000) {
      const id = nextId++;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP call ${method} timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            res(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            rej(e);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    function on(method, handler) {
      listeners.set(method, handler);
    }
    function off(method) {
      listeners.delete(method);
    }

    ws.addEventListener('open', () => resolve({ send, on, off }));
    ws.addEventListener('error', (e) => reject(new Error(`CDP socket error: ${e.message || e}`)));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      // RPC response: has an id that matches a pending send().
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
        return;
      }
      // CDP event: has a method, no id.
      if (msg.method && listeners.has(msg.method)) {
        listeners.get(msg.method)(msg.params);
      }
    });
  });
}

// Runs `expr` in the page and returns its value (must be JSON-serializable).
// Tolerant of a destroyed execution context (e.g. mid-navigation), since
// several calls below intentionally trigger navigation.
async function evalJS(conn, expr) {
  let result;
  try {
    result = await conn.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
  } catch (_e) {
    return undefined;
  }
  if (result.exceptionDetails) {
    throw new Error(`Runtime.evaluate threw: ${JSON.stringify(result.exceptionDetails)}`);
  }
  return result.result.value;
}

function navigate(conn, url) {
  return conn.send('Page.navigate', { url });
}

// Polls a boolean-valued `expr` until true or timeout.
async function waitFor(conn, expr, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await evalJS(conn, expr).catch(() => false);
    if (ok) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// Waits for one CDP event, or resolves to null after timeoutMs with none.
function waitForEvent(conn, method, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      conn.off(method);
      resolve(null);
    }, timeoutMs);
    conn.on(method, (params) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.off(method);
      resolve(params);
    });
  });
}

// The page has finished bootstrapping once the URL carries a ?cid= and the
// chat panel shows its opening (or rehydrated) bot message.
const BOOTSTRAP_READY_EXPR = `(function () {
  var cid = new URLSearchParams(location.search).get('cid');
  return document.readyState === 'complete' &&
    !!cid &&
    document.querySelectorAll('.chat-msg-bot').length >= 1;
})()`;

// A fresh (no ?cid=) load shows the identity-capture modal before bootstrap
// ever starts (see main.js). Reloads that carry ?cid= never show it. This
// test isn't about identity capture, so it just dismisses the modal with
// both fields left blank — same as a candidate who skips it — whenever one
// appears, and is a no-op otherwise.
const MODAL_VISIBLE_EXPR = `(function () {
  var el = document.getElementById('identity-modal-backdrop');
  return !!el && el.classList.contains('visible');
})()`;

async function dismissIdentityModalIfPresent(conn, timeoutMs = 1000) {
  const shown = await waitFor(conn, MODAL_VISIBLE_EXPR, timeoutMs);
  if (!shown) return false;
  await evalJS(
    conn,
    `(function () { document.getElementById('identity-continue-btn').click(); return true; })()`
  );
  return true;
}

async function loadAndWait(conn, url) {
  await navigate(conn, url);
  await dismissIdentityModalIfPresent(conn);
  const ready = await waitFor(conn, BOOTSTRAP_READY_EXPR);
  if (!ready) throw new Error(`page never finished bootstrapping: ${url}`);
  await new Promise((r) => setTimeout(r, 200));
}

async function getCid(conn) {
  return evalJS(conn, `new URLSearchParams(location.search).get('cid')`);
}

async function getStage(conn) {
  return evalJS(conn, `new URLSearchParams(location.search).get('stage')`);
}

async function getEditorSql(conn) {
  return evalJS(conn, `window.__pulsepointEditor.state.doc.toString()`);
}

async function setEditorSql(conn, text) {
  const expr = `(function () {
    var view = window.__pulsepointEditor;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(text)} } });
    return true;
  })()`;
  await evalJS(conn, expr);
}

async function clickTrackNavLink(conn) {
  // Fire-and-forget: if a confirm() dialog fires, this call blocks (the
  // renderer's main thread is paused) until Page.handleJavaScriptDialog
  // resolves it, so callers must NOT await this before handling a dialog.
  return evalJS(conn, `document.getElementById('track-nav-link').click()`);
}

async function runPersistenceCheck(conn, { label, startUrl, reloadUrlFn, customSql }) {
  console.log(`\n${label}`);

  await loadAndWait(conn, startUrl);
  const cid = await getCid(conn);
  console.log(`  bootstrapped: cid=${cid}`);

  await setEditorSql(conn, customSql);
  const editedNow = await getEditorSql(conn);
  check('editor accepted the distinctive SQL', editedNow === customSql, editedNow);

  // Longer than EDITOR_SAVE_DEBOUNCE_MS (800ms) so the auto-save fires.
  await new Promise((r) => setTimeout(r, 1500));

  const sessionRes = await fetch(`${BASE}/api/session/${encodeURIComponent(cid)}`);
  const sessionData = await sessionRes.json();
  check(
    'auto-save persisted editorSql server-side',
    sessionData && sessionData.editorSql === customSql,
    JSON.stringify(sessionData && sessionData.editorSql)
  );

  await loadAndWait(conn, reloadUrlFn(cid));
  const restoredSql = await getEditorSql(conn);
  check(
    'reload restored the saved SQL instead of resetting to STARTER_SQL',
    restoredSql === customSql,
    restoredSql
  );
  check('restored content is definitely not STARTER_SQL', restoredSql !== STARTER_SQL, restoredSql);
}

async function main() {
  console.log('\n=== Editor persistence + track-switch warning test ===');
  console.log(`    server :${PORT}, Chrome CDP :${CDP_PORT}`);

  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      MOCK_CLAUDE: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog = [];
  server.stdout.on('data', (d) => serverLog.push(d.toString()));
  server.stderr.on('data', (d) => serverLog.push(d.toString()));

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-persist-chrome-'));
  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--disable-extensions',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let tab;
  try {
    await waitForServer(`${BASE}/`);
    await waitForCdp();

    tab = await openTab('about:blank');
    const conn = await cdpConnect(tab.webSocketDebuggerUrl);
    await conn.send('Page.enable');
    await conn.send('Runtime.enable');

    // ------------------------------------------------------------------
    // Test 1 — Editor persists across refresh, Milestone track.
    // ------------------------------------------------------------------
    await runPersistenceCheck(conn, {
      label: 'Test 1: Editor persists across refresh (Milestone track)',
      startUrl: `${BASE}/`,
      reloadUrlFn: (cid) => `${BASE}/?cid=${encodeURIComponent(cid)}`,
      customSql: CUSTOM_SQL_MILESTONE,
    });

    // ------------------------------------------------------------------
    // Test 2 — Editor persists across refresh, Screening track.
    // ------------------------------------------------------------------
    await runPersistenceCheck(conn, {
      label: 'Test 2: Editor persists across refresh (Screening track)',
      startUrl: `${BASE}/?stage=screening&problem=B`,
      reloadUrlFn: (cid) => `${BASE}/?stage=screening&cid=${encodeURIComponent(cid)}`,
      customSql: CUSTOM_SQL_SCREENING,
    });

    // ------------------------------------------------------------------
    // Test 3 — No warning when SQL is untouched.
    // ------------------------------------------------------------------
    console.log('\nTest 3: no warning when SQL is untouched');
    await loadAndWait(conn, `${BASE}/`);
    const stageBefore3 = await getStage(conn);
    const dialog3Promise = waitForEvent(conn, 'Page.javascriptDialogOpening', 1000);
    await clickTrackNavLink(conn);
    const dialog3 = await dialog3Promise;
    check('no confirm() dialog fired', dialog3 === null, JSON.stringify(dialog3));
    const navigated3 = await waitFor(
      conn,
      `new URLSearchParams(location.search).get('stage') === 'screening'`,
      5000
    );
    check(
      'navigation to the other track occurred immediately',
      navigated3,
      `stage before=${stageBefore3}, navigated=${navigated3}`
    );

    // ------------------------------------------------------------------
    // Test 4 — Warning appears and blocks navigation on Cancel.
    // ------------------------------------------------------------------
    console.log('\nTest 4: warning appears and blocks navigation on Cancel');
    await loadAndWait(conn, `${BASE}/`);
    await setEditorSql(conn, CUSTOM_SQL_MILESTONE);
    const dialog4Promise = waitForEvent(conn, 'Page.javascriptDialogOpening', 3000);
    // Do NOT await: a confirm() dialog blocks the renderer thread, which
    // would block this same call from ever resolving until the dialog is
    // handled below.
    const click4Promise = clickTrackNavLink(conn);
    const dialog4 = await dialog4Promise;
    check(
      'confirm() dialog fired mentioning the SQL being cleared',
      Boolean(dialog4) && /sql/i.test(dialog4.message) && /clear|discard|lose/i.test(dialog4.message),
      JSON.stringify(dialog4 && dialog4.message)
    );
    // Guarded: if the fix is disabled/broken, no dialog ever fires, and
    // handleJavaScriptDialog would itself throw ("No dialog is showing").
    if (dialog4) await conn.send('Page.handleJavaScriptDialog', { accept: false });
    await click4Promise;
    const stage4After = await getStage(conn);
    check('Cancel did NOT navigate (still on Milestone track)', stage4After !== 'screening', `stage=${stage4After}`);
    const sqlAfter4 = await getEditorSql(conn);
    check('editor SQL was not lost after Cancel', sqlAfter4 === CUSTOM_SQL_MILESTONE, sqlAfter4);

    // ------------------------------------------------------------------
    // Test 5 — Warning appears and allows navigation on Confirm.
    // ------------------------------------------------------------------
    console.log('\nTest 5: warning appears and allows navigation on Confirm');
    const dialog5Promise = waitForEvent(conn, 'Page.javascriptDialogOpening', 3000);
    const click5Promise = clickTrackNavLink(conn);
    const dialog5 = await dialog5Promise;
    check('confirm() dialog fired again', Boolean(dialog5), JSON.stringify(dialog5 && dialog5.message));
    if (dialog5) await conn.send('Page.handleJavaScriptDialog', { accept: true });
    await click5Promise;
    const navigated5 = await waitFor(
      conn,
      `new URLSearchParams(location.search).get('stage') === 'screening'`,
      5000
    );
    check('Confirm DID navigate to the other track', navigated5, `navigated=${navigated5}`);
  } finally {
    if (tab) await closeTab(tab.id);
    chrome.kill();
    server.kill();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (_e) {
      // best-effort cleanup
    }
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_editor_persistence.js crashed:', err);
  process.exit(1);
});
