'use strict';

/**
 * Mock-mode plumbing test for the migrated /api/chat/message handler.
 *
 * Run against a server started with MOCK_CLAUDE=true (so callClaude() is stubbed
 * — no Anthropic key needed) and PULSEPOINT_API_BASE_URL pointed at the live
 * execution service (so the milestone /grade reuse is genuine). This does NOT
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
  // Test 4: Milestone "read old milestone BEFORE update" logic.
  //         (Regression check for the Dify snapshot-variable timing issue this
  //          migration replaced with a plain local `oldMilestone`.)
  // -------------------------------------------------------------------------
  console.log('\nTest 4: milestone read-old-before-update (basic -> pass -> intermediate)');
  const m1 = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: 'u-test-4' });
  console.log('  turn 1 (present basic) response:', JSON.stringify(m1.data));
  const mId = m1.data.conversation_id;
  const dbgM1 = await debug(mId);
  check('new milestone session starts at "basic"', dbgM1.currentMilestone === 'basic', dbgM1.currentMilestone);

  const correctBasic =
    'SELECT user_id, COUNT(DISTINCT day) AS num_days_active, MIN(day) AS first_seen_date, MAX(day) AS last_seen_date FROM vendor_table3_raw WHERE is_internal = FALSE GROUP BY user_id ORDER BY user_id;';
  const m2 = await chat({ stage: 'milestone', message: correctBasic, conversation_id: mId, dify_user_id: 'u-test-4' });
  console.log('  turn 2 (submit correct basic SQL) response:', JSON.stringify(m2.data));
  const dbgM2 = await debug(mId);
  // The mock respond-answer encodes the milestone value the handler READ this
  // turn — it must be "basic" (the value BEFORE the update), proving the snapshot.
  check('respond used oldMilestone=basic (read BEFORE update)', /before=basic/.test(m2.data.answer), m2.data.answer);
  check('grade reported overall=pass', /overall=pass/.test(m2.data.answer), m2.data.answer);
  check('session milestone ADVANCED to intermediate after pass', dbgM2.currentMilestone === 'intermediate', dbgM2.currentMilestone);

  // Confirm the next empty turn now presents INTERMEDIATE, not basic again.
  const m3 = await chat({ stage: 'milestone', message: '', conversation_id: mId, dify_user_id: 'u-test-4' });
  console.log('  turn 3 (present next milestone) response:', JSON.stringify(m3.data));
  check('next turn presents intermediate milestone', /milestone=intermediate/.test(m3.data.answer), m3.data.answer);

  // A non-pass submission must NOT advance the milestone (blocked example).
  const m4 = await chat({ stage: 'milestone', message: 'DROP TABLE vendor_table3_raw; SELECT 1;', conversation_id: mId, dify_user_id: 'u-test-4' });
  console.log('  turn 4 (blocked SQL) response:', JSON.stringify(m4.data));
  const dbgM4 = await debug(mId);
  check('blocked submission did NOT advance milestone', dbgM4.currentMilestone === 'intermediate', dbgM4.currentMilestone);
  check('respond used oldMilestone=intermediate + overall=blocked', /before=intermediate/.test(m4.data.answer) && /overall=blocked/.test(m4.data.answer), m4.data.answer);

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
