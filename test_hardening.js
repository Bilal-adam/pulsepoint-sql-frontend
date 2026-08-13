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
 * Usage: requires up to FOUR separate running instances — this test does not
 * spin them up itself. Each BFF instance must be started with a per-IP limit
 * of 60/min (the default) and MAX_SQL_LENGTH of 10000 (the default).
 *
 *   BASE=http://127.0.0.1:3000 \
 *   BASE_B=http://127.0.0.1:3001 \
 *   BASE_NOUP=http://127.0.0.1:3002 \
 *   EXEC=http://127.0.0.1:8000 \
 *   PULSEPOINT_API_KEY=<key> node test_hardening.js
 *
 *   BASE          — the primary instance. Test A intentionally exhausts its
 *                    own per-IP rate limiter (61 rapid /api/run calls).
 *   BASE_B        — a SEPARATE, freshly-started instance with an untouched
 *                    rate limiter, required for Tests B/E/F. Falls back to
 *                    BASE if unset — which makes Tests B/E/F see false
 *                    failures from Test A's already-exhausted limiter.
 *   BASE_NOUP     — a third instance whose PULSEPOINT_API_BASE_URL points at
 *                    an unreachable address, required for Test F's
 *                    kill-upstream proof. If unset, that check is silently
 *                    SKIPPED (not failed), which understates the total
 *                    assertion count.
 *   EXEC          — the real local execution service (uvicorn), required for
 *                    Test C's body-size limit check — only the real Python
 *                    service enforces PULSEPOINT_MAX_BODY_BYTES; the JS mock
 *                    upstream does not.
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const EXEC = process.env.EXEC || 'http://127.0.0.1:8000';
const EXEC_KEY = process.env.PULSEPOINT_API_KEY || '';

