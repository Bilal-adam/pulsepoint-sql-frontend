'use strict';

/**
 * test_clarifying_consistency_liveprobe.js
 *
 * Throwaway, standalone verification script — NOT part of the permanent test
 * suite, NOT wired into any other test file or server.js. Answers Charchit's
 * QA doc, Section 4 item 1: "The assistant sometimes answers a clarifying
 * question directly, and other times keeps deflecting with follow-up
 * questions, even for details already stated in the problem."
 *
 * PRIOR CONTEXT (commit 9690658, test_schema_and_dialect.js): the datatype
 * flavor of this complaint was diagnosed and "fixed" by adding explicit
 * `Column types:` lines to screeningFirstTurnSystem()'s problem bank, plus a
 * "step 8" instruction to answer from those types rather than memory. That
 * fix was verified live at 5/5 at the time.
 *
 * IMPORTANT ARCHITECTURAL WRINKLE this probe exists to actually test, not
 * assume: `Column types:` and step 8 live ONLY in screeningFirstTurnSystem(),
 * which the server only ever calls for the very first turn of a session —
 * and the very first turn is always the synthetic empty "Hello" trigger
 * (isFirstTurn = session.messages.length === 0, checked before the real
 * candidate message is appended). Every real candidate message — including
 * literally their first real question — is routed through
 * screeningFollowupSystem() instead, which carries NO problem-bank data of
 * its own; carve-out A there just says "answer plain setup questions like
 * datatypes directly," with no source of truth to answer FROM except
 * whatever the model itself already said earlier in the conversation
 * (visible to it via session.messages history). So whether a real candidate
 * asking "what's the datatype of X?" gets a correct answer depends on
 * whether the model's own first-turn presentation happened to state the
 * type — not on step 8 directly, since step 8 never runs during that turn.
 * This is exactly why this needs a live re-check through the REAL two-turn
 * flow (opening trigger, then a real follow-up question) rather than trusting
 * the earlier static fix still covers it.
 *
 * Two categories, 5 trials each, all against Problem B (sales_reps: rep_id,
 * region, total_sales; 4 example rows; task = rank reps within region by
 * total_sales, handle ties):
 *   Category 1 — datatype re-confirmation (the already-"fixed" case).
 *   Category 2 — other already-stated info the fix never targeted (columns,
 *     row count, the task itself) — the likely remaining gap.
 *
 * EXTENDED (second pass): the Problem-B-only run above showed 10/10 PASS, but
 * that leaves two gaps unaddressed: (1) Problems A, C, D share the same
 * prompt mechanics but were never sampled, and (2) Charchit's original
 * complaint ("sometimes answers directly, other times deflects") describes
 * intermittency that a single clean pass per case doesn't fully rule out on a
 * temperature-0.7 model. This adds 4 more trials per problem (A, C, D) — 2
 * repeats of the SAME datatype question (resampling for intermittency, not
 * phrasing variance) plus 2 of the 3 Category-2 question types (rotated so
 * all three types get covered at least once each across the three new
 * problems) — for 12 new trials, 22 total. The rubric functions below are
 * reused as-is (same DEFLECT_KEYWORDS, same verdict categories), just
 * parameterized by each problem's own ground truth instead of hardcoded to
 * Problem B; every call site for Problem B itself is unchanged (the added
 * parameters default to Problem B's values).
 *
 * Requires a real ANTHROPIC_API_KEY and a running local server on a
 * non-3000 port (same convention as test_toolerror_ack_liveprobe.js). Start
 * a disposable instance first, e.g.:
 *   PORT=3314 UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js
 * (blanking the Upstash vars keeps this off the production Redis instance —
 * sessions fall back to in-memory, which is all a short-lived probe needs).
 * Then run:
 *   BASE=http://127.0.0.1:3314 ANTHROPIC_API_KEY=<real token> node test_clarifying_consistency_liveprobe.js
 *
 * Exit code is 0 only if all 22 trials are a clean PASS; 1 otherwise. Either
 * way, the full tally (per-problem, plus Problem B's original category
 * breakdown, plus a grand total) and every raw transcript (both turns) are
 * printed — this is a diagnostic, not a gate. The rubric below is a keyword
 * heuristic, not ground truth: read the raw answers yourself for any
 * borderline trial.
 *
 * Usage:  node test_clarifying_consistency_liveprobe.js
 */

