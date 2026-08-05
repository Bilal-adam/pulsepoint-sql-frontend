'use strict';

/**
 * Behavioral-integrity-signals test for the migrated BFF.
 *
 * Verifies the SERVER contract for paste + focus-loss signals (same fetch-based
 * pattern as test_mock_plumbing.js): storage under the session, the sendBeacon
 * (/api/track-event) append path, and — most importantly — that behavioral_signals
 * NEVER changes the grading result. The client-side capture itself (real paste /
 * blur events producing correct counts) is exercised separately by a headless
 * browser check.
 *
 * Run against a server started with MOCK_CLAUDE=true and the mock upstream:
 *   Terminal 1:  npm run mock
 *   Terminal 2:  MOCK_CLAUDE=true PULSEPOINT_API_BASE_URL=http://localhost:4000 \
 *                PULSEPOINT_API_KEY=test-key-123 npm start
 *   Terminal 3:  BASE=http://127.0.0.1:3000 node test_behavioral_signals.js
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3000';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

async function chat(payload) {
  const res = await fetch(`${BASE}/api/chat/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}
async function grade(payload) {
  const res = await fetch(`${BASE}/api/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}
async function track(payload) {
  const res = await fetch(`${BASE}/api/track-event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text };
}
async function debug(id) {
  const res = await fetch(`${BASE}/api/chat/_debug/${id}`);
  return res.json();
}

// A query the mock upstream grades as pass (it passes iff the SQL contains
// "correct"); and one it grades as fail.
const PASS_SQL = 'SELECT user_id AS correct_col FROM vendor_table3_raw WHERE is_internal = false GROUP BY user_id';
const FAIL_SQL = 'SELECT user_id FROM vendor_table3_raw GROUP BY user_id';

async function newMilestoneSession(uid) {
  const r = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: uid });
  return r.data.conversation_id;
}

async function main() {
  console.log(`\n=== Behavioral signals test against ${BASE} ===\n`);

  // -------------------------------------------------------------------------
  // Test 1: a paste event is recorded with the correct char count.
  // -------------------------------------------------------------------------
  console.log('Test 1: paste event stored with correct char count (via /api/grade)');
  const c1 = await newMilestoneSession('bh-1');
  const pasteSignals = {
    pasteEvents: [{ timestamp: new Date().toISOString(), pastedCharCount: 42, resultingEditorCharCount: 137 }],
    focusEvents: [],
    totalPastedChars: 42,
    totalTypedChars: 95,
    blurCount: 0,
    totalBlurMs: 0,
  };
  await grade({ conversation_id: c1, milestone: 'basic', sql: PASS_SQL, behavioral_signals: pasteSignals });
  const d1 = await debug(c1);
  console.log('  stored behavioralSignals:', JSON.stringify(d1.behavioralSignals));
  const gradeEntry = (d1.behavioralSignals || []).find((e) => e.source === 'grade');
  check('behavioralSignals has a grade-sourced entry', !!gradeEntry);
  check('paste event recorded', !!gradeEntry && Array.isArray(gradeEntry.pasteEvents) && gradeEntry.pasteEvents.length === 1);
  check('pastedCharCount === 42', !!gradeEntry && gradeEntry.pasteEvents[0].pastedCharCount === 42, gradeEntry && String(gradeEntry.pasteEvents[0].pastedCharCount));
  check('resultingEditorCharCount preserved (137)', !!gradeEntry && gradeEntry.pasteEvents[0].resultingEditorCharCount === 137);
  check('totalPastedChars aggregate === 42', !!gradeEntry && gradeEntry.totalPastedChars === 42, gradeEntry && String(gradeEntry.totalPastedChars));

  // -------------------------------------------------------------------------
  // Test 2: a blur/focus cycle is recorded with its duration.
  // -------------------------------------------------------------------------
  console.log('\nTest 2: focus-loss cycle stored with duration (via /api/grade)');
  const c2 = await newMilestoneSession('bh-2');
  const focusSignals = {
    pasteEvents: [],
    focusEvents: [{ blurredAt: '2026-08-03T10:00:00.000Z', resumedAt: '2026-08-03T10:00:01.500Z', durationMs: 1500 }],
    totalPastedChars: 0,
    totalTypedChars: 10,
    blurCount: 1,
    totalBlurMs: 1500,
  };
  await grade({ conversation_id: c2, milestone: 'basic', sql: PASS_SQL, behavioral_signals: focusSignals });
  const d2 = await debug(c2);
  console.log('  stored behavioralSignals:', JSON.stringify(d2.behavioralSignals));
  const fe = (d2.behavioralSignals || []).find((e) => e.source === 'grade');
  check('focus event recorded', !!fe && Array.isArray(fe.focusEvents) && fe.focusEvents.length === 1);
  check('durationMs === 1500', !!fe && fe.focusEvents[0].durationMs === 1500, fe && String(fe.focusEvents[0].durationMs));
  check('blurCount === 1', !!fe && fe.blurCount === 1);
  check('totalBlurMs aggregate === 1500', !!fe && fe.totalBlurMs === 1500);

  // -------------------------------------------------------------------------
  // Test 3: grading result is IDENTICAL with vs. without behavioral_signals.
  //         (Proves the signals never influence overall/pass-fail.)
  // -------------------------------------------------------------------------
  console.log('\nTest 3: grading result unaffected by behavioral_signals');
  // pass query, two fresh sessions: one with signals, one without.
  const cA = await newMilestoneSession('bh-3a');
  const cB = await newMilestoneSession('bh-3b');
  const withSig = await grade({ conversation_id: cA, milestone: 'basic', sql: PASS_SQL, behavioral_signals: pasteSignals });
  const noSig = await grade({ conversation_id: cB, milestone: 'basic', sql: PASS_SQL });
  console.log('  pass w/ signals :', JSON.stringify({ overall: withSig.data.overall, error: withSig.data.error }));
  console.log('  pass w/o signals:', JSON.stringify({ overall: noSig.data.overall, error: noSig.data.error }));
  check('pass overall identical', withSig.data.overall === noSig.data.overall && withSig.data.overall === 'pass', `${withSig.data.overall} vs ${noSig.data.overall}`);
  check('pass error identical', (withSig.data.error ?? null) === (noSig.data.error ?? null));
  // fail query, same comparison.
  const cC = await newMilestoneSession('bh-3c');
  const cD = await newMilestoneSession('bh-3d');
  const failWith = await grade({ conversation_id: cC, milestone: 'basic', sql: FAIL_SQL, behavioral_signals: focusSignals });
  const failNo = await grade({ conversation_id: cD, milestone: 'basic', sql: FAIL_SQL });
  console.log('  fail w/ signals :', JSON.stringify({ overall: failWith.data.overall }));
  console.log('  fail w/o signals:', JSON.stringify({ overall: failNo.data.overall }));
  check('fail overall identical', failWith.data.overall === failNo.data.overall && failWith.data.overall === 'fail', `${failWith.data.overall} vs ${failNo.data.overall}`);
  // Session-less caller with behavioral_signals still gets the ORIGINAL shape.
  const sessionless = await grade({ milestone: 'basic', sql: PASS_SQL, behavioral_signals: pasteSignals });
  const slKeys = Object.keys(sessionless.data).sort();
  console.log('  session-less w/ signals keys:', JSON.stringify(slKeys));
  check('session-less shape stays { error, overall } (behavioral_signals ignored)', JSON.stringify(slKeys) === JSON.stringify(['error', 'overall']), JSON.stringify(slKeys));

  // -------------------------------------------------------------------------
  // Test 4: sendBeacon fallback via /api/track-event appends WITHOUT a grade.
  // -------------------------------------------------------------------------
  console.log('\nTest 4: /api/track-event beacon append path (no grade call)');
  const c4 = await newMilestoneSession('bh-4');
  const before = (await debug(c4)).behavioralSignals.length;
  const beaconEvent = {
    type: 'beacon',
    at: new Date().toISOString(),
    pasteEvents: [{ timestamp: new Date().toISOString(), pastedCharCount: 7, resultingEditorCharCount: 20 }],
    focusEvents: [{ blurredAt: '2026-08-03T11:00:00.000Z', resumedAt: '2026-08-03T11:00:00.300Z', durationMs: 300 }],
    totalPastedChars: 7,
    totalTypedChars: 13,
    blurCount: 1,
    totalBlurMs: 300,
  };
  const tr = await track({ conversation_id: c4, event: beaconEvent });
  check('/api/track-event returns 200', tr.status === 200, `status=${tr.status}`);
  const d4 = await debug(c4);
  console.log('  stored behavioralSignals:', JSON.stringify(d4.behavioralSignals));
  check('beacon appended exactly one entry (no grade needed)', d4.behavioralSignals.length === before + 1, `${before} -> ${d4.behavioralSignals.length}`);
  const beacon = d4.behavioralSignals[d4.behavioralSignals.length - 1];
  check('appended entry is the beacon (type=beacon)', beacon && beacon.type === 'beacon');
  check('beacon paste count preserved (7)', beacon && beacon.pasteEvents[0].pastedCharCount === 7);
  check('beacon focus duration preserved (300)', beacon && beacon.focusEvents[0].durationMs === 300);
  // Unknown conversation_id must not throw and must still 200 (fire-and-forget).
  const trUnknown = await track({ conversation_id: 'no-such-session', event: beaconEvent });
  check('beacon to unknown session still 200 (no crash)', trUnknown.status === 200, `status=${trUnknown.status}`);

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
