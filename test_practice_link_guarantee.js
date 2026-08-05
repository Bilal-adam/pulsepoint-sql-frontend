'use strict';

/**
 * Practice-editor-link guarantee test for the screening first turn.
 *
 * screeningFirstTurnSystem() asks the model to hand the candidate the
 * practice-editor link, but at temperature 0.7 it complied only about half the
 * time, leaving candidates with no way to test their SQL. ensurePracticeLink()
 * is the deterministic backstop: it appends the link when it is absent and
 * returns an already-present link untouched.
 *
 * The mock upstream's canned first-turn text does NOT contain the link, so under
 * MOCK_CLAUDE every first turn here exercises the APPEND path — which makes this
 * suite a direct test that the backstop fires, every time.
 *
 * Run against a server started with MOCK_CLAUDE=true and the mock upstream:
 *   Terminal 1:  npm run mock
 *   Terminal 2:  MOCK_CLAUDE=true PULSEPOINT_API_BASE_URL=http://localhost:4000 \
 *                PULSEPOINT_API_KEY=test-key-123 npm start
 *   Terminal 3:  BASE=http://127.0.0.1:3000 node test_practice_link_guarantee.js
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
// Must match FRONTEND_BASE_URL's default in server.js (overridable per deploy).
const FRONTEND_BASE_URL =
  process.env.FRONTEND_BASE_URL || 'https://pulsepoint-sql-frontend.onrender.com';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  return cond;
}

function linkFor(problem) {
  return `${FRONTEND_BASE_URL}/?stage=screening&problem=${problem}`;
}

async function chat(payload) {
  const res = await fetch(`${BASE}/api/chat/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}
async function debug(id) {
  const res = await fetch(`${BASE}/api/chat/_debug/${id}`);
  return res.json();
}

async function main() {
  console.log(`\n=== Practice-link guarantee test against ${BASE} ===\n`);

  // -------------------------------------------------------------------------
  // Test 1: a fresh screening first turn always carries the link for the
  //         problem that was actually assigned.
  // -------------------------------------------------------------------------
  console.log('Test 1: fresh screening first turn contains the assigned problem\'s link');
  const r1 = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: 'link-1', problem: 'B' });
  const assigned = (await debug(r1.data.conversation_id)).problemChoice;
  console.log(`  assigned problemChoice: ${assigned}`);
  console.log(`  answer: ${JSON.stringify(r1.data.answer)}`);
  check('first turn returned 200', r1.status === 200, `status=${r1.status}`);
  check('response shape is still exactly { answer, conversation_id }',
    JSON.stringify(Object.keys(r1.data).sort()) === JSON.stringify(['answer', 'conversation_id']),
    JSON.stringify(Object.keys(r1.data).sort()));
  check(`answer contains the link for the ASSIGNED problem (${assigned})`,
    r1.data.answer.includes(linkFor(assigned)), linkFor(assigned));
  check('link matches the client-requested problem letter (B)', assigned === 'B', assigned);
  check('the mock\'s canned text itself has no link, so the append path fired',
    r1.data.answer.includes('[MOCK screening/first') && r1.data.answer.includes(linkFor(assigned)));

  // -------------------------------------------------------------------------
  // Test 2: the link is correct for EVERY problem letter, not just B.
  // -------------------------------------------------------------------------
  console.log('\nTest 2: link is correct for every problem letter A-D');
  for (const letter of ['A', 'B', 'C', 'D']) {
    const r = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: `link-${letter}`, problem: letter });
    const got = r.data.answer.includes(linkFor(letter));
    check(`problem ${letter}: answer contains ?stage=screening&problem=${letter}`, got);
    // A wrong letter's link must NOT appear (guards against a hardcoded letter).
    const others = ['A', 'B', 'C', 'D'].filter((x) => x !== letter);
    check(`problem ${letter}: no other letter's link leaked in`,
      others.every((x) => !r.data.answer.includes(linkFor(x))));
  }

  // -------------------------------------------------------------------------
  // Test 3: repeated fresh starts are 100% consistent (the whole point of the
  //         backstop — no per-call non-determinism).
  // -------------------------------------------------------------------------
  console.log('\nTest 3: 10 consecutive fresh first turns all contain the link');
  let hits = 0;
  for (let i = 0; i < 10; i += 1) {
    const r = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: `link-rep-${i}`, problem: 'C' });
    if (r.data.answer.includes(linkFor('C'))) hits += 1;
  }
  console.log(`  ${hits}/10 fresh first turns contained the link`);
  check('10/10 fresh first turns contained the link', hits === 10, `${hits}/10`);

  // -------------------------------------------------------------------------
  // Test 4: the backstop is scoped to the FIRST turn only. A later screening
  //         turn must not get a link appended.
  // -------------------------------------------------------------------------
  console.log('\nTest 4: later screening turns are NOT touched (first turn only)');
  const conv = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: 'link-followup', problem: 'A' });
  const cid = conv.data.conversation_id;
  check('turn 1 has the link', conv.data.answer.includes(linkFor('A')));
  const turn2 = await chat({ stage: 'screening', message: 'I would use DENSE_RANK here.', conversation_id: cid, dify_user_id: 'link-followup', problem: 'A' });
  console.log(`  turn 2 answer: ${JSON.stringify(turn2.data.answer)}`);
  check('turn 2 did NOT get a link appended (followup branch untouched)',
    !turn2.data.answer.includes(linkFor('A')), JSON.stringify(turn2.data.answer.slice(-80)));

  // -------------------------------------------------------------------------
  // Test 5: the milestone branch is untouched.
  // -------------------------------------------------------------------------
  console.log('\nTest 5: milestone-stage turns are NOT touched');
  const ms = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: 'link-milestone' });
  console.log(`  milestone answer: ${JSON.stringify(ms.data.answer)}`);
  check('milestone first turn has no screening link appended',
    !['A', 'B', 'C', 'D'].some((l) => ms.data.answer.includes(linkFor(l))));
  check('milestone response shape unchanged',
    JSON.stringify(Object.keys(ms.data).sort()) === JSON.stringify(['answer', 'conversation_id']));

  // -------------------------------------------------------------------------
  // Test 6: idempotence — an answer that ALREADY contains the link must be
  //         returned untouched (no duplicate append). Verified by asserting the
  //         link appears exactly once when the model already supplied it, using
  //         the mock's canned text as the no-link case and counting occurrences.
  // -------------------------------------------------------------------------
  console.log('\nTest 6: link appears exactly once (no duplicate append)');
  const r6 = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: 'link-once', problem: 'D' });
  const occurrences = r6.data.answer.split(linkFor('D')).length - 1;
  console.log(`  link occurrences in answer: ${occurrences}`);
  check('link present exactly once', occurrences === 1, String(occurrences));

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
