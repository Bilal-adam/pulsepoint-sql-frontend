'use strict';

/**
 * Structural test for the screening first-turn prompt's deterministic schema,
 * the upfront SQL-dialect note, and the clarified problem label.
 *
 * Background: repeat-sampling the previous round showed the model answering
 * "what are the datatypes?" correctly in only 3 of 5 runs — it called
 * transaction_id a "string" twice, contradicting the example rows it had just
 * printed. The prompt carried no types, so the model invented them. Putting the
 * real types in the problem bank removes the thing being guessed at, the same
 * way ensurePracticeLink() removed the practice link from the model's discretion.
 *
 * screeningFirstTurnSystem(problemChoice) closes over FRONTEND_BASE_URL, so the
 * extraction below supplies it. The function is otherwise self-contained, so we
 * assert on its real returned string rather than on a copy of the source.
 *
 * Usage:  node test_schema_and_dialect.js
 */

const fs = require('fs');
const path = require('path');

const SERVER_PATH = path.join(__dirname, 'server.js');
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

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
const html = fs.readFileSync(INDEX_PATH, 'utf8');

const screeningFirstTurnSystem = extractFunction(
  source,
  'screeningFirstTurnSystem',
  "const FRONTEND_BASE_URL = 'https://example.test';"
);

const milestonePresentSystem = extractFunction(
  source,
  'milestonePresentSystem',
  "const FRONTEND_BASE_URL = 'https://example.test';"
);

// Exact "Column types:" line required for each problem.
const EXPECTED_TYPES = {
  A: 'Column types: transaction_id = INTEGER, customer_id = VARCHAR, amount = DECIMAL, transaction_date = DATE',
  B: 'Column types: rep_id = VARCHAR, region = VARCHAR, total_sales = INTEGER',
  C: 'Column types: user_id = VARCHAR, tags = VARCHAR',
  D: 'Column types: signup_id = INTEGER, email = VARCHAR, signup_date = DATE',
};

// Corrected per the integrity-review feedback pass: the real execution
// engine is DuckDB (confirmed against pulsepoint-sql-execution-service in
// test_correctness_probe_liveprobe.js / test_milestone_problem_differs_liveprobe.js),
// not "standard MySQL syntax" as this prompt used to claim — a candidate
// writing correct, idiomatic MySQL could hit a dialect-specific engine error
// with no way to know it wasn't their mistake.
const DIALECT_NOTE =
  "Also mention, as part of your first message, that this environment runs DuckDB-flavored SQL (close to standard SQL) — if anything behaves unexpectedly, that's a platform quirk, not a mistake on their end, so they should flag it rather than assume they're wrong.";

const STEP_8 =
  '8. If asked about column datatypes, answer using the exact types given in the problem bank below — do not guess or restate from memory.';

function main() {
  console.log('\n=== Schema / dialect / label test ===\n');

  // -------------------------------------------------------------------------
  // Every problem letter gets the full bank, so each prompt must carry all four
  // "Column types:" lines — and specifically its own.
  // -------------------------------------------------------------------------
  console.log('Test 1: explicit column types present for every problem');
  for (const letter of ['A', 'B', 'C', 'D']) {
    const prompt = screeningFirstTurnSystem(letter);
    check(
      `Problem ${letter} prompt carries its own Column types line`,
      prompt.includes(EXPECTED_TYPES[letter]),
      EXPECTED_TYPES[letter].slice(0, 58) + '…'
    );
  }

  console.log('\nTest 2: all four type lines present in a single prompt (full bank)');
  const promptA = screeningFirstTurnSystem('A');
  for (const letter of ['A', 'B', 'C', 'D']) {
    check(`bank includes Problem ${letter} types`, promptA.includes(EXPECTED_TYPES[letter]));
  }

  // -------------------------------------------------------------------------
  console.log('\nTest 3: types are placed with the schema, ahead of the example rows');
  const typesIdx = promptA.indexOf(EXPECTED_TYPES.A);
  const tableIdx = promptA.indexOf(
    'Table: transactions (transaction_id, customer_id, amount, transaction_date)'
  );
  const rowsIdx = promptA.indexOf('101 | C1 | 250.00 | 2024-01-03');
  const askIdx = promptA.indexOf(
    'Ask: "Write a query to find each customer\'s most recent transaction."'
  );
  console.log(`  table @${tableIdx}, types @${typesIdx}, rows @${rowsIdx}, ask @${askIdx}`);
  check('types come after the Table line', tableIdx < typesIdx, `${tableIdx} < ${typesIdx}`);
  check('types come before the example rows', typesIdx < rowsIdx, `${typesIdx} < ${rowsIdx}`);
  check('types come before the Ask line', typesIdx < askIdx, `${typesIdx} < ${askIdx}`);

  // -------------------------------------------------------------------------
  console.log('\nTest 4: instruction step 8 (use the given types, do not guess)');
  check('step 8 present', promptA.includes(STEP_8), STEP_8.slice(0, 60) + '…');
  check('step 7 still present', promptA.includes('7. When you ask for their approach'));

  // -------------------------------------------------------------------------
  console.log('\nTest 5: SQL dialect note stated upfront');
  check('dialect note present', promptA.includes(DIALECT_NOTE), DIALECT_NOTE.slice(0, 60) + '…');
  check('dialect note names the real engine (DuckDB), not MySQL', promptA.includes('DuckDB') && !promptA.includes('MySQL'));
  check(
    'dialect note is in the closing Important paragraph',
    promptA.indexOf('## Important:') < promptA.indexOf(DIALECT_NOTE)
  );

  // -------------------------------------------------------------------------
  console.log('\nTest 6: first-turn guarantees still intact');
  check('problem pinning preserved', promptA.startsWith('The problem to present this session is Problem A'));
  check('practice link still in the prompt', promptA.includes('/?stage=screening&problem=A'));
  check(
    'still restricted to problem statement + approach request',
    promptA.includes('do not ask follow-up or pushback questions yourself')
  );
  check('problem bank heading intact', promptA.includes('## Problem bank (pick ONE per interview)'));

  // -------------------------------------------------------------------------
  console.log('\nTest 7: index.html problem label');
  check('label reads "Screening Problem:"', html.includes('<span class="problem-label">Screening Problem:</span>'));
  check(
    'bare "Problem:" label string no longer present',
    !html.includes('<span class="problem-label">Problem:</span>'),
    'old label removed'
  );

  // -------------------------------------------------------------------------
  console.log('\nTest 8: greeting wording is fixed and never cross-contaminates tracks');
  const screeningPrompt = screeningFirstTurnSystem('A');
  const milestonePrompt = milestonePresentSystem('basic');

  check(
    'screening prompt requires the exact "Welcome to the SQL screening." opening',
    screeningPrompt.includes('greet the candidate with exactly this opening: "Welcome to the SQL screening."')
  );
  check(
    'milestone prompt requires the exact "Welcome to the SQL interview." opening',
    milestonePrompt.includes('greet the candidate with exactly this opening sentence: "Welcome to the SQL interview."')
  );
  check(
    'milestone prompt explicitly forbids the word "screening" in its greeting',
    milestonePrompt.includes('Never use the word "screening"')
  );
  check(
    'screening prompt never says "welcome to the interview"',
    !screeningPrompt.toLowerCase().includes('welcome to the interview')
  );
  check(
    'milestone prompt never contains the literal phrase "SQL screening"',
    !milestonePrompt.includes('SQL screening')
  );

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