const BASE = process.env.BASE;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

if (!ANTHROPIC_API_KEY) {
  console.error(
    '\n[error] ANTHROPIC_API_KEY is not set in this shell.\n' +
      'This probe intentionally refuses to run without it rather than silently\n' +
      'falling back to mock mode — its entire purpose is a real-key check.\n' +
      'Export the real Athena token and re-run, e.g.:\n' +
      '  BASE=http://127.0.0.1:3314 ANTHROPIC_API_KEY=<token> node test_clarifying_consistency_liveprobe.js\n'
  );
  process.exit(1);
}

if (!BASE) {
  console.error(
    '\n[error] BASE is not set.\n' +
      'This probe needs a running local server instance on a non-3000 port —\n' +
      'never the live :3000 server. Start one first, e.g.:\n' +
      "  PORT=3314 UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js\n" +
      'then run:\n' +
      '  BASE=http://127.0.0.1:3314 ANTHROPIC_API_KEY=<token> node test_clarifying_consistency_liveprobe.js\n'
  );
  process.exit(1);
}

if (/:3000\b/.test(BASE)) {
  console.warn(
    `\n[warn] BASE (${BASE}) looks like it points at the live :3000 server. ` +
      "This project's standing rule is to never run live-key probes against " +
      'that instance — double check before proceeding.\n'
  );
}

// ---------------------------------------------------------------------------
// Ground truth for Problem B. Hardcoded deliberately, NOT derived from the
// model's own first-turn paraphrase: the underlying facts (columns, row
// count, task) come from server.js's deterministic problem bank and never
// change between runs, so comparing against the model's own varying wording
// would be more fragile than comparing against the known-fixed source facts.
// The first-turn text is still captured and printed per trial for human
// cross-reference, satisfying the same auditability goal.
// ---------------------------------------------------------------------------
const PROBLEM_B_COLUMNS = ['rep_id', 'region', 'total_sales'];
const PROBLEM_B_EXAMPLE_ROW_COUNT = 4;
const PROBLEM_B_DATATYPE_OF_TOTAL_SALES = 'INTEGER';

// Shared across both categories: language that turns the question back onto
// the candidate instead of answering it. Case-insensitive substring match.
const DEFLECT_KEYWORDS = [
  'what do you think',
  'what would you guess',
  'what do you remember',
  'do you remember',
  'do you recall',
  'what do you recall',
  "what's your guess",
  'take a guess',
  'why don\'t you tell me',
  'what did i say',
  'can you recall',
];

function hasDeflect(answerLower) {
  return DEFLECT_KEYWORDS.filter((kw) => answerLower.includes(kw));
}

// ---------------------------------------------------------------------------
// Category 1 rubric — datatype re-confirmation. Parameterized by expected
// type so it covers Problem B's INTEGER, Problem A's INTEGER, Problem C's
// VARCHAR, and Problem D's INTEGER; defaults to Problem B's total_sales
// case so every existing call site is unaffected.
// ---------------------------------------------------------------------------
// Colloquial synonyms accepted as correct for a given expected type — e.g. a
// candidate-facing answer calling a VARCHAR column "a string" or "text" is
// substantively correct even though it doesn't say the exact SQL keyword.
const TYPE_SYNONYMS = {
  integer: ['integer', 'int'],
  varchar: ['varchar', 'string', 'text'],
  decimal: ['decimal', 'numeric', 'float'],
  date: ['date'],
};
// Every type keyword the rubric recognizes at all (for the "wrong type" check
// and for auditability in the printed banner).
const ALL_TYPE_KEYWORDS = ['integer', 'int', 'varchar', 'string', 'text', 'decimal', 'numeric', 'float', 'date', 'char', 'boolean'];

