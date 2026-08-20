'use strict';

/**
 * Section 5d, Phase 1 — Run/execution history grounding.
 *
 * Verifies:
 *   - /api/run and /api/grade write to a bounded per-session runHistory
 *     (pushRunHistory + RUN_HISTORY_MAX), sharing ONE timeline across Run
 *     and Submit.
 *   - formatRunHistoryForPrompt() renders that history for prompt injection.
 *   - screeningFollowupSystem() and milestonePresentSystem() actually receive
 *     that rendered block (not just that the function can produce one).
 *
 * Self-contained: spawns its own disposable server.js (MOCK_CLAUDE=true)
 * pointed at a tiny inline mock upstream (no dependency on mock/upstream.js),
 * the same http.createServer pattern test_coldstart_retry.js uses.
 *
 * Session internals are read via the existing mock-only introspection route
 * (/api/chat/_debug/:id, unchanged). System-prompt content actually handed to
 * the (mocked) model is read via a NEW, separately-added mock-only route,
 * /api/chat/_debug/_mock-prompts/recent — additive, does not touch the
 * existing debug route's committed body.
 *
 * Run:  node test_run_history_grounding.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MOCK_PORT = Number(process.env.RHG_MOCK_PORT || 4041);
const BFF_PORT = Number(process.env.RHG_BFF_PORT || 3341);
const BASE = `http://127.0.0.1:${BFF_PORT}`;

// Read the real cap out of server.js instead of hardcoding it here, so this
// test can't silently drift out of sync with it again.
const SERVER_SRC = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const RUN_HISTORY_MAX = Number(
  (SERVER_SRC.match(/const RUN_HISTORY_MAX = (\d+);/) || [])[1]
);
if (!Number.isInteger(RUN_HISTORY_MAX) || RUN_HISTORY_MAX < 1) {
  throw new Error('Could not read RUN_HISTORY_MAX out of server.js');
}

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
// Tiny scriptable mock upstream: /run + /grade.
//   /run   -> query_error (with a fixed, recognizable error) when the sql
//             contains the marker 'TRIGGER_QUERY_ERROR'; otherwise ok.
//   /grade -> pass iff sql (lowercased) contains "correct" (mirrors the
//             convention already used by mock/upstream.js).
// ---------------------------------------------------------------------------
const QUERY_ERROR_MARKER = 'TRIGGER_QUERY_ERROR';
const QUERY_ERROR_TEXT = 'column "bogus_col_xyz" does not exist';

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
      if (sql.includes(QUERY_ERROR_MARKER)) {
        return res.end(
          JSON.stringify({ status: 'query_error', columns: [], rows: [], error: QUERY_ERROR_TEXT })
        );
      }
      return res.end(
        JSON.stringify({ status: 'ok', columns: ['x'], rows: [[1]], error: null })
      );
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
async function recentMockPrompts(limit = 20) {
  return (await getJson(`/api/chat/_debug/_mock-prompts/recent?limit=${limit}`)).data.prompts;
}

async function newMilestoneSession(uid) {
  const r = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: uid });
  return r.data.conversation_id;
}
async function newScreeningSession(uid, problem) {
  const r = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: uid, problem });
  return r.data.conversation_id;
}

// ---------------------------------------------------------------------------
// Unit-level access to formatRunHistoryForPrompt(), extracted straight from
// server.js source text (same technique test_schema_and_dialect.js uses for
// screeningFirstTurnSystem/milestonePresentSystem) so cases 5-6 don't depend
// on the live server at all.
// ---------------------------------------------------------------------------
function extractFunction(source, name, preamble = '') {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found in server.js`);
  const end = source.indexOf('\n}\n', start);
  if (end === -1) throw new Error(`could not find end of ${name}`);
  const bodyText = source.slice(start, end + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`${preamble}\n${bodyText}\nreturn ${name};`)();
}

async function main() {
  console.log('\n=== Run/Submit history grounding test (Section 5d Phase 1) ===');
  console.log(`    mock upstream :${MOCK_PORT}, BFF :${BFF_PORT}\n`);

  // ===========================================================================
  // Cases 5-6: formatRunHistoryForPrompt() unit-tested directly from source.
  // ===========================================================================
  console.log('Test 5: formatRunHistoryForPrompt() returns "" for empty runHistory');
  const serverSource = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const formatRunHistoryForPrompt = extractFunction(serverSource, 'formatRunHistoryForPrompt');
  const emptyResult = formatRunHistoryForPrompt({ runHistory: [] });
  check('empty runHistory -> exactly ""', emptyResult === '', JSON.stringify(emptyResult));
  const missingResult = formatRunHistoryForPrompt({});
  check('missing runHistory -> exactly "" (guarded)', missingResult === '', JSON.stringify(missingResult));

  console.log('\nTest 6: formatRunHistoryForPrompt() includes actual sql/error, oldest-first');
  const sampleSession = {
    runHistory: [
      { source: 'run', sql: 'SELECT foo FROM bar', status: 'query_error', error: 'column "foo" does not exist', timestamp: '2026-08-01T00:00:00.000Z' },
      { source: 'submit', sql: 'SELECT id FROM regions', status: 'fail', error: null, timestamp: '2026-08-01T00:01:00.000Z' },
    ],
  };
  const rendered = formatRunHistoryForPrompt(sampleSession);
  check('non-empty render for 2 entries', typeof rendered === 'string' && rendered.length > 0);
  const idxFirst = rendered.indexOf('SELECT foo FROM bar');
  const idxSecond = rendered.indexOf('SELECT id FROM regions');
  check('first (oldest) entry sql present', idxFirst !== -1, rendered);
  check('second (newest) entry sql present', idxSecond !== -1, rendered);
  check('oldest-first ordering (first entry appears before second)', idxFirst !== -1 && idxSecond !== -1 && idxFirst < idxSecond);
  check('first entry error text present', rendered.includes('column "foo" does not exist'));
  check('first entry labeled [Run]', rendered.includes('[Run] sql: SELECT foo FROM bar'), rendered);
  check('second entry labeled [Submit]', rendered.includes('[Submit] sql: SELECT id FROM regions'), rendered);
  check('second entry (no error) shows status instead', rendered.includes('-> status: fail'), rendered);

  // ===========================================================================
  // Live server for cases 1-4, 7-8.
  // ===========================================================================
  await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));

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
    console.log('\nTest 1: /api/run with NO conversation_id — response shape unchanged (purely additive)');
    const r1 = await run({ sql: 'SELECT 1' });
    check('status 200', r1.status === 200, `status=${r1.status}`);
    const r1Keys = Object.keys(r1.data || {}).sort();
    check(
      'response has exactly the pre-existing keys (status, columns, rows, error)',
      JSON.stringify(r1Keys) === JSON.stringify(['columns', 'error', 'rows', 'status']),
      JSON.stringify(r1Keys)
    );
    check('no runHistory-shaped field leaked into the client response', !('runHistory' in (r1.data || {})));

    // -------------------------------------------------------------------------
    console.log('\nTest 2: /api/run WITH conversation_id — exactly one runHistory entry recorded');
    const c2 = await newMilestoneSession('rhg-2');
    const before2 = (await debugSession(c2)).runHistory.length;
    check('runHistory starts empty', before2 === 0, `before2=${before2}`);
    const runSql2 = `SELECT 2 -- ${QUERY_ERROR_MARKER}`;
    const r2 = await run({ sql: runSql2, conversation_id: c2 });
    check('upstream reported query_error (sanity)', r2.data.status === 'query_error', JSON.stringify(r2.data));
    const d2 = await debugSession(c2);
    check('runHistory now has exactly 1 entry', d2.runHistory.length === 1, `len=${d2.runHistory.length}`);
    const entry2 = d2.runHistory[0];
    check('entry.source === "run"', entry2.source === 'run');
    check('entry.sql matches (untouched, under truncation cap)', entry2.sql === runSql2, entry2.sql);
    check('entry.status matches upstream ("query_error")', entry2.status === 'query_error', entry2.status);
    check('entry.error matches upstream error text', entry2.error === QUERY_ERROR_TEXT, entry2.error);

    // -------------------------------------------------------------------------
    console.log(
      `\nTest 3: ${RUN_HISTORY_MAX + 1} consecutive /api/run calls cap runHistory at RUN_HISTORY_MAX (${RUN_HISTORY_MAX}), oldest dropped`
    );
    const c3 = await newMilestoneSession('rhg-3');
    for (let n = 1; n <= RUN_HISTORY_MAX + 1; n += 1) {
      await run({ sql: `SELECT ${n} AS call_number`, conversation_id: c3 });
    }
    const d3 = await debugSession(c3);
    check(
      `runHistory length is exactly ${RUN_HISTORY_MAX}`,
      d3.runHistory.length === RUN_HISTORY_MAX,
      `len=${d3.runHistory.length}`
    );
    const survivingCalls = d3.runHistory.map((h) => {
      const m = h.sql.match(/SELECT (\d+) AS call_number/);
      return m ? Number(m[1]) : null;
    });
    const expectedSurviving = Array.from({ length: RUN_HISTORY_MAX }, (_, i) => i + 2);
    check(
      `surviving entries are calls 2-${RUN_HISTORY_MAX + 1} (not 1-${RUN_HISTORY_MAX}), oldest dropped first`,
      JSON.stringify(survivingCalls) === JSON.stringify(expectedSurviving),
      JSON.stringify(survivingCalls)
    );

    // -------------------------------------------------------------------------
    console.log('\nTest 4: /api/grade appends a "submit" entry to the SAME runHistory timeline as Run');
    const c4 = await newMilestoneSession('rhg-4');
    const runSql4 = 'SELECT 4 AS from_run';
    await run({ sql: runSql4, conversation_id: c4 });
    const gradeSql4 = 'SELECT user_id FROM vendor_table3_raw GROUP BY user_id'; // >=20 chars, no "correct" -> fail
    const g4 = await grade({ conversation_id: c4, milestone: 'basic', sql: gradeSql4 });
    check('grade call succeeded', g4.status === 200, JSON.stringify(g4.data));
    const d4 = await debugSession(c4);
    check('runHistory has exactly 2 entries (one run + one submit)', d4.runHistory.length === 2, `len=${d4.runHistory.length}`);
    check('entry 0 is the earlier Run', d4.runHistory[0].source === 'run' && d4.runHistory[0].sql === runSql4);
    check('entry 1 is the Submit, sharing the SAME array', d4.runHistory[1].source === 'submit' && d4.runHistory[1].sql === gradeSql4);
    check('submit entry status matches grade overall ("fail")', d4.runHistory[1].status === 'fail', d4.runHistory[1].status);

    // -------------------------------------------------------------------------
    console.log('\nTest 7: screening follow-up turn — the ACTUAL system prompt sent to the model contains');
    console.log('         the real query_error text from runHistory (confirms B2/B4 wiring, not just the function)');
    const c7 = await newScreeningSession('rhg-7', 'A');
    const runSql7 = `SELECT foo FROM transactions -- ${QUERY_ERROR_MARKER}`;
    await run({ sql: runSql7, conversation_id: c7 });
    // Second chat turn — candidate does NOT mention the error themselves.
    await chat({
      stage: 'screening',
      message: 'I would use a window function partitioned by customer_id.',
      conversation_id: c7,
      dify_user_id: 'rhg-7',
    });
    const prompts7 = await recentMockPrompts(30);
    const followupMarker = 'You have a small curated library of known concepts';
    const matched7 = [...prompts7].reverse().find((p) => p.includes(followupMarker));
    check('a screeningFollowupSystem prompt was captured', Boolean(matched7));
    check(
      'that prompt contains the actual query_error text from runHistory',
      Boolean(matched7 && matched7.includes(QUERY_ERROR_TEXT)),
      matched7 ? matched7.slice(0, 200) + '…' : '(none)'
    );
    check(
      'that prompt contains the actual sql from runHistory',
      Boolean(matched7 && matched7.includes(runSql7)),
    );

    // -------------------------------------------------------------------------
    console.log('\nTest 8: milestone track — the presentText call\'s system prompt also carries run history');
    const c8 = await newMilestoneSession('rhg-8');
    const runSql8 = `SELECT bar FROM vendor_table3_raw -- ${QUERY_ERROR_MARKER}`;
    await run({ sql: runSql8, conversation_id: c8 });
    await chat({ stage: 'milestone', message: 'Here is my approach.', conversation_id: c8, dify_user_id: 'rhg-8' });
    const prompts8 = await recentMockPrompts(30);
    const presentMarker = 'This is a multi-part problem with three difficulty milestones';
    const matched8 = [...prompts8].reverse().find((p) => p.includes(presentMarker));
    check('a milestonePresentSystem prompt was captured', Boolean(matched8));
    check(
      'that prompt contains the actual query_error text from runHistory',
      Boolean(matched8 && matched8.includes(QUERY_ERROR_TEXT)),
      matched8 ? matched8.slice(0, 200) + '…' : '(none)'
    );
    check(
      'that prompt contains the actual sql from runHistory',
      Boolean(matched8 && matched8.includes(runSql8)),
    );

    // -------------------------------------------------------------------------
    console.log('\nTest 9: node --check server.js / src/main.js — both clean');
    // (src/main.js is an ES module built via esbuild — package.json has
    // "type": "commonjs", so plain `node --check` misidentifies it as CJS
    // regardless of these changes; --input-type=module is the correct,
    // syntax-only check here. This is pre-existing and unrelated to Section 5d.)
    const { execFileSync } = require('child_process');
    let serverCheckOk = true;
    let serverCheckErr = '';
    try {
      execFileSync(process.execPath, ['--check', path.join(__dirname, 'server.js')], { stdio: 'pipe' });
    } catch (e) {
      serverCheckOk = false;
      serverCheckErr = e.stderr ? e.stderr.toString() : String(e);
    }
    check('node --check server.js is clean', serverCheckOk, serverCheckErr);

    let mainCheckOk = true;
    let mainCheckErr = '';
    try {
      execFileSync(process.execPath, ['--input-type=module', '--check'], {
        input: fs.readFileSync(path.join(__dirname, 'src', 'main.js')),
        stdio: 'pipe',
      });
    } catch (e) {
      mainCheckOk = false;
      mainCheckErr = e.stderr ? e.stderr.toString() : String(e);
    }
    check('node --check src/main.js (as ESM) is clean', mainCheckOk, mainCheckErr);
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
