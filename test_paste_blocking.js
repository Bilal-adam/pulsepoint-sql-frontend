'use strict';

/**
 * Paste-blocking test (Aug 20, 2026 meeting — "disable LLM/AI access during
 * tests"; the only concrete, technically groundable mechanism discussed for
 * this is disabling paste in the SQL editor and chat input).
 *
 * Verifies, against real headless Chrome (real paste event dispatch, real
 * CodeMirror instance, real chat-input element) — same CDP convention as
 * test_editor_persistence.js/test_track_switch_session.js:
 *   1. Pasting into the SQL editor does NOT insert the pasted text.
 *   2. Pasting into the chat input does NOT insert the pasted text.
 *   3. A blocked paste attempt still shows the candidate a visible message
 *      (not a silently-broken paste).
 *   4. Typing still works normally in both (paste-blocking must not break
 *      genuine keystrokes).
 *
 * Requires a local Chrome/Chromium binary. Set CHROME_PATH to override the
 * default macOS location.
 *
 * Usage:  node test_paste_blocking.js
 */

const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.PASTEBLOCK_PORT || 3327);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = Number(process.env.PASTEBLOCK_CDP_PORT || 9341);

const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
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
          resolve: (v) => { clearTimeout(timer); res(v); },
          reject: (e) => { clearTimeout(timer); rej(e); },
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

function waitFor(conn, expr, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    (async function poll() {
      let val;
      try {
        val = await evalJS(conn, expr);
      } catch (_e) {
        val = false;
      }
      if (val) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(poll, intervalMs);
    })();
  });
}

// Dispatches a real ClipboardEvent('paste', { clipboardData }) at `el`, the
// same shape a genuine Ctrl+V produces, so both the editor's
// EditorView.domEventHandlers and the chat input's native listener see a
// real clipboardData.getData('text') call, not a synthesized stand-in.
function dispatchPaste(elExpr, text) {
  return `
    (function () {
      const el = ${elExpr};
      if (!el) return 'element-not-found';
      const dt = new DataTransfer();
      dt.setData('text/plain', ${JSON.stringify(text)});
      const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      return 'dispatched';
    })()
  `;
}

async function main() {
  console.log('\n=== Paste-blocking test ===');
  console.log(`    server :${PORT}, Chrome CDP :${CDP_PORT}`);

  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), MOCK_CLAUDE: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog = [];
  server.stdout.on('data', (d) => serverLog.push(d.toString()));
  server.stderr.on('data', (d) => serverLog.push(d.toString()));

  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--disable-extensions',
      `--remote-debugging-port=${CDP_PORT}`,
      '--user-data-dir=/tmp/paste-block-chrome-profile',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  try {
    await waitForServer(`${BASE}/`);
    await waitForCdp();

    const tab = await openTab(`${BASE}/`);
    const conn = await cdpConnect(tab.webSocketDebuggerUrl);
    await conn.send('Page.enable');
    await conn.send('Runtime.enable');

    // Fresh session: dismiss the identity modal so bootstrap proceeds. The
    // editor and chat-input paste listeners are both wired at module load,
    // independent of the modal/bootstrap — waiting here just matches a
    // realistic candidate flow.
    const modalReady = await waitFor(conn, `!!document.getElementById('identity-continue-btn')`, 8000);
    check('identity modal appeared', modalReady);
    await evalJS(conn, `document.getElementById('identity-continue-btn').click(); true`);
    const editorReady = await waitFor(conn, `!!(window.__pulsepointEditor && document.querySelector('#editor .cm-content'))`, 8000, 200);
    check('editor ready', editorReady);

    // -------------------------------------------------------------------
    console.log('\nTest 1: paste into the SQL editor does not insert text');
    const beforeSql = await evalJS(conn, `window.__pulsepointEditor.state.doc.toString()`);
    await evalJS(conn, dispatchPaste(`document.querySelector('#editor .cm-content')`, 'SELECT * FROM leaked_ai_answer;'));
    await new Promise((r) => setTimeout(r, 300));
    const afterSql = await evalJS(conn, `window.__pulsepointEditor.state.doc.toString()`);
    check('editor content unchanged after paste attempt', afterSql === beforeSql, `before=${JSON.stringify(beforeSql)} after=${JSON.stringify(afterSql)}`);
    check('pasted text does NOT appear anywhere in the editor', !afterSql.includes('leaked_ai_answer'));

    // -------------------------------------------------------------------
    console.log('\nTest 2: a blocked paste attempt shows a visible message');
    const outputText = await evalJS(conn, `document.getElementById('output').textContent`);
    check('output pane shows the paste-blocked notice', outputText.includes('Pasting is disabled during this assessment'), outputText);

    // -------------------------------------------------------------------
    console.log('\nTest 3: typing into the editor still works normally');
    await evalJS(conn, `
      window.__pulsepointEditor.dispatch({ changes: { from: 0, to: window.__pulsepointEditor.state.doc.length, insert: 'SELECT 1;' } });
      true
    `);
    const typedSql = await evalJS(conn, `window.__pulsepointEditor.state.doc.toString()`);
    check('programmatic edit (equivalent to typing) still applies normally', typedSql === 'SELECT 1;', typedSql);

    // -------------------------------------------------------------------
    console.log('\nTest 4: paste into the chat input does not insert text');
    const chatInputBefore = await evalJS(conn, `document.getElementById('chat-input').value`);
    await evalJS(conn, dispatchPaste(`document.getElementById('chat-input')`, 'AI generated chat answer'));
    await new Promise((r) => setTimeout(r, 200));
    const chatInputAfter = await evalJS(conn, `document.getElementById('chat-input').value`);
    check('chat input unchanged after paste attempt', chatInputAfter === chatInputBefore, `before=${JSON.stringify(chatInputBefore)} after=${JSON.stringify(chatInputAfter)}`);

    console.log('\nTest 5: chat paste-blocked notice appears as a chat bubble');
    const lastChatMsg = await evalJS(conn, `
      (function () {
        const msgs = document.querySelectorAll('#chat-history .chat-msg-notice');
        return msgs.length ? msgs[msgs.length - 1].textContent : null;
      })()
    `);
    check('chat notice bubble shown for blocked chat paste', lastChatMsg && lastChatMsg.includes('Pasting is disabled during this assessment'), lastChatMsg);

    // -------------------------------------------------------------------
    console.log('\nTest 6: typing into the chat input still works normally');
    await evalJS(conn, `
      const el = document.getElementById('chat-input');
      el.value = 'a real typed message';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      true
    `);
    const chatTyped = await evalJS(conn, `document.getElementById('chat-input').value`);
    check('typed chat input still applies normally', chatTyped === 'a real typed message', chatTyped);
  } finally {
    server.kill();
    chrome.kill();
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  if (failed !== 0) {
    console.log('--- server log tail ---');
    console.log(serverLog.join('').split('\n').slice(-40).join('\n'));
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_paste_blocking.js crashed:', err);
  process.exit(2);
});
