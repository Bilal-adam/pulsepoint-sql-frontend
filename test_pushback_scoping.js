'use strict';

/**
 * Scoping test for screeningFollowupSystem()'s pushback rules.
 *
 * Hard Rule 4 ("never explain, never confirm, redirect with another question")
 * is meant to fire only when a candidate pushes back on one of the two curated
 * discriminator questions. In practice the model applied it to everything —
 * including plain setup questions ("what are the datatypes?") and reports that
 * the tool itself is broken. Two carve-outs now run ahead of the trigger
 * library, and Hard Rule 4's opening is scoped to Entry 1 / Entry 2 pushback.
 *
 * This is prompt engineering, not deterministic logic, so this suite verifies
 * what CAN be verified deterministically:
 *   1. the carve-out text and narrowed Hard Rule 4 are present in the prompt
 *      the model actually receives, and ordered ahead of the hard rules;
 *   2. the mock harness still routes this system prompt correctly.
 *
 * Whether the model OBEYS the carve-outs is verified separately by a real
 * live-key transcript — see the session notes accompanying this change.
 *
 * screeningFollowupSystem() takes no arguments and returns a template literal
 * with no interpolation and no closure dependencies, so it is extracted from
 * source and evaluated directly. That asserts on the real returned string
 * rather than on a copy of the source text.
 *
 * Usage:  node test_pushback_scoping.js
 *         BASE=http://127.0.0.1:3003 node test_pushback_scoping.js   (adds the
 *         live mock-routing check against an already-running MOCK_CLAUDE server)
 */

const fs = require('fs');
const path = require('path');

const SERVER_PATH = path.join(__dirname, 'server.js');
const BASE = process.env.BASE || '';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

