'use strict';

/**
 * Screening turn-cap test: after one resolved round of approach
 * follow-up/pushback questioning, the interview must stop probing and
 * explicitly, deterministically invite the candidate to write and test
 * their SQL — mirroring Milestone's single-probe-then-move-on pattern.
 *
 * Same offline extraction style as test_pushback_scoping.js /
 * test_schema_and_dialect.js (assert on the REAL server.js source, not a
 * reimplementation copy) for the pure-function pieces:
 *   - screeningFollowupSystem()'s turn-cap block (both branches)
 *   - ensureWriteSqlInvitation()'s backstop
 *   - the screeningApproachResolved resolution logic inlined at the
 *     /api/chat/message call site (Change 2) — not a named function, so it
 *     is extracted as a bounded source block (extractBlock, below) rather
 *     than via extractFunction, and eval'd exactly as written.
 *
 * mockClaude's screening/followup branch never emits the hidden pushback
 * signal tag (same limitation test_pushback_signal_extraction.js documents
 * for its own live section), so a real end-to-end run can only ever take
 * the generic ("2 turns, no signal") resolution path — the curated-signal
 * path is covered by the offline resolveApproach() unit tests instead. The
 * live section (spawns its own disposable server.js, MOCK_CLAUDE=true, no
 * mock upstream needed since /api/chat/message never calls forwardToUpstream)
 * confirms the full wiring: turn count, resolution timing, the actual
 * captured system prompt on each turn (via the existing MOCK_CLAUDE-only
 * /api/chat/_debug/_mock-prompts/recent route), and the deterministic
 * backstop actually changing the candidate-facing answer.
 *
 * Run:  node test_screening_code_invitation.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SERVER_PATH = path.join(__dirname, 'server.js');
const MOCK_PORT = Number(process.env.SCI_MOCK_PORT || 4300);
const BFF_PORT = Number(process.env.SCI_BFF_PORT || 3300);
const BASE = `http://127.0.0.1:${BFF_PORT}`;

// Matches test_practice_link_guarantee.js's convention: the real default the
// server actually falls back to when FRONTEND_BASE_URL isn't set, so the
// live section's expected link matches the server-under-test exactly.
const FRONTEND_BASE_URL =
  process.env.FRONTEND_BASE_URL || 'https://pulsepoint-sql-frontend.onrender.com';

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
// Extraction helpers — same philosophy as test_pushback_scoping.js /
// test_schema_and_dialect.js: assert on the real source, not a copy.
// ---------------------------------------------------------------------------
function extractFunction(source, name, preamble = '') {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found in server.js`);
  const end = source.indexOf('\n}\n', start);
  if (end === -1) throw new Error(`could not find end of ${name}`);
  const body = source.slice(start, end + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`${preamble}\n${body}\nreturn ${name};`)();
}

// Extracts an arbitrary bounded block of source (not a named function) and
// evals it as a function body. Used for the screeningApproachResolved
// resolution logic inlined at the /api/chat/message call site — there is no
// `function resolveApproach(...)` to extract by name, so this grabs the
// exact text between two unique anchors and wraps it directly.
function extractBlock(source, startMarker, endMarker, argNames = []) {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end === -1) throw new Error(`end marker not found after start: ${endMarker}`);
  const body = source.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(...argNames, body);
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
async function debugSession(id) {
  return (await getJson(`/api/chat/_debug/${id}`)).data;
}
async function recentMockPrompts(limit = 20) {
  return (await getJson(`/api/chat/_debug/_mock-prompts/recent?limit=${limit}`)).data.prompts;
}
async function newScreeningSession(uid, problem) {
  const r = await chat({ stage: 'screening', message: '', conversation_id: '', dify_user_id: uid, problem });
  return r.data.conversation_id;
}
async function newMilestoneSession(uid) {
  const r = await chat({ stage: 'milestone', message: '', conversation_id: '', dify_user_id: uid });
  return r.data.conversation_id;
}

async function main() {
  console.log('\n=== Screening code-invitation turn-cap test ===\n');

  const source = fs.readFileSync(SERVER_PATH, 'utf8');

  // ===========================================================================
  // Part A — offline, pure-function checks against the real source text.
  // ===========================================================================
  const screeningFollowupSystem = extractFunction(
    source,
    'screeningFollowupSystem',
    `const FRONTEND_BASE_URL = ${JSON.stringify(FRONTEND_BASE_URL)};`
  );
  const ensureWriteSqlInvitation = extractFunction(source, 'ensureWriteSqlInvitation');
  const resolveApproach = extractBlock(
    source,
    'if (!session.screeningApproachResolved) {',
    '\n\n        // Deterministic backstop:',
    ['session', 'signal']
  );

  console.log('Test 1: turn 1 (shouldInviteCode=false) — turn-limit block present, NOT the closed block');
  const promptTurn1 = screeningFollowupSystem('', false, 'A');
  check(
    'contains the "Approach-discussion turn limit" heading',
    promptTurn1.includes('## Approach-discussion turn limit (critical)'),
  );
  check(
    'does NOT contain the "is CLOSED" heading',
    !promptTurn1.includes('## Approach-discussion is CLOSED for this turn'),
  );
  check(
    'trigger library / carve-outs / Hard Rules still present (untouched)',
    promptTurn1.includes('You have a small curated library of known concepts') &&
      promptTurn1.includes('## Hard rules — these override every other instruction above:'),
  );

  console.log('\nTest 2: resolveApproach() — verdict "genuine" resolves the thread');
  const s2 = { screeningApproachResolved: false, screeningFollowupTurns: 1 };
  resolveApproach(s2, { trigger: '1', verdict: 'genuine' });
  check('screeningApproachResolved becomes true', s2.screeningApproachResolved === true);

  console.log('\nTest 3: resolveApproach() — any non-"pending" verdict resolves; "pending" does not');
  for (const verdict of ['ai_leaning', 'inconclusive']) {
    const s = { screeningApproachResolved: false, screeningFollowupTurns: 1 };
    resolveApproach(s, { trigger: '2', verdict });
    check(`verdict "${verdict}" resolves the thread`, s.screeningApproachResolved === true);
  }
  const sPending = { screeningApproachResolved: false, screeningFollowupTurns: 1 };
  resolveApproach(sPending, { trigger: '1', verdict: 'pending' });
  check('verdict "pending" does NOT resolve the thread', sPending.screeningApproachResolved === false);

  console.log('\nTest 4: resolveApproach() — generic path (no signal) resolves only after 2 turns');
  const s4turn1 = { screeningApproachResolved: false, screeningFollowupTurns: 1 };
  resolveApproach(s4turn1, null);
  check('turn 1, no signal -> NOT resolved yet', s4turn1.screeningApproachResolved === false);
  const s4turn2 = { screeningApproachResolved: false, screeningFollowupTurns: 2 };
  resolveApproach(s4turn2, null);
  check('turn 2, no signal -> resolved', s4turn2.screeningApproachResolved === true);

  console.log('\nTest 5 (offline half): shouldInviteCode=true — "is CLOSED" block + correct link');
  const promptInvite = screeningFollowupSystem('', true, 'B');
  const expectedLink = `${FRONTEND_BASE_URL}/screening?problem=B`;
  check(
    'contains the "is CLOSED" heading',
    promptInvite.includes('## Approach-discussion is CLOSED for this turn'),
  );
  check('contains the correct FRONTEND_BASE_URL + problemChoice link', promptInvite.includes(expectedLink), expectedLink);
  check(
    'does NOT contain the turn-limit heading (mutually exclusive branches)',
    !promptInvite.includes('## Approach-discussion turn limit (critical)'),
  );

  console.log('\nTest 6: ensureWriteSqlInvitation() backstop');
  const link6 = `${FRONTEND_BASE_URL}/screening?problem=C`;
  const already = `Great, go ahead and write your SQL: ${link6}`;
  const withLink = ensureWriteSqlInvitation(already, FRONTEND_BASE_URL, 'C');
  check('link already present -> output is byte-identical (no duplicate)', withLink === already, withLink);
  const bare = 'Sounds reasonable.';
  const appended = ensureWriteSqlInvitation(bare, FRONTEND_BASE_URL, 'C');
  check(
    'link absent -> exact invitation sentence + link appended',
    appended === `${bare}\n\nGo ahead and write your SQL now — you can test it in the editor on the left: ${link6}`,
    appended
  );

  // ===========================================================================
  // Part B — live server: full end-to-end wiring.
  // ===========================================================================
  const server = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(BFF_PORT),
      PULSEPOINT_API_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, // never actually hit by /api/chat/message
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

    console.log('\nTest 5 (live half): full turn sequence — resolves after 2 followups, invites on the 3rd');
    const cid = await newScreeningSession('sci-5', 'A');

    // Followup turn 1.
    await chat({ stage: 'screening', message: 'I would use ROW_NUMBER partitioned by customer.', conversation_id: cid, dify_user_id: 'sci-5' });
    let d = await debugSession(cid);
    check('after followup 1: screeningFollowupTurns === 1', d.screeningFollowupTurns === 1, d.screeningFollowupTurns);
    check('after followup 1: screeningApproachResolved still false/undefined', !d.screeningApproachResolved);
    let prompts = await recentMockPrompts(30);
    let last = [...prompts].reverse().find((p) => p.includes('You have a small curated library of known concepts'));
    check('followup 1 prompt used the turn-limit block, not "is CLOSED"', Boolean(last && last.includes('## Approach-discussion turn limit (critical)') && !last.includes('is CLOSED')));

    // Followup turn 2 — this call's OWN prompt still uses shouldInviteCode
    // computed from BEFORE this turn's resolution (still false); resolution
    // happens at the end of processing this turn.
    await chat({ stage: 'screening', message: 'It handles ties by picking one arbitrarily.', conversation_id: cid, dify_user_id: 'sci-5' });
    d = await debugSession(cid);
    check('after followup 2: screeningFollowupTurns === 2', d.screeningFollowupTurns === 2, d.screeningFollowupTurns);
    check('after followup 2: screeningApproachResolved is now true (generic path, 2 turns)', d.screeningApproachResolved === true);
    prompts = await recentMockPrompts(30);
    const followupPrompts = [...prompts].filter((p) => p.includes('You have a small curated library of known concepts'));
    check('followup 2 prompt (2nd-to-last of these) still used the turn-limit block', followupPrompts.length >= 2 && followupPrompts[followupPrompts.length - 1].includes('## Approach-discussion turn limit (critical)'));

    // Followup turn 3 — NOW shouldInviteCode should be true for this call.
    const ch3 = await chat({ stage: 'screening', message: 'Anything else you want to know?', conversation_id: cid, dify_user_id: 'sci-5' });
    prompts = await recentMockPrompts(30);
    last = [...prompts].reverse().find((p) => p.includes('You have a small curated library of known concepts'));
    check('followup 3 prompt now uses the "is CLOSED" block', Boolean(last && last.includes('## Approach-discussion is CLOSED for this turn')));
    check('followup 3 prompt contains the correct link', Boolean(last && last.includes(`${FRONTEND_BASE_URL}/screening?problem=A`)));
    check(
      'the actual candidate-facing answer contains the invitation link (deterministic backstop applied)',
      typeof ch3.data.answer === 'string' && ch3.data.answer.includes(`${FRONTEND_BASE_URL}/screening?problem=A`),
      ch3.data.answer
    );

    console.log('\nTest 7: Milestone track completely unaffected');
    const mcid = await newMilestoneSession('sci-7');
    await chat({ stage: 'milestone', message: 'Here is my approach.', conversation_id: mcid, dify_user_id: 'sci-7' });
    const md = await debugSession(mcid);
    check('milestone session has NO screeningFollowupTurns field', !('screeningFollowupTurns' in md), JSON.stringify(Object.keys(md)));
    check('milestone session has NO screeningApproachResolved field', !('screeningApproachResolved' in md));
    check(
      // Updated for the personalized-greeting feature (candidateName threaded
      // through), a deliberate, unrelated change — not a regression from the
      // screening code-invitation work this test actually covers.
      'milestonePresentSystem() call site in source is untouched',
      source.includes(
        'milestonePresentSystem(oldMilestone, formatRunHistoryForPrompt(session), session.candidateName)'
      ),
    );

    console.log('\nTest 8: session.pushbackSignals recording unaffected');
    const d8 = await debugSession(cid);
    check('pushbackSignals is still a present array (unaffected shape)', Array.isArray(d8.pushbackSignals));
    check(
      'pushbackSignals push-block source text is unchanged',
      source.includes(
        "session.pushbackSignals.push({\n            ...signal,\n            timestamp: new Date().toISOString(),\n          });"
      ),
    );
  } finally {
    server.kill();
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  if (failed !== 0) {
    console.log('--- server log tail ---');
    console.log(serverLog.join('').split('\n').slice(-40).join('\n'));
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_screening_code_invitation.js crashed:', err);
  process.exit(1);
});
