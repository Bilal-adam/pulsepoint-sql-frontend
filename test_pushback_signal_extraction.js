'use strict';

/**
 * Screening pushback-signal extraction test.
 *
 * The pushback bot's "genuine vs. AI-leaning" judgment is a semantic call
 * only the model can make — there's no deterministic backstop like
 * ensurePracticeLink(). Instead the model is asked to append a hidden,
 * machine-readable tag after its natural reply, and stripPushbackSignal()
 * extracts + removes it before the candidate-facing text is ever sent.
 *
 * Because leaking a verdict (e.g. "ai_leaning") to the candidate would be a
 * serious failure, the bulk of this suite is OFFLINE, pure-function
 * zero-leakage testing against the real stripPushbackSignal() extracted
 * directly from server.js — no server, no model call, no network. Same
 * extraction pattern as test_pushback_scoping.js.
 *
 * A smaller live-mock-server section (needs a server started per the Usage
 * block below) confirms the wiring: a marker-free mock reply passes through
 * unchanged, session.pushbackSignals stays empty, and the integrity-summary
 * endpoint reports all-zero counts without crashing. The mock upstream's
 * canned text never contains the tag, so it CANNOT exercise a real
 * tag-present-and-stripped-from-history case — that is covered instead by
 * the standalone real-key transcript verification (see task notes), which
 * is a required, separate manual step before this feature is committed.
 *
 * Usage:
 *   node test_pushback_signal_extraction.js
 *     (offline tests only — Tests 1-3 always run, no server needed)
 *   BASE=http://127.0.0.1:3000 ADMIN_SECRET=test-secret \
 *     node test_pushback_signal_extraction.js
 *     (adds Tests 4-5 against a server started with MOCK_CLAUDE=true and the
 *      SAME ADMIN_SECRET, required by the integrity-summary endpoint — see
 *      server.js requireAdminAuth(); PULSEPOINT_API_BASE_URL can point
 *      anywhere reachable or unreachable, this suite never calls /api/grade
 *      or /api/run)
 */

const fs = require('fs');
const path = require('path');

const SERVER_PATH = path.join(__dirname, 'server.js');
const BASE = process.env.BASE || '';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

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
// Extract a function from server.js and evaluate it directly, same pattern as
// test_pushback_scoping.js's extractFunction. `preamble` supplies any
// module-level consts the extracted function closes over.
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

const source = fs.readFileSync(SERVER_PATH, 'utf8');

const MARKER = '§§PULSEPOINT_SIGNAL§§';
const END = '§§END§§';
const PREAMBLE = `
const PUSHBACK_SIGNAL_MARKER = '${MARKER}';
const PUSHBACK_SIGNAL_END = '${END}';
`;
const stripPushbackSignal = extractFunction(source, 'stripPushbackSignal', PREAMBLE);
const screeningFollowupSystem = extractFunction(source, 'screeningFollowupSystem');
const prompt = screeningFollowupSystem();