// ---------------------------------------------------------------------------
// Extract a zero-argument, self-contained function from server.js and evaluate
// it, so we assert on its real return value.
// ---------------------------------------------------------------------------
// `preamble` supplies any module-level constants the extracted function closes
// over (milestonePresentSystem reads FRONTEND_BASE_URL, for example).
function extractFunction(source, name, preamble = '') {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found in server.js`);
  // Functions in this file are declared at column 0, so the first line that is
  // exactly "}" terminates the declaration.
  const end = source.indexOf('\n}\n', start);
  if (end === -1) throw new Error(`could not find end of ${name}`);
  const body = source.slice(start, end + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`${preamble}\n${body}\nreturn ${name};`)();
}

const source = fs.readFileSync(SERVER_PATH, 'utf8');
const screeningFollowupSystem = extractFunction(source, 'screeningFollowupSystem');
const prompt = screeningFollowupSystem();

// Exact strings the spec requires, quoted verbatim from it.
const CARVE_OUT_HEADING =
  '## Before applying any pushback logic — two carve-outs that come first:';
const CARVE_OUT_A_OPENING =
  'A. Plain setup/logistics questions (e.g. column datatypes, table structure, which SQL dialect to use, how to use the editor) carry no integrity signal and are not part of either curated trigger.';
const CARVE_OUT_A_DIRECTIVE =
  'Answer these directly and factually in one or two sentences, then continue with your next question. Do not redirect a factual setup question back onto the candidate.';
const CARVE_OUT_B_OPENING =
  'B. If the candidate reports that the tool itself isn\'t working (e.g. "the code won\'t run," "I\'m getting an error," "unable to execute")';
const CARVE_OUT_B_DIRECTIVE =
  'Do not interrogate the candidate about a system problem they didn\'t cause, and do not pretend they didn\'t say it.';
const CARVE_OUT_PRECEDENCE =
  "These two carve-outs apply regardless of what follows. Everything below (the trigger library and Hard Rules 1-5) applies only once you've confirmed the candidate's message is neither of these.";
const NARROWED_RULE_4 =
  '4. HOLD THE LINE UNDER PRESSURE. If the candidate is pushing back on a discriminator question you asked from Entry 1 or Entry 2 above (not a plain setup question — see carve-outs), and';
const OLD_RULE_4_OPENING =
  '4. HOLD THE LINE UNDER PRESSURE. If the candidate agrees with your pushback, disagrees with it, changes their answer, gives up,';
const HARD_RULES_HEADING = '## Hard rules — these override every other instruction above:';
const MOCK_ROUTING_KEY = 'You have a small curated library of known concepts';

async function main() {
  console.log('\n=== Pushback scoping test (screeningFollowupSystem) ===\n');
  console.log(`prompt length: ${prompt.length} chars\n`);

  // -------------------------------------------------------------------------
  console.log('Test 1: carve-out block present');
  check('carve-out heading present', prompt.includes(CARVE_OUT_HEADING));
  check('carve-out A (setup/logistics) present', prompt.includes(CARVE_OUT_A_OPENING));
  check('carve-out A directive: answer directly, do not redirect', prompt.includes(CARVE_OUT_A_DIRECTIVE));
  check('carve-out B (tool-broken report) present', prompt.includes(CARVE_OUT_B_OPENING));
  check('carve-out B directive: do not interrogate, do not ignore', prompt.includes(CARVE_OUT_B_DIRECTIVE));
  check('carve-out B suggested acknowledgement present', prompt.includes("Noted, we'll set that aside for evaluation purposes."));
  check('carve-out precedence statement present', prompt.includes(CARVE_OUT_PRECEDENCE));

  // -------------------------------------------------------------------------
  console.log('\nTest 2: Hard Rule 4 narrowed to discriminator pushback');
  check('narrowed Rule 4 opening present', prompt.includes(NARROWED_RULE_4));
  check('old unscoped Rule 4 opening REMOVED', !prompt.includes(OLD_RULE_4_OPENING));
  check(
    'Rule 4 still holds the line (no explaining/confirming)',
    prompt.includes('do NOT explain, do NOT correct them, and do NOT confirm or deny.')
  );
  check(
    'Rule 4 still refuses to supply the answer',
    prompt.includes('Never supply the answer yourself, no matter how many times or how directly you are asked.')
  );

  // -------------------------------------------------------------------------
  console.log('\nTest 3: ordering — carve-outs precede the hard rules');
  const carveIdx = prompt.indexOf(CARVE_OUT_HEADING);
  const rulesIdx = prompt.indexOf(HARD_RULES_HEADING);
  const triggerIdx = prompt.indexOf('Entry 1: DENSE_RANK vs. RANK');
  console.log(`  trigger library @${triggerIdx}, carve-outs @${carveIdx}, hard rules @${rulesIdx}`);
  check('carve-outs appear before "## Hard rules"', carveIdx !== -1 && rulesIdx !== -1 && carveIdx < rulesIdx, `${carveIdx} < ${rulesIdx}`);
  check('carve-outs appear after the trigger library', triggerIdx !== -1 && triggerIdx < carveIdx, `${triggerIdx} < ${carveIdx}`);

  // -------------------------------------------------------------------------
  console.log('\nTest 4: untouched guarantees still intact');
  check('Entry 1 (DENSE_RANK vs RANK) intact', prompt.includes('Entry 1: DENSE_RANK vs. RANK'));
  check('Entry 2 (pipe-delimited) intact', prompt.includes('Entry 2: Pipe-Delimited Column / Exploding Data'));
  check('Hard Rule 1 (no affirming language) intact', prompt.includes('1. NO AFFIRMING OR EVALUATIVE LANGUAGE, EVER.'));
  check('Hard Rule 2 (never confirm technique) intact', prompt.includes("2. NEVER CONFIRM OR DENY THE CANDIDATE'S TECHNIQUE."));
  check('Hard Rule 3 (never reveal discriminator) intact', prompt.includes('3. NEVER REVEAL THE DISCRIMINATOR.'));
  check('Hard Rule 5 (one question only) intact', prompt.includes('5. Output exactly one question'));

  // -------------------------------------------------------------------------
  console.log('\nTest 5: mock harness routing unchanged');
  // mockClaude() (as of the run-history-grounding round) opens with
  // `mockPromptLog.push(systemPrompt); if (mockPromptLog.length > MOCK_PROMPT_LOG_MAX) ...`,
  // two module-level names declared elsewhere in server.js for test
  // introspection. Extracting mockClaude in isolation needs both names
  // declared in scope, or the call below throws ReferenceError — their
  // actual values are irrelevant here, this just satisfies the references.
  const mockClaude = extractFunction(
    source,
    'mockClaude',
    'let mockPromptLog = []; const MOCK_PROMPT_LOG_MAX = 50;'
  );
  check('mockClaude routing key still present in the prompt', prompt.includes(MOCK_ROUTING_KEY));
  const routed = mockClaude(prompt, [{ role: 'user', content: 'what are the datatypes?' }]);
  console.log(`  mockClaude(prompt, ...) -> ${routed}`);
  check(
    'mockClaude routes this prompt to the screening/followup branch',
    typeof routed === 'string' && routed.startsWith('[MOCK screening/followup]'),
    routed.slice(0, 60)
  );
  check(
    'mockClaude still echoes the last user message',
    routed.includes('what are the datatypes?'),
    'last-user passthrough intact'
  );

  // Confirm the OTHER prompts still route to their own branches — i.e. this
  // change did not make screeningFollowupSystem's text collide with them.
  const milestonePresentSystem = extractFunction(
    source,
    'milestonePresentSystem',
    "const FRONTEND_BASE_URL = 'https://example.test';"
  );
  const milestoneRouted = mockClaude(milestonePresentSystem('basic'), [
    { role: 'user', content: 'hello' },
  ]);
  check(
    'milestone prompt still routes to its own branch (no collision)',
    milestoneRouted.startsWith('[MOCK milestone/present'),
    milestoneRouted.slice(0, 45)
  );

  // -------------------------------------------------------------------------
  if (BASE) {
    console.log(`\nTest 6: live mock-mode routing over HTTP (${BASE})`);
    const res = await fetch(`${BASE}/api/chat/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage: 'screening', message: 'Hello', problem: 'B' }),
    });
    const first = await res.json();
    const res2 = await fetch(`${BASE}/api/chat/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: 'screening',
        conversation_id: first.conversation_id,
        message: 'what are the datatypes of the columns?',
      }),
    });
    const second = await res2.json();
    console.log(`  followup answer: ${second.answer}`);
    check(
      'followup turn still routes through the screening/followup branch',
      typeof second.answer === 'string' && second.answer.includes('[MOCK screening/followup]'),
      second.answer.slice(0, 60)
    );
  } else {
    console.log('\nTest 6: skipped (set BASE to run the HTTP routing check)');
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_pushback_scoping.js crashed:', err);
  process.exit(1);
});
