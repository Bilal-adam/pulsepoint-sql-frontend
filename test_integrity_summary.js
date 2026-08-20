'use strict';

/**
 * Integrity-summary endpoint test.
 *
 * Verifies GET /api/session/:conversation_id/integrity-summary correctly
 * consolidates the two previously-disconnected advisory signal sources:
 *   - runSignals (bulk-vs-iterative run-cadence, from computeBehaviorSignal),
 *     now persisted by /api/grade and /api/log-screening-behavior instead of
 *     being console.log'd and discarded.
 *   - behavioralSignals (paste + focus-loss), already persisted, now also
 *     aggregated into paste_summary / focus_summary.
 *
 * None of this is candidate-facing: grading responses, /api/grade's { overall,
 * error } shape, and /api/log-screening-behavior's { ok: true } shape are all
 * asserted here to stay byte-identical to before.
 *
 * Uses the mock upstream's grading rule (pass iff sql contains "correct") —
 * every SQL fixture below is deliberately "correct"-free so grading always
 * comes back 'fail', which takes the deterministic FAIL_TONE_VARIANTS path
 * with NO LLM call. MOCK_CLAUDE is therefore not required for this suite.
 *
 * The integrity-summary endpoint requires the shared reviewer/admin secret
 * (see server.js requireAdminAuth()) — start the server with ADMIN_SECRET set
 * to whatever you pass as ADMIN_SECRET below.
 *
 * Run against a server started with the mock upstream:
 *   Terminal 1:  npm run mock
 *   Terminal 2:  PULSEPOINT_API_BASE_URL=http://localhost:4000 \
 *                PULSEPOINT_API_KEY=test-key-123 ADMIN_SECRET=test-secret npm start
 *   Terminal 3:  BASE=http://127.0.0.1:3000 ADMIN_SECRET=test-secret \
 *                node test_integrity_summary.js
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  return cond;
}

async function sessionNew(stage) {
  const res = await fetch(`${BASE}/api/session/new`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage }),
  });
  const data = await res.json();
  return data.conversation_id;
}

async function grade(payload) {
  const res = await fetch(`${BASE}/api/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}

async function logScreeningBehavior(payload) {
  const res = await fetch(`${BASE}/api/log-screening-behavior`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function summary(cid) {
  const res = await fetch(`${BASE}/api/session/${encodeURIComponent(cid)}/integrity-summary`, {
    headers: { 'x-admin-secret': ADMIN_SECRET },
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// Deliberately "correct"-free so the mock upstream always grades 'fail'.
const SQL_A = 'SELECT id, name FROM widgets_table_alpha_case';
const SQL_B = 'SELECT id, name FROM widgets_table_beta_case_v2';

async function main() {
  console.log(`\n=== Integrity summary test against ${BASE} ===\n`);

  // -------------------------------------------------------------------------
  // Test 1: bulk-paste vs iterative-build run-cadence signals, via /api/grade,
  //         appear in the summary in submission order with correct bulk_pattern.
  // -------------------------------------------------------------------------
  console.log('Test 1: run-cadence signals persisted and readable in order');
  const cid1 = await sessionNew('milestone');
  check('session created', typeof cid1 === 'string' && cid1.length > 0, cid1);

  // Bulk-paste: exactly 1 run, first-run length == final length (growth ratio 1.0).
  const bulkPageLoad = new Date(Date.now() - 60000).toISOString();
  const bulkRunLog = [{ sql_length: SQL_A.length, timestamp: new Date().toISOString() }];
  const g1 = await grade({
    conversation_id: cid1,
    milestone: 'basic',
    sql: SQL_A,
    run_log: bulkRunLog,
    page_load_timestamp: bulkPageLoad,
  });
  check('grade call 1 (bulk) succeeded', g1.status === 200, `status=${g1.status}`);

  // Iterative build: several runs, growing length. numRuns > 1 forces
  // bulk_pattern=false regardless of ratio (see computeBehaviorSignal).
  const iterPageLoad = new Date(Date.now() - 120000).toISOString();
  const iterRunLog = [
    { sql_length: 12, timestamp: new Date(Date.now() - 90000).toISOString() },
    { sql_length: 28, timestamp: new Date(Date.now() - 60000).toISOString() },
    { sql_length: SQL_B.length, timestamp: new Date().toISOString() },
  ];
  const g2 = await grade({
    conversation_id: cid1,
    milestone: 'basic',
    sql: SQL_B,
    run_log: iterRunLog,
    page_load_timestamp: iterPageLoad,
  });
  check('grade call 2 (iterative) succeeded', g2.status === 200, `status=${g2.status}`);

  const s1 = await summary(cid1);
  console.log('  summary:', JSON.stringify(s1.data));
  check('summary returns 200', s1.status === 200, `status=${s1.status}`);
  check('two submissions present', s1.data && s1.data.submissions.length === 2, s1.data && s1.data.submissions.length);
  check('total_submissions === 2', s1.data && s1.data.total_submissions === 2);
  const [sub1, sub2] = (s1.data && s1.data.submissions) || [];
  check('submission 1 is the bulk one (source=grade)', sub1 && sub1.source === 'grade');
  check('submission 1 bulk_pattern === true', sub1 && sub1.bulk_pattern === true, sub1 && String(sub1.bulk_pattern));
  check('submission 2 bulk_pattern === false', sub2 && sub2.bulk_pattern === false, sub2 && String(sub2.bulk_pattern));
  check('submissions preserved insertion order (bulk before iterative)', sub1 && sub2 && sub1.num_runs === 1 && sub2.num_runs === 3, `${sub1 && sub1.num_runs} then ${sub2 && sub2.num_runs}`);
  check('submissions_with_bulk_pattern === 1', s1.data && s1.data.submissions_with_bulk_pattern === 1, s1.data && s1.data.submissions_with_bulk_pattern);
  check('stage reported as milestone', s1.data && s1.data.stage === 'milestone');
  check('current_milestone present for milestone stage', s1.data && s1.data.current_milestone === 'basic', s1.data && s1.data.current_milestone);

  // -------------------------------------------------------------------------
  // Test 2: screening telemetry, now linked via conversation_id, appears in
  //         the same summary endpoint with source: 'screening'.
  // -------------------------------------------------------------------------
  console.log('\nTest 2: screening run-cadence signal linked to its session');
  const cid2 = await sessionNew('screening');
  check('screening session created', typeof cid2 === 'string' && cid2.length > 0, cid2);

  const lsb = await logScreeningBehavior({
    stage: 'screening',
    problem: 'B',
    sql: SQL_A,
    run_log: [{ sql_length: SQL_A.length, timestamp: new Date().toISOString() }],
    page_load_timestamp: new Date(Date.now() - 30000).toISOString(),
    conversation_id: cid2,
  });
  check('log-screening-behavior returns 200', lsb.status === 200, `status=${lsb.status}`);

  const s2 = await summary(cid2);
  console.log('  summary:', JSON.stringify(s2.data));
  check('screening summary returns 200', s2.status === 200, `status=${s2.status}`);
  check('one submission present', s2.data && s2.data.submissions.length === 1, s2.data && s2.data.submissions.length);
  const screeningSub = s2.data && s2.data.submissions[0];
  check('submission source === "screening"', screeningSub && screeningSub.source === 'screening', screeningSub && screeningSub.source);
  check('submission problem === "B"', screeningSub && screeningSub.problem === 'B', screeningSub && screeningSub.problem);
  check('stage reported as screening', s2.data && s2.data.stage === 'screening');
  check('current_milestone is null for screening stage', s2.data && s2.data.current_milestone === null, s2.data && JSON.stringify(s2.data.current_milestone));

  // -------------------------------------------------------------------------
  // Test 3: unknown conversation_id -> 404, { error } shape, no crash.
  // -------------------------------------------------------------------------
  console.log('\nTest 3: unknown conversation_id on the summary endpoint');
  const s3 = await summary('totally-unknown-conversation-id');
  console.log('  summary:', s3.status, JSON.stringify(s3.data));
  check('unknown id returns 404', s3.status === 404, `status=${s3.status}`);
  check('404 body is { error: <string> } shape', s3.data && typeof s3.data.error === 'string' && Object.keys(s3.data).length === 1, JSON.stringify(s3.data));

  // -------------------------------------------------------------------------
  // Test 4: paste/blur aggregation across two /api/grade calls on one session.
  // -------------------------------------------------------------------------
  console.log('\nTest 4: paste/blur aggregation across multiple grade calls');
  const cid4 = await sessionNew('milestone');
  const signalsA = {
    pasteEvents: [{ timestamp: new Date().toISOString(), pastedCharCount: 42, resultingEditorCharCount: 137 }],
    focusEvents: [{ blurredAt: '2026-08-03T10:00:00.000Z', resumedAt: '2026-08-03T10:00:01.500Z', durationMs: 1500 }],
    totalPastedChars: 42,
    totalTypedChars: 95,
    blurCount: 1,
    totalBlurMs: 1500,
  };
  const signalsB = {
    pasteEvents: [
      { timestamp: new Date().toISOString(), pastedCharCount: 10, resultingEditorCharCount: 200 },
      { timestamp: new Date().toISOString(), pastedCharCount: 8, resultingEditorCharCount: 210 },
    ],
    focusEvents: [{ blurredAt: '2026-08-03T11:00:00.000Z', resumedAt: '2026-08-03T11:00:00.300Z', durationMs: 300 }],
    totalPastedChars: 18,
    totalTypedChars: 30,
    blurCount: 1,
    totalBlurMs: 300,
  };
  await grade({ conversation_id: cid4, milestone: 'basic', sql: SQL_A, behavioral_signals: signalsA });
  await grade({ conversation_id: cid4, milestone: 'basic', sql: SQL_B, behavioral_signals: signalsB });

  const s4 = await summary(cid4);
  console.log('  paste_summary:', JSON.stringify(s4.data && s4.data.paste_summary));
  console.log('  focus_summary:', JSON.stringify(s4.data && s4.data.focus_summary));
  const expectedPasteEvents = signalsA.pasteEvents.length + signalsB.pasteEvents.length; // 1 + 2 = 3
  const expectedPastedChars = signalsA.totalPastedChars + signalsB.totalPastedChars; // 42 + 18 = 60
  const expectedTypedChars = signalsA.totalTypedChars + signalsB.totalTypedChars; // 95 + 30 = 125
  const expectedBlurCount = signalsA.blurCount + signalsB.blurCount; // 1 + 1 = 2
  const expectedBlurMs = signalsA.totalBlurMs + signalsB.totalBlurMs; // 1500 + 300 = 1800
  check('total_paste_events sums correctly', s4.data && s4.data.paste_summary.total_paste_events === expectedPasteEvents, `${s4.data && s4.data.paste_summary.total_paste_events} vs expected ${expectedPasteEvents}`);
  check('total_pasted_chars sums correctly', s4.data && s4.data.paste_summary.total_pasted_chars === expectedPastedChars, `${s4.data && s4.data.paste_summary.total_pasted_chars} vs expected ${expectedPastedChars}`);
  check('total_typed_chars sums correctly', s4.data && s4.data.paste_summary.total_typed_chars === expectedTypedChars, `${s4.data && s4.data.paste_summary.total_typed_chars} vs expected ${expectedTypedChars}`);
  check('total_blur_events sums correctly', s4.data && s4.data.focus_summary.total_blur_events === expectedBlurCount, `${s4.data && s4.data.focus_summary.total_blur_events} vs expected ${expectedBlurCount}`);
  check('total_blur_ms sums correctly', s4.data && s4.data.focus_summary.total_blur_ms === expectedBlurMs, `${s4.data && s4.data.focus_summary.total_blur_ms} vs expected ${expectedBlurMs}`);

  // -------------------------------------------------------------------------
  // Test 5: /api/log-screening-behavior's client-visible response is
  //         byte-identical regardless of conversation_id presence/validity —
  //         the persistence added in this change must be invisible to callers.
  // -------------------------------------------------------------------------
  console.log('\nTest 5: /api/log-screening-behavior response shape unaffected by conversation_id');
  const basePayload = {
    stage: 'screening',
    problem: 'A',
    sql: SQL_A,
    run_log: [{ sql_length: SQL_A.length, timestamp: new Date().toISOString() }],
    page_load_timestamp: new Date().toISOString(),
  };
  const rNoId = await logScreeningBehavior({ ...basePayload });
  const rInvalidId = await logScreeningBehavior({ ...basePayload, conversation_id: 'no-such-session-at-all' });
  const validCid = await sessionNew('screening');
  const rValidId = await logScreeningBehavior({ ...basePayload, conversation_id: validCid });
  console.log('  no id:', rNoId.status, rNoId.text);
  console.log('  invalid id:', rInvalidId.status, rInvalidId.text);
  console.log('  valid id:', rValidId.status, rValidId.text);
  check('no conversation_id -> 200 { ok: true }', rNoId.status === 200 && rNoId.text === '{"ok":true}', `${rNoId.status} ${rNoId.text}`);
  check('invalid conversation_id -> 200 { ok: true }', rInvalidId.status === 200 && rInvalidId.text === '{"ok":true}', `${rInvalidId.status} ${rInvalidId.text}`);
  check('valid conversation_id -> 200 { ok: true } (byte-identical)', rValidId.status === 200 && rValidId.text === '{"ok":true}', `${rValidId.status} ${rValidId.text}`);
  check('all three response bodies are byte-identical', rNoId.text === rInvalidId.text && rInvalidId.text === rValidId.text, `${rNoId.text} | ${rInvalidId.text} | ${rValidId.text}`);

  // -------------------------------------------------------------------------
  // Test 6: reset_summary (silent session rebuild visibility).
  //
  // Only count === 0 and count === 1 are exercised here via the REAL reset
  // code path (never by hand-editing session state) — under the current
  // server.js, a single session's resetEvents array cannot legitimately grow
  // past 1 entry: both reset sites (getOrCreateChatSession, /api/grade's
  // session-rebuild fallback) always call newSessionObject() first, which
  // resets resetEvents to [] before pushing exactly one entry. A "reset" by
  // definition means the prior session object is gone, so there is no path
  // where an existing resetEvents array (already holding an entry) receives
  // a second push — a session that survives in-memory never resets again,
  // and a session that is truly rebuilt always starts from a clean array.
  // Confirmed with Bilal 2026-08-10: test 0/1 only, document the gap here
  // rather than fabricate a 2-entry case or change reset semantics.
  // -------------------------------------------------------------------------
  console.log('\nTest 6: reset_summary reflects real resets, existing fields unaffected');

  // 6a: a session that has never been reset -> reset_summary: { count: 0, events: [] }.
  const s1b = await summary(cid1);
  console.log('  reset_summary (never reset):', JSON.stringify(s1b.data && s1b.data.reset_summary));
  check(
    'never-reset session -> reset_summary.count === 0',
    s1b.data && s1b.data.reset_summary && s1b.data.reset_summary.count === 0,
    s1b.data && JSON.stringify(s1b.data.reset_summary)
  );
  check(
    'never-reset session -> reset_summary.events is an empty array',
    s1b.data && Array.isArray(s1b.data.reset_summary.events) && s1b.data.reset_summary.events.length === 0
  );

  // Existing fields must be byte-for-byte unaffected by the addition of
  // reset_summary: every field asserted individually in Test 1 must still be
  // present with the same value, and the key set (minus the new key) must be
  // exactly what it was before this change. expectedKeys includes
  // candidate_name/candidate_email (added by the candidate-identity-capture
  // feature) since those are already part of the response by the time this
  // test runs — not something reset_summary introduced. Also includes
  // device_info (Section 5c, IP/UA capture) — this list previously omitted
  // it even though the endpoint has returned it for a while, a pre-existing
  // gap in this assertion unrelated to reset_summary, corrected here — plus
  // run_history, messages, and hints, added by the integrity-review feedback
  // pass (SQL version history, chat transcript, and hint tracking).
  const { reset_summary: _omit, ...s1bWithoutReset } = s1b.data;
  const expectedKeys = [
    'conversation_id', 'stage', 'current_milestone', 'created_at',
    'candidate_name', 'candidate_email', 'device_info', 'submissions',
    'paste_summary', 'focus_summary', 'unfocused_edit_summary', 'total_submissions',
    'submissions_with_bulk_pattern', 'screening_pushback_summary',
    'run_history', 'messages', 'hints',
  ].sort();
  check(
    'existing top-level keys unchanged (reset_summary is purely additive)',
    JSON.stringify(Object.keys(s1bWithoutReset).sort()) === JSON.stringify(expectedKeys),
    Object.keys(s1bWithoutReset).sort().join(',')
  );
  check(
    'existing field values unchanged from Test 1\'s capture',
    JSON.stringify(s1bWithoutReset) === JSON.stringify((() => {
      const { reset_summary, ...rest } = s1.data;
      return rest;
    })())
  );

  // 6b: trigger ONE real reset via /api/grade with a never-issued
  // conversation_id (the actual "silent session rebuild" code path), then
  // confirm reset_summary reflects it.
  const neverIssuedCid = `${cid1}-never-issued-${Date.now()}`;
  const gReset = await grade({
    conversation_id: neverIssuedCid,
    milestone: 'basic',
    sql: SQL_A,
  });
  check('grade call with never-issued conversation_id succeeded', gReset.status === 200, `status=${gReset.status}`);
  check('grade response flags session_reset: true', gReset.data && gReset.data.session_reset === true, JSON.stringify(gReset.data));

  const s6 = await summary(neverIssuedCid);
  console.log('  reset_summary (one real reset):', JSON.stringify(s6.data && s6.data.reset_summary));
  check('reset_summary.count === 1 after one real reset', s6.data && s6.data.reset_summary && s6.data.reset_summary.count === 1, s6.data && JSON.stringify(s6.data.reset_summary));
  const resetEvents6 = (s6.data && s6.data.reset_summary && s6.data.reset_summary.events) || [];
  check('reset_summary.events.length === 1', resetEvents6.length === 1, resetEvents6.length);
  check(
    'the single event has a timestamp field',
    typeof resetEvents6[0]?.timestamp === 'string' && resetEvents6[0].timestamp.length > 0,
    JSON.stringify(resetEvents6[0])
  );
  check(
    'the timestamp parses as a valid date',
    resetEvents6[0] && !Number.isNaN(new Date(resetEvents6[0].timestamp).getTime()),
    resetEvents6[0] && resetEvents6[0].timestamp
  );

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
