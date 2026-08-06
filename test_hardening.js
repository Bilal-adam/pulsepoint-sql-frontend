'use strict';

/**
 * Hardening verification for the reachability pass:
 *   - per-IP rate limiting on /api/run and /api/grade
 *   - SQL length cap (MAX_SQL_LENGTH) on both routes, rejected BEFORE any
 *     upstream call is made
 *   - execution-service request-size limit (413) and /health exemption
 *
 * This does NOT touch grading logic, AI-use detection, chat/interview logic,
 * or any existing baseline behavior.
 *
 * Usage:
 *   BASE=http://127.0.0.1:3000 EXEC=http://127.0.0.1:8000 \
 *   PULSEPOINT_API_KEY=<key> node test_hardening.js
 *
 * The BFF under test must be started with a per-IP limit of 30/min (the
 * default) and MAX_SQL_LENGTH of 10000 (the default).
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const EXEC = process.env.EXEC || 'http://127.0.0.1:8000';
const EXEC_KEY = process.env.PULSEPOINT_API_KEY || '';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

async function post(path, payload) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data;
  try {
    data = await res.json();
  } catch (_e) {
    data = null;
  }
  return { status: res.status, data };
}

// Short, valid SQL well under every limit.
const SHORT_SQL = 'SELECT user_id FROM vendor_table3_raw LIMIT 1';

// -----------------------------------------------------------------------
// Test A: per-IP rate limit — 31 rapid /api/run calls in under 60s.
// First 30 must be allowed through; the 31st must be rejected by the limiter.
// -----------------------------------------------------------------------
async function testRateLimit() {
  console.log('\nTest A: 31 rapid /api/run requests from one client (<60s)');

  const results = [];
  const started = Date.now();
  for (let i = 1; i <= 31; i += 1) {
    // Sequential on purpose so the ordinal of the rejection is unambiguous.
    results.push(await post('/api/run', { sql: SHORT_SQL }));
  }
  const elapsed = (Date.now() - started) / 1000;

  const firstThirty = results.slice(0, 30);
  const thirtyFirst = results[30];

  const allowedCount = firstThirty.filter((r) => r.status !== 429).length;
  const limited = results.filter((r) => r.status === 429).length;

  check(
    'all 31 requests were sent inside the 60s window',
    elapsed < 60,
    `${elapsed.toFixed(2)}s`
  );
  check(
    'first 30 requests were NOT rate-limited',
    allowedCount === 30,
    `${allowedCount}/30 allowed, statuses ${[...new Set(firstThirty.map((r) => r.status))].join(',')}`
  );
  check('31st request was rejected with 429', thirtyFirst.status === 429, `status ${thirtyFirst.status}`);
  check(
    '31st carries the per-IP limiter message',
    thirtyFirst.data && thirtyFirst.data.error === 'Too many requests — please slow down.',
    JSON.stringify(thirtyFirst.data)
  );
  check('exactly one request was rate-limited', limited === 1, `${limited} limited`);
}

// -----------------------------------------------------------------------
// Test B: SQL length cap on /api/run and /api/grade, rejected before any
// upstream call. Uses a fresh BASE_B server so the Test A limiter budget
// (already exhausted) does not mask the length rejection.
// -----------------------------------------------------------------------
async function testLengthCap(base) {
  console.log(`\nTest B: >10,000-char SQL rejected before upstream (via ${base})`);

  const longSql = `SELECT ${'a'.repeat(10050)}`;
  console.log(`  payload length: ${longSql.length} chars`);

  async function postTo(path, payload) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, data: await res.json() };
  }

  const run = await postTo('/api/run', { sql: longSql });
  console.log(`  /api/run  -> ${run.status} ${JSON.stringify(run.data)}`);
  check('/api/run rejects with 400', run.status === 400, `status ${run.status}`);
  check(
    '/api/run message is "Query is too long for this environment."',
    run.data.error === 'Query is too long for this environment.',
    run.data.error
  );
  check(
    '/api/run keeps the existing query_error response shape',
    run.data.status === 'query_error' &&
      Array.isArray(run.data.columns) &&
      Array.isArray(run.data.rows),
    JSON.stringify(Object.keys(run.data))
  );

  const grade = await postTo('/api/grade', { milestone: 'basic', sql: longSql });
  console.log(`  /api/grade -> ${grade.status} ${JSON.stringify(grade.data)}`);
  check('/api/grade rejects with 400', grade.status === 400, `status ${grade.status}`);
  check(
    '/api/grade message is "Query is too long for this environment."',
    grade.data.error === 'Query is too long for this environment.',
    grade.data.error
  );
  check(
    '/api/grade keeps the existing { overall, error } shape',
    grade.data.overall === null && Object.keys(grade.data).sort().join(',') === 'error,overall',
    JSON.stringify(Object.keys(grade.data))
  );

  // A query exactly at the cap must still be accepted (off-by-one guard).
  const atCap = `SELECT ${'a'.repeat(10000 - 7)}`;
  const atCapRes = await postTo('/api/run', { sql: atCap });
  check(
    'SQL exactly at the 10000-char cap is NOT rejected for length',
    atCapRes.data.error !== 'Query is too long for this environment.',
    `len=${atCap.length} status=${atCapRes.status} error=${atCapRes.data.error}`
  );
}

// -----------------------------------------------------------------------
// Test C: execution service rejects a body larger than PULSEPOINT_MAX_BODY_BYTES
// with 413, when hit DIRECTLY (bypassing server.js entirely).
// -----------------------------------------------------------------------
async function testExecBodyLimit() {
  console.log('\nTest C: direct execution-service call with Content-Length > 10240');

  const big = JSON.stringify({ sql: `SELECT ${'a'.repeat(11000)}` });
  const bytes = Buffer.byteLength(big);
  console.log(`  body bytes: ${bytes}`);

  const res = await fetch(`${EXEC}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': EXEC_KEY },
    body: big,
  });
  const body = await res.json();
  console.log(`  ${EXEC}/run -> ${res.status} ${JSON.stringify(body)}`);

  check('body exceeds the 10240-byte limit', bytes > 10240, `${bytes} bytes`);
  check('execution service responds 413', res.status === 413, `status ${res.status}`);
  check('413 body is the size-limit message', body.error === 'Request body too large.', JSON.stringify(body));

  // A small body on the same route must still work — proves the middleware
  // is not blanket-rejecting.
  const small = JSON.stringify({ sql: SHORT_SQL });
  const okRes = await fetch(`${EXEC}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': EXEC_KEY },
    body: small,
  });
  console.log(`  small body (${Buffer.byteLength(small)} bytes) -> ${okRes.status}`);
  check('small body on the same route is NOT 413', okRes.status !== 413, `status ${okRes.status}`);
}

// -----------------------------------------------------------------------
// Test D: /health still returns 200 and is exempt from the IP allowlist.
// -----------------------------------------------------------------------
async function testHealth() {
  console.log('\nTest D: execution-service /health unaffected');

  const res = await fetch(`${EXEC}/health`);
  const body = await res.json().catch(() => null);
  console.log(`  ${EXEC}/health -> ${res.status} ${JSON.stringify(body)}`);
  check('/health returns 200', res.status === 200, `status ${res.status}`);
}

async function main() {
  console.log(`\n=== Hardening test — BFF ${BASE}, execution service ${EXEC} ===`);

  await testRateLimit();
  await testLengthCap(process.env.BASE_B || BASE);
  await testExecBodyLimit();
  await testHealth();

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_hardening.js crashed:', err);
  process.exit(1);
});