async function main() {
  console.log('\n=== Pushback signal extraction test ===\n');

  // -------------------------------------------------------------------------
  // Test 1: zero-leakage — the critical tests.
  // -------------------------------------------------------------------------
  console.log('Test 1: zero-leakage on stripPushbackSignal()');

  // 1a. Well-formed tag at the end.
  {
    const reply = 'Why not just use RANK() instead?';
    const raw = `${reply}\n${MARKER}{"trigger":"1","verdict":"pending"}${END}`;
    const { cleanText, signal } = stripPushbackSignal(raw);
    check('1a. well-formed: cleanText has no trace of the marker', !cleanText.includes(MARKER) && !cleanText.includes('PULSEPOINT_SIGNAL'), JSON.stringify(cleanText));
    check('1a. well-formed: cleanText equals the reply text', cleanText === reply, JSON.stringify(cleanText));
    check('1a. well-formed: signal parsed correctly', signal && signal.trigger === '1' && signal.verdict === 'pending', JSON.stringify(signal));
  }

  // 1b. Malformed JSON inside the tag.
  {
    const reply = 'One thing I want to understand.';
    const raw = `${reply}\n${MARKER}{"trigger":"1","verdict":${END}`; // truncated/invalid JSON
    const { cleanText, signal } = stripPushbackSignal(raw);
    check('1b. malformed JSON: cleanText still fully stripped', !cleanText.includes(MARKER) && !cleanText.includes('verdict'), JSON.stringify(cleanText));
    check('1b. malformed JSON: cleanText equals the reply text', cleanText === reply, JSON.stringify(cleanText));
    check('1b. malformed JSON: signal is null', signal === null, JSON.stringify(signal));
  }

  // 1c. Marker present but no closing END marker (truncated).
  {
    const reply = 'Let me dig into that.';
    const raw = `${reply}\n${MARKER}{"trigger":"2","verdict":"ai_lea`; // cut off mid-stream
    const { cleanText, signal } = stripPushbackSignal(raw);
    check('1c. truncated (no END): cleanText still stripped up to the marker', !cleanText.includes(MARKER) && !cleanText.includes('ai_lea'), JSON.stringify(cleanText));
    check('1c. truncated (no END): cleanText equals the reply text', cleanText === reply, JSON.stringify(cleanText));
    check('1c. truncated (no END): signal is null', signal === null, JSON.stringify(signal));
  }

  // 1d. No marker at all.
  {
    const raw = 'Walk me through this part.';
    const { cleanText, signal } = stripPushbackSignal(raw);
    check('1d. no marker: cleanText === rawText unchanged', cleanText === raw, JSON.stringify(cleanText));
    check('1d. no marker: signal is null', signal === null);
  }

  // 1e. Marker + valid tag, but with garbage AFTER the END marker (model
  // ignored "nothing after it"). None of that garbage may survive, and the
  // signal itself must still parse correctly (trailing garbage must not
  // corrupt parsing of the JSON that came before END).
  {
    const reply = 'That could work about the same as RANK — right?';
    const garbage = ' EXTRA UNEXPECTED TRAILING TEXT trigger verdict §§';
    const raw = `${reply}\n${MARKER}{"trigger":"1","verdict":"genuine"}${END}${garbage}`;
    const { cleanText, signal } = stripPushbackSignal(raw);
    check('1e. trailing garbage: cleanText has no trace of the garbage', !cleanText.includes('EXTRA UNEXPECTED'), JSON.stringify(cleanText));
    check('1e. trailing garbage: cleanText has no trace of the marker', !cleanText.includes(MARKER) && !cleanText.includes(END), JSON.stringify(cleanText));
    check('1e. trailing garbage: cleanText equals the reply text', cleanText === reply, JSON.stringify(cleanText));
    check('1e. trailing garbage: signal still parsed correctly', signal && signal.trigger === '1' && signal.verdict === 'genuine', JSON.stringify(signal));
  }

  // Extra defensive case: an invalid trigger/verdict value inside otherwise
  // well-formed JSON must not be recorded as a signal, but must still strip.
  {
    const reply = 'One more neutral question.';
    const raw = `${reply}\n${MARKER}{"trigger":"9","verdict":"definitely_ai"}${END}`;
    const { cleanText, signal } = stripPushbackSignal(raw);
    check('1f. invalid trigger/verdict enum: cleanText still stripped', cleanText === reply, JSON.stringify(cleanText));
    check('1f. invalid trigger/verdict enum: signal is null (not in allow-list)', signal === null, JSON.stringify(signal));
  }

  // -------------------------------------------------------------------------
  // Test 2: prompt structure — new protocol section present, existing
  //         ordering (asserted by test_pushback_scoping.js) undisturbed.
  // -------------------------------------------------------------------------
  console.log('\nTest 2: prompt structure — protocol section added cleanly');
  const PROTOCOL_HEADING =
    '## Machine-readable signal protocol (invisible to the candidate — critical):';
  const HARD_RULES_HEADING = '## Hard rules — these override every other instruction above:';
  const CARVE_OUT_HEADING =
    '## Before applying any pushback logic — two carve-outs that come first:';
  const RULE_5 = '5. Output exactly one question, and nothing that reads as an evaluation of the candidate.';

  check('protocol heading present', prompt.includes(PROTOCOL_HEADING));
  check('protocol mentions the marker format', prompt.includes(MARKER) && prompt.includes(END));
  check('protocol instructs trigger "1"/"2" and pending/genuine/ai_leaning/inconclusive verdicts', /"trigger":"1"/.test(prompt) && prompt.includes('"ai_leaning"') && prompt.includes('"inconclusive"'));
  check('protocol instructs the tag is stripped / never shown to the candidate', prompt.includes('This tag is never seen by the candidate'));

  const carveIdx = prompt.indexOf(CARVE_OUT_HEADING);
  const rulesIdx = prompt.indexOf(HARD_RULES_HEADING);
  const rule5Idx = prompt.indexOf(RULE_5);
  const protocolIdx = prompt.indexOf(PROTOCOL_HEADING);
  console.log(`  carve-outs @${carveIdx}, hard rules @${rulesIdx}, rule 5 @${rule5Idx}, protocol @${protocolIdx}`);
  check('existing ordering undisturbed: carve-outs still precede hard rules', carveIdx !== -1 && rulesIdx !== -1 && carveIdx < rulesIdx, `${carveIdx} < ${rulesIdx}`);
  check('new protocol section comes after Hard Rule 5 (appended at the end)', rule5Idx !== -1 && protocolIdx !== -1 && rule5Idx < protocolIdx, `${rule5Idx} < ${protocolIdx}`);
  check('Hard Rule 3 (never reveal discriminator) still intact', prompt.includes('3. NEVER REVEAL THE DISCRIMINATOR.'));
  check('Hard Rule 4 (hold the line) still intact', prompt.includes('4. HOLD THE LINE UNDER PRESSURE.'));

  // -------------------------------------------------------------------------
  if (!BASE) {
    console.log('\nTests 3-4: skipped (set BASE to run the live mock-mode checks)');
    console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed === 0 ? 0 : 1);
    return;
  }

  async function chat(payload) {
    const res = await fetch(`${BASE}/api/chat/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, data: await res.json() };
  }
  async function summary(cid) {
    const res = await fetch(`${BASE}/api/session/${encodeURIComponent(cid)}/integrity-summary`, {
      headers: { 'x-admin-secret': ADMIN_SECRET },
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  async function debug(id) {
    const res = await fetch(`${BASE}/api/chat/_debug/${id}`);
    return res.json();
  }

  // -------------------------------------------------------------------------
  // Test 3: session wiring against the mock server — a marker-free mock
  //         reply is handled gracefully: pushbackSignals stays empty, the
  //         summary endpoint reports all-zero counts, nothing crashes.
  // -------------------------------------------------------------------------
  console.log(`\nTest 3: session wiring against mock server (${BASE})`);
  const t1 = await chat({ stage: 'screening', message: '', conversation_id: '', problem: 'B' });
  check('first turn (screening) succeeded', t1.status === 200 && typeof t1.data.conversation_id === 'string', `status=${t1.status}`);
  const cid = t1.data.conversation_id;

  const t2 = await chat({
    stage: 'screening',
    conversation_id: cid,
    message: 'what are the datatypes of the columns?',
  });
  check('followup turn (screening) succeeded', t2.status === 200, `status=${t2.status}`);
  console.log(`  followup answer: ${t2.data.answer}`);
  check('followup answer has no trace of the signal marker', !String(t2.data.answer).includes('PULSEPOINT_SIGNAL'), t2.data.answer);

  const s3 = await summary(cid);
  console.log('  screening_pushback_summary:', JSON.stringify(s3.data && s3.data.screening_pushback_summary));
  check('summary endpoint returns 200 (no crash)', s3.status === 200, `status=${s3.status}`);
  check(
    'screening_pushback_summary present with total_triggers_fired === 0',
    s3.data && s3.data.screening_pushback_summary && s3.data.screening_pushback_summary.total_triggers_fired === 0,
    s3.data && JSON.stringify(s3.data.screening_pushback_summary)
  );
  check(
    'verdict_counts are all zero (mock never emits the tag)',
    s3.data &&
      s3.data.screening_pushback_summary.verdict_counts.pending === 0 &&
      s3.data.screening_pushback_summary.verdict_counts.genuine === 0 &&
      s3.data.screening_pushback_summary.verdict_counts.ai_leaning === 0 &&
      s3.data.screening_pushback_summary.verdict_counts.inconclusive === 0,
    s3.data && JSON.stringify(s3.data.screening_pushback_summary.verdict_counts)
  );
  check('screening_pushback_summary.detail is an empty array', s3.data && Array.isArray(s3.data.screening_pushback_summary.detail) && s3.data.screening_pushback_summary.detail.length === 0);

  // -------------------------------------------------------------------------
  // Test 4: regression — stored session.messages matches the returned,
  // stripped answer exactly (no divergence/corruption introduced by wiring
  // stripPushbackSignal() into the chat handler). NOTE: since the mock never
  // emits the tag, this only proves the no-tag-present pass-through path is
  // unchanged; proving a REAL tag is stripped before entering history
  // requires a live model call, which is covered separately by the required
  // real-key transcript verification, not by this offline/mock suite.
  // -------------------------------------------------------------------------
  console.log('\nTest 4: session.messages stores the same (stripped) text returned to the client');
  const dbg = await debug(cid);
  const lastAssistant = (dbg.messages || []).filter((m) => m.role === 'assistant').pop();
  check('last assistant message exists in session history', !!lastAssistant);
  check(
    'stored message === returned answer exactly (no marker, no truncation)',
    lastAssistant && lastAssistant.content === t2.data.answer,
    JSON.stringify(lastAssistant && lastAssistant.content)
  );

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_pushback_signal_extraction.js crashed:', err);
  process.exit(1);
});