// Must match the execution service's PULSEPOINT_MAX_BODY_BYTES.
const MAX_BODY_BYTES = Number(process.env.PULSEPOINT_MAX_BODY_BYTES || 16384);
// Must match the BFF's SQL_MAX_LENGTH.
const MAX_SQL_LENGTH = Number(process.env.SQL_MAX_LENGTH || 10000);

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
// Test A: per-IP rate limit — 61 rapid /api/run calls in under 60s.
// First 60 must be allowed through; the 61st must be rejected by the limiter.
// -----------------------------------------------------------------------
async function testRateLimit() {
  console.log('\nTest A: 61 rapid /api/run requests from one client (<60s)');

  const results = [];
  const started = Date.now();
  for (let i = 1; i <= 61; i += 1) {
    // Sequential on purpose so the ordinal of the rejection is unambiguous.
    results.push(await post('/api/run', { sql: SHORT_SQL }));
  }
  const elapsed = (Date.now() - started) / 1000;

  const firstSixty = results.slice(0, 60);
  const sixtyFirst = results[60];

  const allowedCount = firstSixty.filter((r) => r.status !== 429).length;
  const limited = results.filter((r) => r.status === 429).length;

  check(
    'all 61 requests were sent inside the 60s window',
    elapsed < 60,
    `${elapsed.toFixed(2)}s`
  );
  check(
    'first 60 requests were NOT rate-limited',
    allowedCount === 60,
    `${allowedCount}/60 allowed, statuses ${[...new Set(firstSixty.map((r) => r.status))].join(',')}`
  );
  check('61st request was rejected with 429', sixtyFirst.status === 429, `status ${sixtyFirst.status}`);
  check(
    '61st carries the per-IP limiter message',
    sixtyFirst.data && sixtyFirst.data.error === 'Too many requests — please slow down.',
    JSON.stringify(sixtyFirst.data)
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
  console.log(`\nTest C: direct execution-service call with Content-Length > ${MAX_BODY_BYTES}`);

  // Comfortably over the limit regardless of how MAX_BODY_BYTES is configured.
  const big = JSON.stringify({ sql: `SELECT ${'a'.repeat(MAX_BODY_BYTES + 2000)}` });
  const bytes = Buffer.byteLength(big);
  console.log(`  body bytes: ${bytes}`);

  const res = await fetch(`${EXEC}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': EXEC_KEY },
    body: big,
  });
  const body = await res.json();
  console.log(`  ${EXEC}/run -> ${res.status} ${JSON.stringify(body)}`);

  check(`body exceeds the ${MAX_BODY_BYTES}-byte limit`, bytes > MAX_BODY_BYTES, `${bytes} bytes`);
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

// -----------------------------------------------------------------------
// Test E: the two limits must COMPOSE, not conflict. A submission the BFF
// accepts (SQL at exactly MAX_SQL_LENGTH) must not then be rejected by the
// execution service's body limit with a false 413 — including once the JSON
// envelope, `milestone` and `intermediate_sql` are accounted for.
// -----------------------------------------------------------------------
async function testLimitComposition(base) {
  console.log('\nTest E: max-length SQL survives BOTH layers (no false 413)');

  // Exactly at the BFF's cap.
  const maxSql = `SELECT ${'a'.repeat(MAX_SQL_LENGTH - 7)}`;
  const intermediate = `SELECT ${'b'.repeat(500)}`;

  // What the BFF actually forwards upstream: { milestone, sql, intermediate_sql }.
  const forwarded = JSON.stringify({
    milestone: 'basic',
    sql: maxSql,
    intermediate_sql: intermediate,
  });
  const fwdBytes = Buffer.byteLength(forwarded);
  console.log(`  sql=${maxSql.length} chars, intermediate_sql=${intermediate.length} chars`);
  console.log(`  forwarded upstream envelope: ${fwdBytes} bytes (limit ${MAX_BODY_BYTES})`);

  check(
    'forwarded envelope fits under the execution-service body limit',
    fwdBytes <= MAX_BODY_BYTES,
    `${fwdBytes} <= ${MAX_BODY_BYTES}`
  );

  // Direct to the execution service: must NOT be a 413.
  const direct = await fetch(`${EXEC}/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': EXEC_KEY },
    body: forwarded,
  });
  const directBody = await direct.json().catch(() => null);
  console.log(`  direct ${EXEC}/grade -> ${direct.status}`);
  check('direct execution-service call is NOT a false 413', direct.status !== 413, `status ${direct.status}`);

  // Through the full stack: must NOT be a 413 and must not be length-rejected.
  const res = await fetch(`${base}/api/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ milestone: 'basic', sql: maxSql, intermediate_sql: intermediate }),
  });
  const data = await res.json().catch(() => null);
  console.log(`  full stack ${base}/api/grade -> ${res.status} ${JSON.stringify(data).slice(0, 160)}`);
  check('full-stack call is NOT a 413', res.status !== 413, `status ${res.status}`);
  check(
    'full-stack call is NOT rejected as too long',
    !data || data.error !== 'Query is too long for this environment.',
    JSON.stringify(data && data.error)
  );
  check(
    'upstream reported a real grading outcome (no size rejection)',
    data && data.error !== 'Request body too large.',
    JSON.stringify(data && data.error)
  );
}

// -----------------------------------------------------------------------
// Test F: intermediate_sql has its own MAX_SQL_LENGTH cap on /api/grade.
//
// Case 1 — oversized intermediate_sql alone (with short, valid sql) must be
// rejected 400 BEFORE any upstream call. Proven with the kill-upstream
// technique: against a BFF whose upstream is DOWN, a length rejection still
// returns 400, whereas anything that reached the forward path returns 502.
//
// Case 2 — the previously-broken composition (sql at the 10000 cap +
// intermediate_sql at 6300 chars) must now grade normally: both are within
// their own caps, so neither layer may reject it.
// -----------------------------------------------------------------------
async function testIntermediateSqlCap(base, deadBase) {
  console.log('\nTest F: intermediate_sql length cap on /api/grade');

  async function gradeTo(target, payload) {
    const res = await fetch(`${target}/api/grade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }

  // --- Case 1: oversized intermediate_sql, short valid sql ---
  const shortValidSql = 'SELECT user_id FROM vendor_table3_raw LIMIT 1';
  const bigIntermediate = `SELECT ${'b'.repeat(10050)}`;
  console.log(
    `  case 1: sql=${shortValidSql.length} chars (valid), intermediate_sql=${bigIntermediate.length} chars`
  );

  const c1 = await gradeTo(base, {
    milestone: 'basic',
    sql: shortValidSql,
    intermediate_sql: bigIntermediate,
  });
  console.log(`  ${base}/api/grade -> ${c1.status} ${JSON.stringify(c1.data)}`);
  check('oversized intermediate_sql rejected with 400', c1.status === 400, `status ${c1.status}`);
  check(
    'message is "Intermediate query is too long for this environment."',
    c1.data && c1.data.error === 'Intermediate query is too long for this environment.',
    JSON.stringify(c1.data && c1.data.error)
  );
  check(
    'rejection keeps the existing { overall, error } shape',
    c1.data && c1.data.overall === null &&
      Object.keys(c1.data).sort().join(',') === 'error,overall',
    JSON.stringify(c1.data && Object.keys(c1.data))
  );

  // Kill-upstream proof: 400 (not 502) means we never entered the forward path.
  if (deadBase) {
    const dead = await gradeTo(deadBase, {
      milestone: 'basic',
      sql: shortValidSql,
      intermediate_sql: bigIntermediate,
    });
    console.log(`  upstream-DOWN ${deadBase}/api/grade -> ${dead.status} ${JSON.stringify(dead.data)}`);
    check(
      'with upstream DOWN, still 400 (never forwarded upstream)',
      dead.status === 400 && dead.data.error === 'Intermediate query is too long for this environment.',
      `status ${dead.status}`
    );

    // Control: a payload within all caps DOES try to forward, so it 502s.
    const control = await gradeTo(deadBase, { milestone: 'basic', sql: shortValidSql });
    console.log(`  upstream-DOWN control (within caps) -> ${control.status} ${JSON.stringify(control.data)}`);
    check(
      'control: within-caps request DOES reach the forward path (502)',
      control.status === 502,
      `status ${control.status}`
    );
  } else {
    console.log('  (skipped kill-upstream proof — BASE_NOUP not set)');
  }

  // --- Case 2: the previously-broken composition must now grade normally ---
  const maxSql = `SELECT ${'a'.repeat(MAX_SQL_LENGTH - 7)}`;
  const inter6300 = `SELECT ${'b'.repeat(6300 - 7)}`;
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({ milestone: 'basic', sql: maxSql, intermediate_sql: inter6300 })
  );
  console.log(
    `\n  case 2: sql=${maxSql.length} chars (at cap), intermediate_sql=${inter6300.length} chars`
  );
  console.log(`  forwarded envelope: ${envelopeBytes} bytes (body limit ${MAX_BODY_BYTES})`);

  const c2 = await gradeTo(base, {
    milestone: 'basic',
    sql: maxSql,
    intermediate_sql: inter6300,
  });
  console.log(`  ${base}/api/grade -> ${c2.status} ${JSON.stringify(c2.data).slice(0, 140)}`);

  check('case 2 is NOT a 400 length rejection', c2.status !== 400, `status ${c2.status}`);
  check('case 2 is NOT a 413', c2.status !== 413, `status ${c2.status}`);
  check('case 2 returned 200', c2.status === 200, `status ${c2.status}`);
  check(
    'case 2 produced a real grading outcome, not a size/length error',
    c2.data &&
      c2.data.error !== 'Query is too long for this environment.' &&
      c2.data.error !== 'Intermediate query is too long for this environment.' &&
      c2.data.error !== 'Request body too large.',
    JSON.stringify(c2.data && c2.data.error).slice(0, 90)
  );
}

