'use strict';

/**
 * Screening problem-letter rehydration test for src/main.js.
 *
 * PROBLEM_LETTER is picked once at module load, purely from the ?problem=
 * URL param (falling back to a random letter if missing/invalid). It was
 * never reconciled with the session's authoritative problemChoice — set
 * once server-side on the first chat turn and returned by
 * GET /api/session/:cid. So reloading a link that lost its ?problem= (or
 * carries a stale one) re-rolled a brand-new random letter client-side,
 * desyncing the "Problem: X" badge and sample-data preview from the actual
 * problem the chat conversation is discussing. rehydrateMilestone() already
 * does the equivalent reconciliation for the Milestone dropdown;
 * rehydrateProblem() is its counterpart for Screening.
 *
 * That window only exists in real browser JS (fetch + DOM), so this drives
 * real headless Chrome over the Chrome DevTools Protocol using Node's
 * built-in WebSocket/fetch — same convention as test_track_switch_session.js.
 * No puppeteer/playwright, no mocked fetch or stubbed DOM.
 *
 * Requires a local Chrome/Chromium binary. Set CHROME_PATH to override the
 * default macOS location.
 *
 * Usage:  node test_problem_rehydrate.js
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const PORT = Number(process.env.PROBLEMREHYDRATE_PORT || 3313);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = Number(process.env.PROBLEMREHYDRATE_CDP_PORT || 9335);

const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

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
// WebSocket carries the JSON-RPC protocol itself.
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

    ws.addEventListener('open', () => resolve({ send }));
    ws.addEventListener('error', (e) => reject(new Error(`CDP socket error: ${e.message || e}`)));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
  });
}

// Runs `expr` in the page and returns its value (must be JSON-serializable).
async function evalJS(conn, expr) {
  const result = await conn.send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  });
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

// The page has finished bootstrapping once the URL carries a ?cid= and the
// chat panel shows its opening (or rehydrated) bot message.
const BOOTSTRAP_READY_EXPR = `(function () {
  var cid = new URLSearchParams(location.search).get('cid');
  return document.readyState === 'complete' &&
    !!cid &&
    document.querySelectorAll('.chat-msg-bot').length >= 1;
})()`;

const PAGE_STATE_EXPR = `(function () {
  var badge = document.getElementById('problem-value');
  return {
    cid: new URLSearchParams(location.search).get('cid'),
    problemParam: new URLSearchParams(location.search).get('problem'),
    badgeText: badge ? badge.textContent : null,
  };
})()`;

// A fresh (no ?cid=) load shows the identity-capture modal before bootstrap
// ever starts (see main.js). Reloads that carry ?cid= never show it. This
// test isn't about identity capture, so it just dismisses the modal with
// both fields left blank whenever one appears, and is a no-op otherwise.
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

async function loadAndCapture(conn, url) {
  await navigate(conn, url);
  await dismissIdentityModalIfPresent(conn);
  const ready = await waitFor(conn, BOOTSTRAP_READY_EXPR);
  if (!ready) throw new Error(`page never finished bootstrapping: ${url}`);
  // Settle briefly so any delayed rehydration would show up in the capture
  // rather than racing past it.
  await new Promise((r) => setTimeout(r, 300));
  return evalJS(conn, PAGE_STATE_EXPR);
}

async function main() {
  console.log('\n=== Screening problem-rehydration test ===');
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

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'problem-rehydrate-chrome-'));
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

    console.log('Test 1: fresh screening load with ?problem=C');
    const first = await loadAndCapture(conn, `${BASE}/?stage=screening&problem=C`);
    console.log(`  cid=${first.cid}, badge=${first.badgeText}, ?problem=${first.problemParam}`);
    check('badge reads "C"', first.badgeText === 'C', `badge=${first.badgeText}`);
    check('URL ?problem= is "C"', first.problemParam === 'C', `?problem=${first.problemParam}`);

    console.log('\nTest 2: reload the same cid WITHOUT ?problem=');
    const reloadUrl = `${BASE}/?stage=screening&cid=${encodeURIComponent(first.cid)}`;
    const second = await loadAndCapture(conn, reloadUrl);
    console.log(`  cid=${second.cid}, badge=${second.badgeText}, ?problem=${second.problemParam}`);

    check(
      'reload kept the SAME cid (no new session minted)',
      second.cid === first.cid,
      `${first.cid} -> ${second.cid}`
    );
    check(
      'badge still reads "C" (not re-rolled to a random letter)',
      second.badgeText === 'C',
      `badge=${second.badgeText}`
    );
    check(
      'URL ?problem= was rewritten back to "C" (not left missing)',
      second.problemParam === 'C',
      `?problem=${second.problemParam}`
    );

    const sessionRes = await fetch(`${BASE}/api/session/${encodeURIComponent(second.cid)}`);
    const sessionData = await sessionRes.json();
    console.log(`  GET /api/session/<cid>: problemChoice=${sessionData && sessionData.problemChoice}`);
    check(
      'server-side problemChoice is still "C" (this is a client-only fix)',
      sessionData && sessionData.problemChoice === 'C',
      JSON.stringify(sessionData && sessionData.problemChoice)
    );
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
  console.error('test_problem_rehydrate.js crashed:', err);
  process.exit(1);
});
