'use strict';

/**
 * Mock-mode plumbing test for the migrated /api/chat/message handler.
 *
 * Run against a server started with MOCK_CLAUDE=true (so callClaude() is stubbed
 * — no Anthropic key needed) AND PULSEPOINT_API_BASE_URL pointed at the MOCK
 * upstream (mock/upstream.js) — NOT the live execution service. This test's
 * fixtures (passingSql, DROP TABLE) are written specifically for the mock's
 * grading rule (pass iff SQL contains "correct"); running against the real
 * execution service will cause spurious failures. This does NOT
 * validate prompt quality; it verifies the non-LLM plumbing of the migration:
 * routing, the in-memory conversation Map, crypto.randomUUID() ids, the screening
 * `problem` field, and the read-old-milestone-before-update logic.
 *
 * Usage:  BASE=http://127.0.0.1:3000 node test_mock_plumbing.js
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3000';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

async function chat(payload) {
  const res = await fetch(`${BASE}/api/chat/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function grade(payload) {
  const res = await fetch(`${BASE}/api/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function debug(id) {
  const res = await fetch(`${BASE}/api/chat/_debug/${id}`);
  return res.json();
}

async function main() {
  console.log(`\n=== Mock plumbing test against ${BASE} ===\n`);

  // -------------------------------------------------------------------------
  // Test 1: New conversation_id created correctly on first message.
  // -------------------------------------------------------------------------
  console.log('Test 1: new conversation_id on first message (screening, problem=B)');
  const t1 = await chat({
    stage: 'screening',
    message: '',
    conversation_id: '',
    dify_user_id: 'u-test-1',
    problem: 'B',
  });
  console.log('  server response:', JSON.stringify(t1.data));
  const convId = t1.data.conversation_id;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  check('conversation_id returned and non-empty', typeof convId === 'string' && convId.length > 0, convId);
  check('conversation_id is a v4 UUID (crypto.randomUUID)', UUID_RE.test(convId || ''));
  check('answer present', typeof t1.data.answer === 'string' && t1.data.answer.length > 0);

  // -------------------------------------------------------------------------
  // Test 2: Existing conversation_id reused correctly on second message.
  // -------------------------------------------------------------------------
  console.log('\nTest 2: same conversation_id reused on second message');
  const t2 = await chat({
    stage: 'screening',
    message: 'I would use DENSE_RANK for this.',
    conversation_id: convId,
    dify_user_id: 'u-test-1',
    problem: 'B',
  });
  console.log('  server response:', JSON.stringify(t2.data));
  check('conversation_id unchanged', t2.data.conversation_id === convId, t2.data.conversation_id);
  const dbg2 = await debug(convId);
  console.log('  session messages:', JSON.stringify(dbg2.messages));
  // After 2 turns: user, assistant, user, assistant = 4 messages in one session.
  check('history accumulated in ONE session (4 messages)', Array.isArray(dbg2.messages) && dbg2.messages.length === 4, `len=${dbg2.messages && dbg2.messages.length}`);
  check('roles alternate user/assistant', JSON.stringify((dbg2.messages || []).map((m) => m.role)) === JSON.stringify(['user', 'assistant', 'user', 'assistant']));

  // -------------------------------------------------------------------------
  // Test 3: Screening stage receives `problem` field correctly.
  //         (Regression check for last session's problem-forwarding fix.)
  // -------------------------------------------------------------------------
  console.log('\nTest 3: screening `problem` field forwarded into session.problemChoice');
  console.log('  debug problemChoice:', dbg2.problemChoice);
  check('problemChoice === "B" (matches client-sent problem)', dbg2.problemChoice === 'B', dbg2.problemChoice);
  check('first-turn mock answer reflects Problem B', /problem=B/i.test(t1.data.answer), t1.data.answer);
  // And confirm an invalid/absent problem falls back (does not crash / stays A-D).
  const t3b = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: 'u-test-3b' });
  const dbg3b = await debug(t3b.data.conversation_id);
  check('absent problem -> random valid A-D fallback', ['A', 'B', 'C', 'D'].includes(dbg3b.problemChoice), dbg3b.problemChoice);

  // -------------------------------------------------------------------------
  // Test 4: Editor Submit (/api/grade) is the SINGLE grading + advancement
  //         path, session milestone OVERRIDES the client-sent value, and the
  //         chat panel gets a server-driven relay. Chat itself never grades.
  // -------------------------------------------------------------------------
  console.log('\nTest 4: /api/grade session-driven grading + advancement');

  // 4.1 Start a milestone chat session (empty message) -> session at "basic".
  const m1 = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: 'u-test-4' });
  console.log('  4.1 chat turn 1 (present basic):', JSON.stringify(m1.data));
  const mId = m1.data.conversation_id;
  const dbgM1 = await debug(mId);
  check('4.1 new milestone session starts at "basic"', dbgM1.currentMilestone === 'basic', dbgM1.currentMilestone);
  const msgsBeforeGrade = dbgM1.messages.length; // expect 2 (user Hello + assistant present)

  // 4.2 Grade a passing query via /api/grade with a DELIBERATELY WRONG client
  // `milestone` — the session's "basic" must win. (Mock upstream passes iff the
  // SQL contains the word "correct".)
  const passingSql = "SELECT user_id AS correct_col FROM vendor_table3_raw WHERE is_internal = false GROUP BY user_id";
  const g1 = await grade({ conversation_id: mId, milestone: 'wrong-on-purpose', sql: passingSql });
  console.log('  4.2 grade (client milestone="wrong-on-purpose"):', JSON.stringify(g1.data));
  // Regression proof: the relay encodes before=basic (session value used), NOT
  // "wrong-on-purpose"; and overall=pass came back for the session's basic task.
  check('4.2 session milestone OVERRODE client value (relay used before=basic)', /before=basic/.test(g1.data.chat_message || ''), g1.data.chat_message);
  check('4.2 overall=pass on session milestone', g1.data.overall === 'pass', String(g1.data.overall));

  // 4.3 Response carries the additive fields.
  check('4.3 chat_message present (non-empty string)', typeof g1.data.chat_message === 'string' && g1.data.chat_message.length > 0);
  check('4.3 response milestone advanced to "intermediate"', g1.data.milestone === 'intermediate', String(g1.data.milestone));

  // 4.4 Session advanced + transcript grew by exactly 2 (synthetic user note + relay).
  const dbgM2 = await debug(mId);
  check('4.4 session.currentMilestone === "intermediate"', dbgM2.currentMilestone === 'intermediate', dbgM2.currentMilestone);
  check('4.4 session.messages grew by 2', dbgM2.messages.length === msgsBeforeGrade + 2, `${msgsBeforeGrade} -> ${dbgM2.messages.length}`);

  // 4.5 Next chat turn now presents the INTERMEDIATE task (chat reflects new state).
  const m3 = await chat({ stage: 'milestone', message: '', conversation_id: mId, dify_user_id: 'u-test-4' });
  console.log('  4.5 chat turn (present next milestone):', JSON.stringify(m3.data));
  check('4.5 chat presents intermediate milestone', /milestone=intermediate/.test(m3.data.answer), m3.data.answer);

  // 4.6 A non-pass grade must NOT advance the milestone.
  const g2 = await grade({ conversation_id: mId, milestone: 'intermediate', sql: 'DROP TABLE vendor_table3_raw WHERE 1=1' });
  console.log('  4.6 grade (non-pass DROP):', JSON.stringify(g2.data));
  const dbgM3 = await debug(mId);
  check('4.6 non-pass did NOT advance milestone (stays intermediate)', dbgM3.currentMilestone === 'intermediate', dbgM3.currentMilestone);

  // 4.7 Backward-compat: /api/grade with NO conversation_id (direct API caller,
  // as test_grading.py / concurrency_test.py use it) returns the ORIGINAL shape
  // { overall, error } only — no chat_message / milestone keys.
  const g3 = await grade({ milestone: 'basic', sql: passingSql });
  console.log('  4.7 grade (no conversation_id):', JSON.stringify(g3.data));
  const g3keys = Object.keys(g3.data).sort();
  check('4.7 direct call shape is exactly { error, overall }', JSON.stringify(g3keys) === JSON.stringify(['error', 'overall']), JSON.stringify(g3keys));
  check('4.7 no chat_message key on session-less call', !('chat_message' in g3.data));
  check('4.7 no milestone key on session-less call', !('milestone' in g3.data));

  // -------------------------------------------------------------------------
  // Test 5: Response shape matches { answer, conversation_id } exactly.
  // -------------------------------------------------------------------------
  console.log('\nTest 5: response shape is exactly { answer, conversation_id }');
  const keys = Object.keys(t2.data).sort();
  console.log('  keys:', JSON.stringify(keys));
  check('exactly two keys: answer, conversation_id', JSON.stringify(keys) === JSON.stringify(['answer', 'conversation_id']));
  check('answer is string', typeof t2.data.answer === 'string');
  check('conversation_id is string', typeof t2.data.conversation_id === 'string');

  // -------------------------------------------------------------------------
  // Bonus: conversation_id isolation — two ids never see each other's state.
  // -------------------------------------------------------------------------
  console.log('\nBonus: conversation isolation between two ids');
  const iso = t3b.data.conversation_id; // a separate screening session from Test 3
  check('isolated session has its own problemChoice', dbg3b.problemChoice !== undefined);
  check('isolated id !== Test-1/2 id', iso !== convId, `${iso} vs ${convId}`);
  const dbgIso = await debug(iso);
  check('isolated session did NOT absorb other session messages (2 msgs)', dbgIso.messages.length === 2, `len=${dbgIso.messages.length}`);

  // -------------------------------------------------------------------------
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