// -----------------------------------------------------------------------
// Test G: baseline security headers (Section 6 item 6) present on a normal
// static-file response. Uses BASE_B if set (falls back to BASE) so it never
// depends on Test A's rate-limit state, and checks the page itself rather
// than an API route since the header middleware applies to every response.
// -----------------------------------------------------------------------
async function testSecurityHeaders(base) {
  console.log(`\nTest G: security headers on ${base}/`);
  const res = await fetch(`${base}/`);

  check('X-Content-Type-Options: nosniff present', res.headers.get('x-content-type-options') === 'nosniff');
  check('X-Frame-Options: DENY present', res.headers.get('x-frame-options') === 'DENY');
  check('Referrer-Policy: no-referrer present', res.headers.get('referrer-policy') === 'no-referrer');

  const csp = res.headers.get('content-security-policy') || '';
  check('CSP header present', csp.length > 0, csp.slice(0, 80));
  check("CSP restricts default-src to 'self'", csp.includes("default-src 'self'"));
  check("CSP restricts script-src to 'self' only (no unsafe-inline)", /script-src 'self'(?!.*unsafe-inline)/.test(csp) || (csp.includes("script-src 'self'") && !csp.includes("script-src 'self' 'unsafe-inline'")));
  check("CSP allows style-src 'unsafe-inline' for the existing inline style attributes", csp.includes("style-src 'self' 'unsafe-inline'"));
}

async function main() {
  console.log(`\n=== Hardening test — BFF ${BASE}, execution service ${EXEC} ===`);
  console.log(`    MAX_SQL_LENGTH=${MAX_SQL_LENGTH}  MAX_BODY_BYTES=${MAX_BODY_BYTES}`);

  await testRateLimit();
  await testLengthCap(process.env.BASE_B || BASE);
  await testExecBodyLimit();
  await testHealth();
  await testLimitComposition(process.env.BASE_B || BASE);
  await testIntermediateSqlCap(process.env.BASE_B || BASE, process.env.BASE_NOUP);
  await testSecurityHeaders(process.env.BASE_B || BASE);

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_hardening.js crashed:', err);
  process.exit(1);
});
