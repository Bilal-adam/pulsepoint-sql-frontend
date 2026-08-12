'use strict';

/**
 * Track-switch session test for bootstrapSession() in src/main.js.
 *
 * bootstrapSession() used to rehydrate ANY session found for the current
 * ?cid=, without checking that the session's stage matched the track the
 * candidate is currently on. Clicking the "Switch to Screening/Milestone
 * track" nav link carries the cid across (initTrackNav() does not delete it),
 * so the old code would replay the OTHER track's transcript into the chat
 * panel — while the code editor already showed the new track's problem. The
 * server's own getOrCreateChatSession() has always guarded against this exact
 * mismatch, but only once a chat message is actually sent; this test drives
 * the fix that closes the window between page load and that first message.
 *
 * That window only exists in real browser JS (fetch + DOM), not in a mocked
 * API call sequence, so this drives real headless Chrome over the Chrome
 * DevTools Protocol using Node's built-in WebSocket/fetch — no new
 * dependencies (no puppeteer/playwright in this repo).
 *
 * Requires a local Chrome/Chromium binary. Set CHROME_PATH to override the
 * default macOS location.
 *
 * Usage:  node test_track_switch_session.js
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const PORT = Number(process.env.TRACKSWITCH_PORT || 3311);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = Number(process.env.TRACKSWITCH_CDP_PORT || 9333);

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
// chat panel shows its opening bot message.
const BOOTSTRAP_READY_EXPR = `(function () {
  var cid = new URLSearchParams(location.search).get('cid');
  return document.readyState === 'complete' &&
    !!cid &&
    document.querySelectorAll('.chat-msg-bot').length >= 1;
})()`;

const PAGE_STATE_EXPR = `(function () {
  var bots = document.querySelectorAll('.chat-msg-bot');
  var history = document.getElementById('chat-history');
  return {
    cid: new URLSearchParams(location.search).get('cid'),
    botCount: bots.length,
    firstBotText: bots.length ? bots[0].textContent : '',
    chatText: history ? history.textContent : '',
  };
})()`;

// A fresh (no ?cid=) load shows the identity-capture modal before bootstrap
// ever starts (see main.js). Reloads/switches that carry ?cid= never show
// it. This test isn't about identity capture, so it just dismisses the
// modal with both fields left blank whenever one appears, and is a no-op
// otherwise.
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
  // Settle briefly so a stray delayed second message (there shouldn't be one)
  // would show up in the capture rather than racing past it.
  await new Promise((r) => setTimeout(r, 300));
  return evalJS(conn, PAGE_STATE_EXPR);
}

async function runDirection(conn, { label, startUrl, switchUrlFn, toStage }) {
  console.log(`\n${label}`);

  const before = await loadAndCapture(conn, startUrl);
  console.log(`  started: cid=${before.cid}, bot messages=${before.botCount}`);

  const switchUrl = switchUrlFn(before.cid);
  const after = await loadAndCapture(conn, switchUrl);
  console.log(`  switched: cid=${after.cid}, bot messages=${after.botCount}`);
  console.log(`  answer: ${after.firstBotText}`);

  check(
    'switching minted a fresh cid instead of reusing the mismatched one',
    after.cid !== before.cid,
    `${before.cid} -> ${after.cid}`
  );
  check(
    'stale opening message from the OTHER track was never rendered',
    before.firstBotText.length > 0 && !after.chatText.includes(before.firstBotText),
    JSON.stringify(before.firstBotText.slice(0, 60))
  );
  check(
    'chat panel shows exactly one (fresh) bot message, not zero or a duplicate',
    after.botCount === 1,
    `${after.botCount} messages`
  );

  const sessionRes = await fetch(`${BASE}/api/session/${encodeURIComponent(after.cid)}`);
  const sessionData = await sessionRes.json();
  check(
    `GET /api/session/<new cid> reports stage: "${toStage}"`,
    sessionData && sessionData.stage === toStage,
    JSON.stringify(sessionData && sessionData.stage)
  );
}

async function main() {
  console.log('\n=== Track-switch session test ===');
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

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trackswitch-chrome-'));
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

    await runDirection(conn, {
      label: 'Direction 1: Milestone -> Screening (same cid carried across)',
      startUrl: `${BASE}/`,
      switchUrlFn: (cid) => `${BASE}/?stage=screening&cid=${encodeURIComponent(cid)}`,
      toStage: 'screening',
    });

    await runDirection(conn, {
      label: 'Direction 2: Screening -> Milestone (same cid carried across)',
      startUrl: `${BASE}/?stage=screening`,
      switchUrlFn: (cid) => `${BASE}/?cid=${encodeURIComponent(cid)}`,
      toStage: 'milestone',
    });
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
  console.error('test_track_switch_session.js crashed:', err);
  process.exit(1);
});