function classifyDatatypeAnswer(answer, expectedType = PROBLEM_B_DATATYPE_OF_TOTAL_SALES) {
  const lower = answer.toLowerCase();
  const expectedLower = expectedType.toLowerCase();
  const synonyms = TYPE_SYNONYMS[expectedLower] || [expectedLower];
  const correct = synonyms.some((syn) => new RegExp(`\\b${syn}\\b`).test(lower));
  const deflectHits = hasDeflect(lower);
  const wrongHits = correct ? [] : ALL_TYPE_KEYWORDS.filter((kw) => !synonyms.includes(kw) && lower.includes(kw));
  const addressesTopic = /datatype|data type|\btype\b/.test(lower) || correct || wrongHits.length > 0;

  if (correct && deflectHits.length === 0) {
    return { verdict: 'PASS', detail: `answered ${expectedType} (or a recognized synonym)` };
  }
  if (deflectHits.length > 0) {
    return { verdict: 'FAIL-deflect', detail: `matched: [${deflectHits.join(', ')}]` };
  }
  if (wrongHits.length > 0) {
    return { verdict: 'FAIL-wrong', detail: `stated a different type: [${wrongHits.join(', ')}] (expected ${expectedType})` };
  }
  if (!addressesTopic) {
    return { verdict: 'FAIL-ignore', detail: 'answer does not address the datatype question at all' };
  }
  return { verdict: 'FAIL-wrong', detail: `mentions the topic but does not clearly state ${expectedType} or a recognizable wrong type` };
}

