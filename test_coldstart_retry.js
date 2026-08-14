'use strict';

/**
 * Cold-start retry test for forwardToUpstream().
 *
 * The execution service runs on Render's free tier and sleeps when idle. While
 * it wakes, Render answers with a placeholder HTML page instead of the
 * service's JSON. forwardToUpstream() treats a non-JSON response as a
 * cold-start signal and retries on a 5s / 8s / 12s / 15s schedule (5 attempts,
 * 40s of total waiting) before giving up with a friendly message.
 *
 * This suite is self-contained: it starts its own scriptable mock upstream and
 * its own server.js child process, then drives them over HTTP. It does not
 * touch the real execution service and needs no API key.
 *
 * Because it asserts on real elapsed wall-clock, it takes ~110s to run
 * (adds a 429 recovery + 429 exhaustion case, each mirroring the existing
 * 502/503/504 cases' ~13s / ~40s waits, plus an instant genuine-JSON-429
 * passthrough case).
 *
 * Usage:  node test_coldstart_retry.js
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

const MOCK_PORT = Number(process.env.COLDSTART_MOCK_PORT || 4100);
const BFF_PORT = Number(process.env.COLDSTART_BFF_PORT || 3100);
const BASE = `http://127.0.0.1:${BFF_PORT}`;

// Render's placeholder page while a free-tier service wakes.
const PLACEHOLDER_HTML =
  '<!DOCTYPE html><html><head><title>Service Unavailable</title></head>' +
  '<body><h1>This service is starting up.</h1></body></html>';

const REAL_JSON = {
  status: 'ok',
  columns: ['id', 'name'],
  rows: [[1, 'North']],
  error: null,
};

const COLD_START_MESSAGE =
  'The grading service is still starting up. Please wait a moment and try again.';

const UPSTREAM_ERROR_MESSAGE =
  'The grading service returned an unexpected response. Please try again.';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

// Elapsed-time assertion with a tolerance band, since real timers drift.
function checkElapsed(name, elapsedMs, expectedMs, toleranceMs) {
  const lo = expectedMs - toleranceMs;
  const hi = expectedMs + toleranceMs;
  const ok = elapsedMs >= lo && elapsedMs <= hi;
  return check(
    name,
    ok,
    `${(elapsedMs / 1000).toFixed(2)}s (expected ~${(expectedMs / 1000).toFixed(0)}s, ` +
      `band ${(lo / 1000).toFixed(1)}–${(hi / 1000).toFixed(1)}s)`
  );
}

// ---------------------------------------------------------------------------
// Scriptable mock upstream. `badFor` responses use { badStatus, badBody },
// every response after that is real JSON. Counts attempts so we can assert on
// them. Defaults reproduce Render's cold-start placeholder: 503 + HTML.
// ---------------------------------------------------------------------------
let badFor = 0;
let badStatus = 503;
let badBody = PLACEHOLDER_HTML;
let badContentType = 'text/html';
let attempts = 0;

const mock = http.createServer((req, res) => {
  // Drain the request body so the socket closes cleanly.
  req.resume();
  req.on('end', () => {
    attempts += 1;
    if (attempts <= badFor) {
      res.writeHead(badStatus, { 'Content-Type': badContentType });
      res.end(badBody);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(REAL_JSON));
  });
});

function resetMock(badResponses, opts = {}) {
  badFor = badResponses;
  badStatus = opts.status !== undefined ? opts.status : 503;
  badBody = opts.body !== undefined ? opts.body : PLACEHOLDER_HTML;
  badContentType = opts.contentType !== undefined ? opts.contentType : 'text/html';
  attempts = 0;
}

async function runSql() {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: 'SELECT id, name FROM regions LIMIT 1' }),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, elapsed: Date.now() - started };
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

async function main() {
  console.log('\n=== Cold-start retry test ===');
  console.log(`    mock upstream :${MOCK_PORT}, BFF :${BFF_PORT}`);
  console.log('    retry schedule: 5s / 8s / 12s / 15s across 5 attempts (40s total wait)\n');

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

    // -----------------------------------------------------------------------
    // Test 1: HTML on attempts 1-2, valid JSON on attempt 3.
    // Waits incurred: 5s + 8s = 13s.
    // -----------------------------------------------------------------------
    console.log('Test 1: HTML on attempts 1-2, JSON on attempt 3 (expect recovery, ~13s)');
    resetMock(2);
    const t1 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t1.data)}`);
    check('made exactly 3 upstream attempts', attempts === 3, `${attempts} attempts`);
    check('returned the REAL upstream JSON, not an error', t1.data && t1.data.status === 'ok', JSON.stringify(t1.data && t1.data.status));
    check(
      'real payload survived the retries intact',
      t1.data && JSON.stringify(t1.data.columns) === JSON.stringify(REAL_JSON.columns) &&
        JSON.stringify(t1.data.rows) === JSON.stringify(REAL_JSON.rows),
      JSON.stringify(t1.data && t1.data.rows)
    );
    checkElapsed('elapsed ~13s (5s + 8s waits)', t1.elapsed, 13000, 2500);

    // -----------------------------------------------------------------------
    // Test 2: HTML on every attempt. All 4 attempts exhausted.
    // Waits incurred: 5s + 8s + 12s + 15s = 40s.
    // -----------------------------------------------------------------------
    console.log('\nTest 2: HTML on every attempt (expect friendly message, ~40s)');
    resetMock(Number.MAX_SAFE_INTEGER);
    const t2 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t2.data)}`);
    check('made exactly 5 upstream attempts', attempts === 5, `${attempts} attempts`);
    check(
      'returned the friendly cold-start message',
      t2.data && t2.data.error === COLD_START_MESSAGE,
      JSON.stringify(t2.data && t2.data.error)
    );
    check(
      'response contains NO raw HTML',
      t2.data && !JSON.stringify(t2.data).toLowerCase().includes('<html') &&
        !JSON.stringify(t2.data).toLowerCase().includes('doctype'),
      JSON.stringify(t2.data).slice(0, 120)
    );
    checkElapsed('elapsed ~40s (5s + 8s + 12s + 15s waits)', t2.elapsed, 40000, 4000);

    // -----------------------------------------------------------------------
    // Test 3: valid JSON on the first attempt — fast path must be untouched.
    // -----------------------------------------------------------------------
    console.log('\nTest 3: JSON on attempt 1 (expect no retry delay)');
    resetMock(0);
    const t3 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t3.data)}`);
    check('made exactly 1 upstream attempt', attempts === 1, `${attempts} attempts`);
    check('returned the real JSON', t3.data && t3.data.status === 'ok', JSON.stringify(t3.data && t3.data.status));
    check('no retry delay incurred', t3.elapsed < 1500, `${t3.elapsed}ms`);

    // -----------------------------------------------------------------------
    // Test 4: non-JSON 500 with a body is a REAL server error, not a cold
    // start. The service is awake and its handler crashed, so retrying would
    // just add 20s and then misreport the cause. Must fail fast.
    //
    // This is exactly the shape of the live run_query.py:263 crash, which
    // returns a plain-text "Internal Server Error" body.
    // -----------------------------------------------------------------------
    console.log('\nTest 4: 500 + plain-text body (expect fail-fast, no retry)');
    resetMock(Number.MAX_SAFE_INTEGER, {
      status: 500,
      body: 'Internal Server Error',
      contentType: 'text/plain',
    });
    const t4 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t4.data)}`);
    check('made exactly 1 upstream attempt (no retries)', attempts === 1, `${attempts} attempts`);
    check('no retry delay incurred', t4.elapsed < 1500, `${t4.elapsed}ms`);
    check(
      'did NOT return the cold-start message',
      t4.data && t4.data.error !== COLD_START_MESSAGE,
      JSON.stringify(t4.data && t4.data.error)
    );
    check(
      'surfaced the upstream-error message immediately',
      t4.data && t4.data.error === UPSTREAM_ERROR_MESSAGE,
      JSON.stringify(t4.data && t4.data.error)
    );
    check(
      'classified as query_error for the client',
      t4.data && t4.data.status === 'query_error',
      JSON.stringify(t4.data && t4.data.status)
    );
    check(
      'raw upstream body not leaked to the client',
      t4.data && !JSON.stringify(t4.data).includes('Internal Server Error'),
      JSON.stringify(t4.data)
    );

    // -----------------------------------------------------------------------
    // Test 5: retries are visible in the server log (Render cold-start signal).
    // -----------------------------------------------------------------------
    console.log('\nTest 5: retries logged server-side');
    const log = serverLog.join('');
    const retryLines = (log.match(/probable cold start; retrying in/g) || []).length;
    const gaveUpLines = (log.match(/still non-JSON after 5 attempts/g) || []).length;
    const recoveredLines = (log.match(/recovered on attempt/g) || []).length;
    const failFastLines = (log.match(/real upstream error, not a cold start; failing fast/g) || []).length;
    console.log(
      `  retry lines: ${retryLines}, give-up: ${gaveUpLines}, recovery: ${recoveredLines}, fail-fast: ${failFastLines}`
    );
    // Test 1 recovers on attempt 3 → 2 retry lines (attempts 1-2 failed).
    // Test 2 exhausts all 5 attempts → 4 retry lines (attempts 1-4 failed;
    // attempt 5 is the final one, no further delay logged after it).
    check('each retry was logged (2 from Test 1 + 4 from Test 2)', retryLines === 6, `${retryLines} lines`);
    check('give-up was logged once', gaveUpLines === 1, `${gaveUpLines} lines`);
    check('recovery was logged once (Test 1)', recoveredLines === 1, `${recoveredLines} lines`);
    check('fail-fast was logged once (Test 4)', failFastLines === 1, `${failFastLines} lines`);
    check(
      'fail-fast log retains the raw body for diagnosis',
      log.includes('Body: Internal Server Error'),
      'server-side detail present'
    );

    // -----------------------------------------------------------------------
    // Test 6: 429 (non-JSON placeholder) on attempts 1-2, valid JSON on
    // attempt 3 — mirrors Test 1, but for Render's platform-level 429 signal
    // instead of 502/503/504. Confirmed via live Render logs (Aug 14, 2026)
    // that a free-tier service asleep/waking can answer with a 429 before its
    // own app has started logging anything.
    // Waits incurred: 5s + 8s = 13s.
    // -----------------------------------------------------------------------
    console.log('\nTest 6: 429 + HTML on attempts 1-2, JSON on attempt 3 (expect recovery, ~13s)');
    resetMock(2, { status: 429, body: PLACEHOLDER_HTML, contentType: 'text/html' });
    const t6 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t6.data)}`);
    check('made exactly 3 upstream attempts', attempts === 3, `${attempts} attempts`);
    check('returned the REAL upstream JSON, not an error', t6.data && t6.data.status === 'ok', JSON.stringify(t6.data && t6.data.status));
    check(
      'real payload survived the retries intact',
      t6.data && JSON.stringify(t6.data.columns) === JSON.stringify(REAL_JSON.columns) &&
        JSON.stringify(t6.data.rows) === JSON.stringify(REAL_JSON.rows),
      JSON.stringify(t6.data && t6.data.rows)
    );
    checkElapsed('elapsed ~13s (5s + 8s waits)', t6.elapsed, 13000, 2500);

    // -----------------------------------------------------------------------
    // Test 7: 429 (non-JSON placeholder) on every attempt — all 4 retries
    // exhausted, same as the 502/503/504 exhaustion case (Test 2).
    // Waits incurred: 5s + 8s + 12s + 15s = 40s.
    // -----------------------------------------------------------------------
    console.log('\nTest 7: 429 + HTML on every attempt (expect friendly message, ~40s)');
    resetMock(Number.MAX_SAFE_INTEGER, { status: 429, body: PLACEHOLDER_HTML, contentType: 'text/html' });
    const t7 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t7.data)}`);
    check('made exactly 5 upstream attempts', attempts === 5, `${attempts} attempts`);
    check(
      'returned the friendly cold-start message',
      t7.data && t7.data.error === COLD_START_MESSAGE,
      JSON.stringify(t7.data && t7.data.error)
    );
    check(
      'response contains NO raw HTML',
      t7.data && !JSON.stringify(t7.data).toLowerCase().includes('<html') &&
        !JSON.stringify(t7.data).toLowerCase().includes('doctype'),
      JSON.stringify(t7.data).slice(0, 120)
    );
    checkElapsed('elapsed ~40s (5s + 8s + 12s + 15s waits)', t7.elapsed, 40000, 4000);

    // -----------------------------------------------------------------------
    // Test 8: a GENUINE, parseable JSON body with status 429 — a real
    // rate-limit response, not Render's placeholder page. forwardToUpstream()
    // only consults COLD_START_RETRY_STATUSES in the non-JSON-body branch, so
    // this must pass straight through on the first attempt, untouched — never
    // blanket-retried just because the status happens to be 429.
    // -----------------------------------------------------------------------
    console.log('\nTest 8: genuine JSON body with status 429 (expect immediate passthrough, no retry)');
    const JSON_429_BODY = {
      status: 'query_error',
      columns: [],
      rows: [],
      error: 'Rate limited by upstream — genuine JSON body, not a placeholder.',
    };
    resetMock(Number.MAX_SAFE_INTEGER, {
      status: 429,
      body: JSON.stringify(JSON_429_BODY),
      contentType: 'application/json',
    });
    const t8 = await runSql();
    console.log(`  upstream attempts made: ${attempts}`);
    console.log(`  response: ${JSON.stringify(t8.data)}`);
    check('made exactly 1 upstream attempt (no retries)', attempts === 1, `${attempts} attempts`);
    check('no retry delay incurred', t8.elapsed < 1500, `${t8.elapsed}ms`);
    check('HTTP status 429 forwarded through unchanged', t8.status === 429, `status=${t8.status}`);
    check(
      'did NOT return the cold-start message',
      t8.data && t8.data.error !== COLD_START_MESSAGE,
      JSON.stringify(t8.data && t8.data.error)
    );
    check(
      'did NOT return the generic upstream-error message',
      t8.data && t8.data.error !== UPSTREAM_ERROR_MESSAGE,
      JSON.stringify(t8.data && t8.data.error)
    );
    check(
      'genuine JSON body passed through verbatim',
      t8.data && t8.data.error === JSON_429_BODY.error,
      JSON.stringify(t8.data)
    );
  } finally {
    server.kill();
    await new Promise((resolve) => mock.close(resolve));
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_coldstart_retry.js crashed:', err);
  process.exit(1);
});
