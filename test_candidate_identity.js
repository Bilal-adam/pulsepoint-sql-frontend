'use strict';

/**
 * Candidate identity capture test (Charchit's QA doc, Section 3, bullet 1).
 *
 * Covers:
 *   1. Fresh session (no ?cid=) shows the identity modal on load.
 *   2. Filling name+email and clicking Continue hides the modal, proceeds
 *      to bootstrap, and the values are persisted server-side.
 *   3. Leaving both fields blank and clicking Continue still proceeds
 *      (fields are optional, never blocking).
 *   4. A rehydrated session (?cid= already present) never shows the modal.
 *   5. GET /api/session/:conversation_id/integrity-summary surfaces the
 *      captured identity for reviewers.
 *   6. Values are trimmed and length-capped server-side.
 *
 * Requires a local Chrome/Chromium binary. Set CHROME_PATH to override the
 * default macOS location.
 *
 * Usage:  node test_candidate_identity.js
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const PORT = Number(process.env.IDENTITY_PORT || 3317);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = Number(process.env.IDENTITY_CDP_PORT || 9339);

const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// The integrity-summary endpoint now requires the shared reviewer/admin
// secret (see server.js requireAdminAuth()) — this test spawns its own
// server, so it sets and sends a throwaway one, same pattern as
// test_ip_device_tracking.js / test_otp_flow.js.
const TEST_ADMIN_SECRET = 'test-admin-secret-candidate-identity-throwaway';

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
    // best-effort cleanup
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

async function waitFor(conn, expr, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await evalJS(conn, expr).catch(() => false);
    if (ok) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const BOOTSTRAP_READY_EXPR = `(function () {
  var cid = new URLSearchParams(location.search).get('cid');
  return document.readyState === 'complete' &&
    !!cid &&
    document.querySelectorAll('.chat-msg-bot').length >= 1;
})()`;

const MODAL_VISIBLE_EXPR = `(function () {
  var el = document.getElementById('identity-modal-backdrop');
  return !!el && el.classList.contains('visible');
})()`;

async function loadAndWaitForModalOrBootstrap(conn, url, { expectModal }) {
  await navigate(conn, url);
  if (expectModal) {
    const shown = await waitFor(conn, MODAL_VISIBLE_EXPR, 8000);
    return shown;
  }
  const ready = await waitFor(conn, BOOTSTRAP_READY_EXPR, 8000);
  return ready;
}

async function fillIdentityAndContinue(conn, name, email) {
  const expr = `(function () {
    var nameEl = document.getElementById('identity-name-input');
    var emailEl = document.getElementById('identity-email-input');
    if (nameEl) { nameEl.value = ${JSON.stringify(name)}; nameEl.dispatchEvent(new Event('input', { bubbles: true })); }
    if (emailEl) { emailEl.value = ${JSON.stringify(email)}; emailEl.dispatchEvent(new Event('input', { bubbles: true })); }
    document.getElementById('identity-continue-btn').click();
    return true;
  })()`;
  return evalJS(conn, expr);
}

async function getCid(conn) {
  return evalJS(conn, `new URLSearchParams(location.search).get('cid')`);
}

async function main() {
  console.log('\n=== Candidate identity capture test ===');
  console.log(`    server :${PORT}, Chrome CDP :${CDP_PORT}`);

  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      MOCK_CLAUDE: 'true',
      ADMIN_SECRET: TEST_ADMIN_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog = [];
  server.stdout.on('data', (d) => serverLog.push(d.toString()));
  server.stderr.on('data', (d) => serverLog.push(d.toString()));

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-chrome-'));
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

    // Test 1: fresh session shows the modal.
    console.log('\nTest 1: fresh session shows the identity modal');
    const shown1 = await loadAndWaitForModalOrBootstrap(conn, `${BASE}/`, { expectModal: true });
    check('identity modal became visible on a fresh load', shown1);

    // Test 2: filling both fields and continuing proceeds + persists.
    console.log('\nTest 2: fill name+email, Continue proceeds and persists');
    await fillIdentityAndContinue(conn, '  Jane Candidate  ', 'jane@example.com');
    const ready2 = await waitFor(conn, BOOTSTRAP_READY_EXPR, 8000);
    check('bootstrap proceeded after Continue', ready2);
    const cid2 = await getCid(conn);
    check('a cid was assigned', typeof cid2 === 'string' && cid2.length > 0, cid2);

    const sessionRes2 = await fetch(`${BASE}/api/session/${encodeURIComponent(cid2)}`);
    const sessionData2 = await sessionRes2.json();
    check(
      'candidateName persisted, trimmed',
      sessionData2 && sessionData2.candidateName === 'Jane Candidate',
      JSON.stringify(sessionData2 && sessionData2.candidateName)
    );
    check(
      'candidateEmail persisted',
      sessionData2 && sessionData2.candidateEmail === 'jane@example.com',
      JSON.stringify(sessionData2 && sessionData2.candidateEmail)
    );

    const summaryRes2 = await fetch(`${BASE}/api/session/${encodeURIComponent(cid2)}/integrity-summary`, {
      headers: { 'x-admin-secret': TEST_ADMIN_SECRET },
    });
    const summaryData2 = await summaryRes2.json();
    check(
      'integrity-summary surfaces candidate_name',
      summaryData2 && summaryData2.candidate_name === 'Jane Candidate',
      JSON.stringify(summaryData2 && summaryData2.candidate_name)
    );
    check(
      'integrity-summary surfaces candidate_email',
      summaryData2 && summaryData2.candidate_email === 'jane@example.com',
      JSON.stringify(summaryData2 && summaryData2.candidate_email)
    );

    // Test 3: blank fields still proceed (optional, non-blocking).
    console.log('\nTest 3: blank fields still proceed');
    await loadAndWaitForModalOrBootstrap(conn, `${BASE}/`, { expectModal: true });
    await fillIdentityAndContinue(conn, '', '');
    const ready3 = await waitFor(conn, BOOTSTRAP_READY_EXPR, 8000);
    check('bootstrap proceeded with both fields blank', ready3);
    const cid3 = await getCid(conn);
    const sessionRes3 = await fetch(`${BASE}/api/session/${encodeURIComponent(cid3)}`);
    const sessionData3 = await sessionRes3.json();
    check(
      'candidateName is null when left blank',
      sessionData3 && sessionData3.candidateName === null,
      JSON.stringify(sessionData3 && sessionData3.candidateName)
    );

    // Test 4: rehydrated session (?cid= present) never shows the modal.
    console.log('\nTest 4: rehydrated session never shows the modal');
    await navigate(conn, `${BASE}/?cid=${encodeURIComponent(cid2)}`);
    const ready4 = await waitFor(conn, BOOTSTRAP_READY_EXPR, 8000);
    check('rehydrated session bootstrapped', ready4);
    const modalShown4 = await evalJS(conn, MODAL_VISIBLE_EXPR);
    check('identity modal was NOT shown on a rehydrated session', modalShown4 === false, modalShown4);

    // Test 5: server-side length cap.
    console.log('\nTest 5: server-side length cap on identity fields');
    const longName = 'X'.repeat(500);
    const capRes = await fetch(`${BASE}/api/session/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage: 'milestone', candidateName: longName, candidateEmail: '' }),
    });
    const capData = await capRes.json();
    const capSessionRes = await fetch(`${BASE}/api/session/${encodeURIComponent(capData.conversation_id)}`);
    const capSessionData = await capSessionRes.json();
    check(
      'candidateName truncated to 200 chars',
      capSessionData && capSessionData.candidateName && capSessionData.candidateName.length === 200,
      capSessionData && capSessionData.candidateName && capSessionData.candidateName.length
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
  console.error('test_candidate_identity.js crashed:', err);
  process.exit(1);
});