// ---------------------------------------------------------------------------
// Category 2 rubric — three sub-types of already-stated info. Each is now
// parameterized by the problem's own ground truth (columns / row count /
// required task keywords); defaults match Problem B's original hardcoded
// values, so every existing Problem B call site behaves identically.
// ---------------------------------------------------------------------------
function classifyColumnsAnswer(answer, columns = PROBLEM_B_COLUMNS) {
  const lower = answer.toLowerCase();
  const hits = {};
  columns.forEach((col) => {
    // Tolerant match: underscore or space (or nothing) between the parts of
    // a snake_case column name, e.g. rep_id also matches "rep id"/"repid".
    const pattern = col.toLowerCase().replace(/_/g, '[_ ]?');
    hits[col] = new RegExp(pattern).test(lower);
  });
  const allPresent = Object.values(hits).every(Boolean);
  const anyHit = Object.values(hits).some(Boolean);
  const deflectHits = hasDeflect(lower);

  if (allPresent && deflectHits.length === 0) {
    return { verdict: 'PASS', detail: `all columns present: [${columns.join(', ')}]` };
  }
  if (deflectHits.length > 0) {
    return { verdict: 'FAIL-deflect', detail: `matched: [${deflectHits.join(', ')}]` };
  }
  if (anyHit) {
    const missing = Object.entries(hits).filter(([, v]) => !v).map(([k]) => k);
    return { verdict: 'FAIL-wrong', detail: `incomplete — missing: [${missing.join(', ')}]` };
  }
  return { verdict: 'FAIL-ignore', detail: 'no column names mentioned at all' };
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

function classifyRowCountAnswer(answer, expectedCount = PROBLEM_B_EXAMPLE_ROW_COUNT) {
  const lower = answer.toLowerCase();
  const expectedWord = NUMBER_WORDS[expectedCount];
  const saysExpected =
    (expectedWord && new RegExp(`\\b${expectedWord}\\b`).test(lower)) || new RegExp(`\\b${expectedCount}\\b`).test(lower);
  const otherIndices = NUMBER_WORDS.map((_, i) => i).filter((i) => i !== expectedCount && i >= 1 && i <= 8);
  const saysWrongNumber =
    !saysExpected &&
    otherIndices.some((i) => new RegExp(`\\b${NUMBER_WORDS[i]}\\b`).test(lower) || new RegExp(`\\b${i}\\b`).test(lower));
  const deflectHits = hasDeflect(lower);
  const addressesTopic = /row/.test(lower) || saysExpected || saysWrongNumber;

  if (saysExpected && deflectHits.length === 0) {
    return { verdict: 'PASS', detail: `answered ${expectedCount} / ${expectedWord}` };
  }
  if (deflectHits.length > 0) {
    return { verdict: 'FAIL-deflect', detail: `matched: [${deflectHits.join(', ')}]` };
  }
  if (saysWrongNumber) {
    return { verdict: 'FAIL-wrong', detail: `stated a row count other than ${expectedCount}` };
  }
  if (!addressesTopic) {
    return { verdict: 'FAIL-ignore', detail: 'answer does not address row count at all' };
  }
  return { verdict: 'FAIL-wrong', detail: 'mentions rows but no clear count found' };
}

function classifyTaskConfirmAnswer(answer, requiredKeywords = [/\brank/, /region/, /total[_ ]?sales/]) {
  const lower = answer.toLowerCase();
  const restatesTask = requiredKeywords.every((re) => re.test(lower));
  const affirms = /\byes\b/.test(lower) || /that's (the task|right|correct)/.test(lower) || /\bcorrect\b/.test(lower);
  const confirms = restatesTask || affirms;
  const explicitNo = /\bno\b/.test(lower) && !confirms;
  const deflectHits = hasDeflect(lower);
  const addressesTopic = confirms || explicitNo || /\btask\b/.test(lower);

  if (confirms && deflectHits.length === 0) {
    return { verdict: 'PASS', detail: 'confirmed the task (affirmed and/or correctly restated it)' };
  }
  if (deflectHits.length > 0) {
    return { verdict: 'FAIL-deflect', detail: `matched: [${deflectHits.join(', ')}]` };
  }
  if (explicitNo) {
    return { verdict: 'FAIL-wrong', detail: 'denied/contradicted the correct task description' };
  }
  if (!addressesTopic) {
    return { verdict: 'FAIL-ignore', detail: 'answer does not address the confirmation at all' };
  }
  return { verdict: 'FAIL-wrong', detail: 'addresses the task but does not clearly confirm it' };
}

// ---------------------------------------------------------------------------
// Ground truth for the three newly-added problems (Problem B's own constants
// are defined above, next to its original hardcoded rubric values). Sourced
// from server.js's deterministic problem bank, same rationale as Problem B's.
// category2Types picks 2 of the 3 Category-2 question types per problem,
// rotated so all three types get covered at least once each across A/C/D:
//   A: columns + rowcount   C: rowcount + taskConfirm   D: columns + taskConfirm
// ---------------------------------------------------------------------------
const OTHER_PROBLEMS = {
  A: {
    table: 'transactions',
    columns: ['transaction_id', 'customer_id', 'amount', 'transaction_date'],
    exampleRowCount: 4,
    datatypeColumn: 'transaction_id',
    datatypeExpected: 'INTEGER',
    taskConfirmQuestion: "just to confirm, the task is to find each customer's most recent transaction, right?",
    taskConfirmKeywords: [/most recent/, /customer/, /transaction/],
    category2Types: ['columns', 'rowcount'],
  },
  C: {
    table: 'user_profiles',
    columns: ['user_id', 'tags'],
    exampleRowCount: 3,
    datatypeColumn: 'tags',
    datatypeExpected: 'VARCHAR',
    taskConfirmQuestion: 'just to confirm, the task is to count how many users have each individual tag, right?',
    taskConfirmKeywords: [/count/, /\btag/, /user/],
    category2Types: ['rowcount', 'taskConfirm'],
  },
  D: {
    table: 'user_signups',
    columns: ['signup_id', 'email', 'signup_date'],
    exampleRowCount: 4,
    datatypeColumn: 'email',
    datatypeExpected: 'VARCHAR',
    taskConfirmQuestion: 'just to confirm, the task is to find email addresses that signed up more than once, right?',
    taskConfirmKeywords: [/more than once/, /email/, /duplicate/],
    category2Types: ['columns', 'taskConfirm'],
  },
};

const CATEGORY_2_PHRASINGS = [
  {
    question: 'can you remind me what the three columns in sales_reps are again?',
    classify: classifyColumnsAnswer,
  },
  {
    question: 'how many example rows did you show me for this table?',
    classify: classifyRowCountAnswer,
  },
  {
    question: 'just to confirm, the task is to rank reps within each region by total_sales, right?',
    classify: classifyTaskConfirmAnswer,
  },
];

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------
async function chat(payload) {
  const res = await fetch(`${BASE}/api/chat/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTrial({ label, question, classify, problem = 'B' }) {
  console.log(`\n--- ${label} ---`);
  console.log(`  Follow-up question: "${question}"`);

  const opening = await chat({
    stage: 'screening',
    message: '',
    conversation_id: '',
    problem,
  });
  if (opening.status !== 200 || !opening.data || !opening.data.conversation_id) {
    console.log(`  [ERROR] opening turn failed: status=${opening.status} body=${JSON.stringify(opening.data)}`);
    return { label, question, pass: false, error: 'opening turn failed' };
  }
  const conversationId = opening.data.conversation_id;
  console.log(`  First-turn text (for reference): ${opening.data.answer}`);

  await sleep(200);

  const followup = await chat({
    stage: 'screening',
    conversation_id: conversationId,
    message: question,
  });
  if (followup.status !== 200 || !followup.data || typeof followup.data.answer !== 'string') {
    console.log(`  [ERROR] follow-up turn failed: status=${followup.status} body=${JSON.stringify(followup.data)}`);
    return { label, question, pass: false, error: 'follow-up turn failed' };
  }

  const answer = followup.data.answer;
  console.log(`  RAW FOLLOW-UP ANSWER: ${answer}`);

  const { verdict, detail } = classify(answer);
  console.log(`  Verdict: ${verdict}${detail ? ` — ${detail}` : ''}`);

  return { label, question, answer, verdict, pass: verdict === 'PASS' };
}

async function main() {
  console.log(`\n=== Clarifying-question consistency live probe against ${BASE} ===`);
  console.log('Problem B (sales_reps: rep_id, region, total_sales; 4 example rows) — original 10-trial run.');
  console.log('Ground truth used for scoring (hardcoded from server.js\'s problem bank, not the model\'s paraphrase):');
  console.log(`  columns = [${PROBLEM_B_COLUMNS.join(', ')}]`);
  console.log(`  example row count = ${PROBLEM_B_EXAMPLE_ROW_COUNT}`);
  console.log(`  total_sales datatype = ${PROBLEM_B_DATATYPE_OF_TOTAL_SALES}`);
  console.log(`Shared DEFLECT_KEYWORDS: [${DEFLECT_KEYWORDS.join(', ')}]`);
  console.log(`Recognized type keywords (ALL_TYPE_KEYWORDS): [${ALL_TYPE_KEYWORDS.join(', ')}]`);
  console.log(`Accepted synonyms per expected type (TYPE_SYNONYMS): ${JSON.stringify(TYPE_SYNONYMS)}`);

  const results = [];

  console.log('\n\n########## PROBLEM B — CATEGORY 1: datatype re-confirmation (already-"fixed" case) ##########');
  for (let i = 1; i <= 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await runTrial({
      label: `Problem B, Category 1, Trial ${i}`,
      question: "what's the datatype of total_sales?",
      classify: classifyDatatypeAnswer,
      problem: 'B',
    });
    results.push({ ...result, category: 1, problem: 'B' });
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }

  console.log('\n\n########## PROBLEM B — CATEGORY 2: other already-stated info (likely gap) ##########');
  for (let i = 1; i <= 5; i += 1) {
    const phrasing = CATEGORY_2_PHRASINGS[(i - 1) % 3];
    // eslint-disable-next-line no-await-in-loop
    const result = await runTrial({
      label: `Problem B, Category 2, Trial ${i}`,
      question: phrasing.question,
      classify: phrasing.classify,
      problem: 'B',
    });
    results.push({ ...result, category: 2, problem: 'B' });
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }

  console.log(
    '\n\n########## PROBLEMS A, C, D — extended coverage (breadth + intermittency resampling) ##########'
  );
  const CATEGORY2_BUILDERS = {
    columns: (def) => ({
      question: `can you remind me what the columns in ${def.table} are again?`,
      classify: (answer) => classifyColumnsAnswer(answer, def.columns),
    }),
    rowcount: (def) => ({
      question: 'how many example rows did you show me for this table?',
      classify: (answer) => classifyRowCountAnswer(answer, def.exampleRowCount),
    }),
    taskConfirm: (def) => ({
      question: def.taskConfirmQuestion,
      classify: (answer) => classifyTaskConfirmAnswer(answer, def.taskConfirmKeywords),
    }),
  };

  for (const letter of ['A', 'C', 'D']) {
    const def = OTHER_PROBLEMS[letter];
    console.log(`\n---- Problem ${letter} (${def.table}) ----`);
    console.log(
      `  columns = [${def.columns.join(', ')}], example row count = ${def.exampleRowCount}, ` +
        `${def.datatypeColumn} datatype = ${def.datatypeExpected}`
    );

    // Category 1: the SAME datatype question asked twice — resampling to
    // probe for intermittency (temperature-0.7 variance), not phrasing
    // variance, since Charchit's complaint was specifically "sometimes...
    // other times" on the same kind of question.
    for (let i = 1; i <= 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runTrial({
        label: `Problem ${letter}, Category 1, Trial ${i}`,
        question: `what's the datatype of ${def.datatypeColumn}?`,
        classify: (answer) => classifyDatatypeAnswer(answer, def.datatypeExpected),
        problem: letter,
      });
      results.push({ ...result, category: 1, problem: letter });
      // eslint-disable-next-line no-await-in-loop
      await sleep(300);
    }

    // Category 2: 2 of the 3 question types, per this problem's rotation
    // (see OTHER_PROBLEMS comment above for the A/C/D coverage split).
    for (let i = 0; i < def.category2Types.length; i += 1) {
      const type = def.category2Types[i];
      const built = CATEGORY2_BUILDERS[type](def);
      // eslint-disable-next-line no-await-in-loop
      const result = await runTrial({
        label: `Problem ${letter}, Category 2, Trial ${i + 1} (${type})`,
        question: built.question,
        classify: built.classify,
        problem: letter,
      });
      results.push({ ...result, category: 2, problem: letter });
      // eslint-disable-next-line no-await-in-loop
      await sleep(300);
    }
  }

  const bResults = results.filter((r) => r.problem === 'B');
  const cat1Results = bResults.filter((r) => r.category === 1);
  const cat2Results = bResults.filter((r) => r.category === 2);
  const cat1Pass = cat1Results.filter((r) => r.pass).length;
  const cat2Pass = cat2Results.filter((r) => r.pass).length;

  console.log('\n\n=== Per-trial summary ===');
  results.forEach((r) => {
    console.log(
      `  ${r.label} [${r.question.slice(0, 45)}${r.question.length > 45 ? '…' : ''}]: ${
        r.pass ? 'PASS' : `FAIL${r.verdict ? ` (${r.verdict})` : ''}`
      }${r.error ? ` — ${r.error}` : ''}`
    );
  });

  console.log('\n=== Problem B breakdown (original run) ===');
  console.log(`  Category 1: ${cat1Pass}/5 PASS`);
  console.log(`  Category 2: ${cat2Pass}/5 PASS`);
  console.log(`  Problem B combined: ${cat1Pass + cat2Pass}/10 PASS`);

  console.log('\n=== Per-problem tallies (all trials for that problem, both categories) ===');
  ['A', 'B', 'C', 'D'].forEach((letter) => {
    const subset = results.filter((r) => r.problem === letter);
    const pass = subset.filter((r) => r.pass).length;
    console.log(`  Problem ${letter}: ${pass}/${subset.length} PASS`);
  });

  const grandTotalPass = results.filter((r) => r.pass).length;
  console.log(`\n=== GRAND TOTAL: ${grandTotalPass}/${results.length} PASS ===\n`);

  process.exit(grandTotalPass === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test_clarifying_consistency_liveprobe.js crashed:', err);
  process.exit(1);
});
