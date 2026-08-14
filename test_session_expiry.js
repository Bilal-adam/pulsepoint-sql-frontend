'use strict';

/**
 * 30-minute test-session timer with reload-proof, completion-aware expiry
 * (Charchit's ask, email Aug 14, 2026).
 *
 * Verifies:
 *   - sessionExpiryReason() gates /api/run, /api/grade, and /api/chat/message
 *     once a session is 30+ minutes past its createdAt anchor, or once
 *     testCompletedAt has been stamped.
 *   - createdAt is never re-stamped by a reload (a repeated read returns the
 *     same value), so the timer cannot be reset client-side.
 *   - testCompletedAt is set ONLY on a Milestone-track pass of the final
 *     ('advanced') milestone — never on a non-final pass, never on Screening.
 *   - A session-less caller (no conversation_id) is completely unaffected.
 *
 * Self-contained, same pattern as test_run_history_grounding.js: spawns its
 * own disposable server.js (MOCK_CLAUDE=true) pointed at a tiny inline mock
 * upstream. "31 minutes in the past" is constructed directly against the
 * real session store via a new MOCK_CLAUDE-only test-support route
 * (POST /api/chat/_debug/:id/patch, additive — does not touch the existing
 * GET /api/chat/_debug/:id route), not by waiting 31 real minutes.
 *
 * Run:  node test_session_expiry.js
 */

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const MOCK_PORT = Number(process.env.SE_MOCK_PORT || 4200);
const BFF_PORT = Number(process.env.SE_BFF_PORT || 3200);
const BASE = `http://127.0.0.1:${BFF_PORT}`;

const SESSION_EXPIRED_MESSAGE =
  'Your test session has ended. Please contact your recruiter if you need a new link.';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  return cond;
}

// ---------------------------------------------------------------------------
// Tiny mock upstream: /run always ok; /grade passes iff sql (lowercased)
// contains "correct" — same convention mock/upstream.js and
// test_run_history_grounding.js already use.
// ---------------------------------------------------------------------------
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch (_e) {
      /* ignore */
    }
    const sql = String(parsed.sql || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/run') {
      return res.end(JSON.stringify({ status: 'ok', columns: ['x'], rows: [[1]], error: null }));
    }
    if (req.url === '/grade') {
      const overall = sql.toLowerCase().includes('correct') ? 'pass' : 'fail';
      return res.end(JSON.stringify({ overall, error: null, final_report: {}, intermediate_diagnostic: null }));
    }
    res.end(JSON.stringify({}));
  });
});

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

async function postJson(pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
async function getJson(pathname) {
  const res = await fetch(`${BASE}${pathname}`);
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function chat(payload) {
  return postJson('/api/chat/message', payload);
}
async function run(payload) {
  return postJson('/api/run', payload);
}
async function grade(payload) {
  return postJson('/api/grade', payload);
}
async function debugSession(id) {
  return (await getJson(`/api/chat/_debug/${id}`)).data;
}
async function patchSession(id, patch) {
  return (await postJson(`/api/chat/_debug/${id}/patch`, patch)).data;
}

async function newMilestoneSession(uid) {
  const r = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: uid });
  return r.data.conversation_id;
}
async function newScreeningSession(uid, problem) {
  const r = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: uid, problem });
  return r.data.conversation_id;
}

const THIRTY_ONE_MINUTES_AGO = () => new Date(Date.now() - 31 * 60 * 1000).toISOString();
const PASS_SQL = 'SELECT user_id AS correct_col FROM vendor_table3_raw GROUP BY user_id';
const FAIL_SQL = 'SELECT user_id FROM vendor_table3_raw GROUP BY user_id';

async function main() {
  console.log('\n=== Session expiry test (30-minute timer, reload-proof, completion-aware) ===');
  console.log(`    mock upstream :${MOCK_PORT}, BFF :${BFF_PORT}\n`);

  mock.listen(MOCK_PORT, '127.0.0.1');
  await new Promise((resolve) => mock.on('listening', resolve));

  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(BFF_PORT),
      PULSEPOINT_API_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      PULSEPOINT_API_KEY: 'test-key-123',
      MOCK_CLAUDE: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog = [];
  server.stdout.on('data', (d) => serverLog.push(d.toString()));
  server.stderr.on('data', (d) => serverLog.push(d.toString()));

  try {
    await waitForServer(`${BASE}/`);

    // -------------------------------------------------------------------------
    console.log('Test 1: fresh session — /api/run proceeds normally, no expiry');
    const c1 = await newMilestoneSession('se-1');
    const r1 = await run({ sql: 'SELECT 1', conversation_id: c1 });
    check('status is ok (not expired)', r1.data.status === 'ok', JSON.stringify(r1.data));

    // -------------------------------------------------------------------------
    console.log('\nTest 2: session 31 minutes past createdAt — /api/run returns expired, no history written');
    const c2 = await newMilestoneSession('se-2');
    await patchSession(c2, { createdAt: THIRTY_ONE_MINUTES_AGO() });
    const before2 = (await debugSession(c2)).runHistory.length;
    const r2 = await run({ sql: 'SELECT 1', conversation_id: c2 });
    check('status is "expired"', r2.data.status === 'expired', JSON.stringify(r2.data));
    check('error is SESSION_EXPIRED_MESSAGE', r2.data.error === SESSION_EXPIRED_MESSAGE, r2.data.error);
    const after2 = (await debugSession(c2)).runHistory.length;
    check('runHistory unchanged (no entry pushed for an expired session)', after2 === before2, `${before2} -> ${after2}`);

    // -------------------------------------------------------------------------
    console.log('\nTest 3: same 31-minutes-past session — /api/grade returns overall "expired"');
    const g3 = await grade({ conversation_id: c2, milestone: 'basic', sql: PASS_SQL });
    check('overall is "expired"', g3.data.overall === 'expired', JSON.stringify(g3.data));
    check('error is SESSION_EXPIRED_MESSAGE', g3.data.error === SESSION_EXPIRED_MESSAGE, g3.data.error);

    // -------------------------------------------------------------------------
    console.log('\nTest 4: same 31-minutes-past session — /api/chat/message returns its expired-error shape');
    const ch4 = await chat({ stage: 'milestone', message: 'still here?', conversation_id: c2, dify_user_id: 'se-2' });
    check('error: true (not a normal bot reply)', ch4.data.error === true, JSON.stringify(ch4.data));
    check('message is SESSION_EXPIRED_MESSAGE', ch4.data.message === SESSION_EXPIRED_MESSAGE, ch4.data.message);
    check('no "answer" field present (not the normal chat shape)', !('answer' in ch4.data), JSON.stringify(ch4.data));

    // -------------------------------------------------------------------------
    console.log('\nTest 5: testCompletedAt already set, well within the 30-minute window — still expired (reason: completed)');
    const c5 = await newMilestoneSession('se-5');
    await patchSession(c5, { testCompletedAt: new Date().toISOString() });
    const r5 = await run({ sql: 'SELECT 1', conversation_id: c5 });
    check('/api/run -> expired', r5.data.status === 'expired', JSON.stringify(r5.data));
    const g5 = await grade({ conversation_id: c5, milestone: 'basic', sql: PASS_SQL });
    check('/api/grade -> overall expired', g5.data.overall === 'expired', JSON.stringify(g5.data));
    const ch5 = await chat({ stage: 'milestone', message: 'hi', conversation_id: c5, dify_user_id: 'se-5' });
    check('/api/chat/message -> error shape', ch5.data.error === true && ch5.data.message === SESSION_EXPIRED_MESSAGE, JSON.stringify(ch5.data));

    // -------------------------------------------------------------------------
    console.log('\nTest 6: reload simulation — repeated reads never re-stamp createdAt');
    const c6 = await newMilestoneSession('se-6');
    const read1 = await debugSession(c6);
    const read2 = await debugSession(c6);
    check('createdAt is byte-identical across two consecutive reads', read1.createdAt === read2.createdAt, `${read1.createdAt} vs ${read2.createdAt}`);
    check('createdAt is a non-empty string', typeof read1.createdAt === 'string' && read1.createdAt.length > 0);

    // -------------------------------------------------------------------------
    console.log('\nTest 7: no conversation_id at all (practice mode) — completely unaffected');
    const r7 = await run({ sql: 'SELECT 1' });
    check('status is ok, no expiry logic touched it', r7.data.status === 'ok', JSON.stringify(r7.data));
    check('response has no expired-shaped fields', !('expired' in r7.data), JSON.stringify(r7.data));

    // -------------------------------------------------------------------------
    console.log('\nTest 8a: Milestone track — passing the FINAL (advanced) milestone sets testCompletedAt');
    const c8a = await newMilestoneSession('se-8a');
    await grade({ conversation_id: c8a, milestone: 'basic', sql: PASS_SQL }); // basic -> intermediate
    let d8a = await debugSession(c8a);
    check('testCompletedAt still null after basic->intermediate pass', d8a.testCompletedAt === null, JSON.stringify(d8a.testCompletedAt));
    await grade({ conversation_id: c8a, milestone: 'intermediate', sql: PASS_SQL }); // intermediate -> advanced
    d8a = await debugSession(c8a);
    check('testCompletedAt still null after intermediate->advanced pass', d8a.testCompletedAt === null, JSON.stringify(d8a.testCompletedAt));
    check('currentMilestone is now "advanced"', d8a.currentMilestone === 'advanced', d8a.currentMilestone);
    await grade({ conversation_id: c8a, milestone: 'advanced', sql: PASS_SQL }); // pass the final milestone
    d8a = await debugSession(c8a);
    check('testCompletedAt IS set after passing the final (advanced) milestone', typeof d8a.testCompletedAt === 'string' && d8a.testCompletedAt.length > 0, JSON.stringify(d8a.testCompletedAt));

    console.log('\nTest 8b: Milestone track — passing a NON-final milestone leaves testCompletedAt null');
    const c8b = await newMilestoneSession('se-8b');
    await grade({ conversation_id: c8b, milestone: 'basic', sql: PASS_SQL }); // basic -> intermediate only
    const d8b = await debugSession(c8b);
    check('currentMilestone advanced to "intermediate"', d8b.currentMilestone === 'intermediate', d8b.currentMilestone);
    check('testCompletedAt stays null (non-final pass)', d8b.testCompletedAt === null, JSON.stringify(d8b.testCompletedAt));

    // -------------------------------------------------------------------------
    console.log('\nTest 9: Screening track — no code path ever sets testCompletedAt');
    const c9 = await newScreeningSession('se-9', 'A');
    // Drive several passing /api/grade calls against the screening session —
    // even though currentMilestone exists on every session's shape and would
    // reach 'advanced' after 3 passes on a Milestone session, the stage guard
    // must keep testCompletedAt null regardless.
    await grade({ conversation_id: c9, milestone: 'basic', sql: PASS_SQL });
    await grade({ conversation_id: c9, milestone: 'intermediate', sql: PASS_SQL });
    await grade({ conversation_id: c9, milestone: 'advanced', sql: PASS_SQL });
    // Also drive ordinary screening chat + Run activity for realism.
    await chat({ stage: 'screening', message: 'I would use a window function.', conversation_id: c9, dify_user_id: 'se-9' });
    await run({ sql: FAIL_SQL, conversation_id: c9 });
    const d9 = await debugSession(c9);
    check('session.stage is "screening"', d9.stage === 'screening', d9.stage);
    check('testCompletedAt stays null for the entire Screening track', d9.testCompletedAt === null, JSON.stringify(d9.testCompletedAt));
  } finally {
    server.kill();
    mock.close();
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  if (failed !== 0) {
    console.log('--- server log tail ---');
    console.log(serverLog.join('').split('\n').slice(-40).join('\n'));
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
