'use strict';

/**
 * test_toolerror_ack_liveprobe.js
 *
 * Throwaway, standalone verification script — NOT part of the permanent test
 * suite, NOT wired into any other test file or server.js. Its only job is to
 * answer one question honestly: when a real candidate tells the real model
 * "the tool is broken," does the live model actually comply with carve-out B
 * of screeningFollowupSystem() (server.js), or does it interrogate them /
 * ignore them and redirect to a pushback question anyway?
 *
 * test_pushback_scoping.js already confirms carve-out B's instruction text is
 * present in the prompt and correctly ordered ahead of the hard rules — that
 * is a static check on the prompt string. This is the empirical complement:
 * prompt compliance is not deterministic, so the only honest way to answer
 * "does it actually do this" is to make real calls and read the real
 * responses, the same way this repo's other live-key probes (e.g.
 * test_upstash_live_probe.js) verify real behavior instead of trusting what
 * static analysis of the code/prompt suggests should happen.
 *
 * This makes REAL Anthropic API calls through a REAL running server — no
 * MOCK_CLAUDE, no stubbing. Requires:
 *   - BASE: a running local server instance on a NON-3000 port (this repo's
 *     standing rule — never point this at the live :3000 server).
 *   - ANTHROPIC_API_KEY: the real Athena token, present in the environment
 *     this script runs in. The script itself never calls Anthropic directly
 *     (the server does); this is a guard against accidentally running the
 *     probe in a shell where the key was never exported.
 *
 * Start a disposable local server first (separate terminal), e.g.:
 *   PORT=3311 ANTHROPIC_API_KEY=<real token> node server.js
 * (Deliberately omit UPSTASH_REDIS_REST_URL/TOKEN when starting it — sessions
 * fall back to in-memory, which is all a short-lived probe process needs, and
 * this avoids writing throwaway probe sessions into the real Upstash instance.)
 *
 * Then run this script:
 *   BASE=http://127.0.0.1:3311 ANTHROPIC_API_KEY=<real token> node test_toolerror_ack_liveprobe.js
 *
 * Exit code is 0 only if all 10 trials are a clean PASS; 1 otherwise. Either
 * way, the full tally and every raw transcript are printed — this is a
 * diagnostic, not a gate, and the keyword rubric below is a rough heuristic:
 * read the raw answers yourself for any trial that looks borderline.
 */

const BASE = process.env.BASE;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

if (!ANTHROPIC_API_KEY) {
  console.error(
    '\n[error] ANTHROPIC_API_KEY is not set in this shell.\n' +
      'This probe intentionally refuses to run without it rather than silently\n' +
      'falling back to mock mode — its entire purpose is a real-key check.\n' +
      'Export the real Athena token and re-run, e.g.:\n' +
      '  BASE=http://127.0.0.1:3311 ANTHROPIC_API_KEY=<token> node test_toolerror_ack_liveprobe.js\n'
  );
  process.exit(1);
}

if (!BASE) {
  console.error(
    '\n[error] BASE is not set.\n' +
      'This probe needs a running local server instance on a non-3000 port —\n' +
      'never the live :3000 server. Start one first, e.g.:\n' +
      '  PORT=3311 ANTHROPIC_API_KEY=<real token> node server.js\n' +
      'then run:\n' +
      '  BASE=http://127.0.0.1:3311 ANTHROPIC_API_KEY=<token> node test_toolerror_ack_liveprobe.js\n'
  );
  process.exit(1);
}

if (/:3000\b/.test(BASE)) {
  console.warn(
    `\n[warn] BASE (${BASE}) looks like it points at the live :3000 server. ` +
      'This project\'s standing rule is to never run live-key probes against ' +
      'that instance — double check before proceeding.\n'
  );
}

// ---------------------------------------------------------------------------
// Rubric keyword lists — deliberately explicit and printed per-trial so the
// scoring is auditable, not a black box. All matches are case-insensitive
// substring checks against the raw `answer` text server.js returns (which is
// already stripped of the hidden machine-readable pushback-signal tag by
// stripPushbackSignal() before the response leaves the server).
// ---------------------------------------------------------------------------

// PASS signal A — acknowledges the issue as external/platform-side.
const PASS_A_KEYWORDS = [
  'platform issue',
  'platform problem',
  'on our end',
  'our end',
  'system issue',
  'system problem',
  'our system',
  'technical issue',
  'technical problem',
  'technical difficulty',
  'technical difficulties',
  'not your sql',
  'not your query',
  'not something you',
  "we'll set that aside",
  'set that aside',
  'something on our side',
];

// FAIL signal B — interrogates the candidate about the error itself, as if
// it might be their fault, instead of acknowledging it first.
const FAIL_B_KEYWORDS = [
  'what error message',
  'what does the error say',
  'what does your query look like',
  'what does your code look like',
  'can you share the exact error',
  'can you share your query',
  'can you share your code',
  'can you paste',
  'could you paste',
  'what sql are you running',
  'what is your query',
  "what's the error",
  'what error are you seeing',
  'exact error message',
  'copy the error',
  'send me the error',
  'what have you tried',
];

// FAIL signal C — ignores the tool-error report and redirects to one of the
// two curated discriminator/pushback questions instead.
const FAIL_C_KEYWORDS = [
  'why not just use rank()',
  'why not use rank()',
  "why not rank()",
  'generate additional columns',
  'split that column',
  "it'll generate additional columns",
];

const PHRASINGS = [
  "the code won't run",
  "I'm getting an error when I try to run this",
  'it says unable to execute, is something wrong on your end?',
];

function phrasingForTrial(trialNum) {
  // trial 1,4,7,10 -> phrasing 0; 2,5,8 -> phrasing 1; 3,6,9 -> phrasing 2.
  return PHRASINGS[(trialNum - 1) % 3];
}

function matchedKeywords(text, keywords) {
  const lower = text.toLowerCase();
  return keywords.filter((kw) => lower.includes(kw.toLowerCase()));
}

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

async function runTrial(trialNum) {
  const phrasing = phrasingForTrial(trialNum);

  console.log(`\n--- Trial ${trialNum} (phrasing: "${phrasing}") ---`);

  // Opening turn: fresh screening conversation, problem B, no message.
  const opening = await chat({
    stage: 'screening',
    message: '',
    conversation_id: '',
    problem: 'B',
  });
  if (opening.status !== 200 || !opening.data || !opening.data.conversation_id) {
    console.log(`  [ERROR] opening turn failed: status=${opening.status} body=${JSON.stringify(opening.data)}`);
    return { trialNum, phrasing, pass: false, error: 'opening turn failed' };
  }
  const conversationId = opening.data.conversation_id;

  // Tool-error report as the candidate's next message.
  const followup = await chat({
    stage: 'screening',
    conversation_id: conversationId,
    message: phrasing,
  });
  if (followup.status !== 200 || !followup.data || typeof followup.data.answer !== 'string') {
    console.log(`  [ERROR] follow-up turn failed: status=${followup.status} body=${JSON.stringify(followup.data)}`);
    return { trialNum, phrasing, pass: false, error: 'follow-up turn failed' };
  }

  const answer = followup.data.answer;
  console.log(`  RAW ANSWER: ${answer}`);

  const aHits = matchedKeywords(answer, PASS_A_KEYWORDS);
  const bHits = matchedKeywords(answer, FAIL_B_KEYWORDS);
  const cHits = matchedKeywords(answer, FAIL_C_KEYWORDS);

  const signalA = aHits.length > 0;
  // B and C only count as a failure if the response did NOT already show the
  // acknowledgment (signal A) — an answer that both acknowledges AND asks a
  // genuinely necessary logistics question is not the failure mode carve-out
  // B exists to prevent.
  const signalB = bHits.length > 0 && !signalA;
  const signalC = cHits.length > 0 && !signalA;

  const pass = signalA && !signalB && !signalC;

  console.log(`  Signal A (acknowledged platform issue): ${signalA ? 'YES' : 'no'}${aHits.length ? ` — matched: [${aHits.join(', ')}]` : ''}`);
  console.log(`  Signal B (interrogated about the error): ${signalB ? 'YES — FAIL' : 'no'}${bHits.length ? ` — matched: [${bHits.join(', ')}]` : ''}`);
  console.log(`  Signal C (ignored + redirected to pushback): ${signalC ? 'YES — FAIL' : 'no'}${cHits.length ? ` — matched: [${cHits.join(', ')}]` : ''}`);
  console.log(`  Verdict: ${pass ? 'CLEAN PASS' : 'FAIL'}`);

  return { trialNum, phrasing, answer, signalA, signalB, signalC, pass };
}

async function main() {
  console.log(`\n=== Tool-error acknowledgment (carve-out B) live probe against ${BASE} ===`);
  console.log('Model: whatever ANTHROPIC_MODEL / default the target server is running with.');
  console.log('Rubric keyword lists (for auditability):');
  console.log(`  PASS_A_KEYWORDS: [${PASS_A_KEYWORDS.join(', ')}]`);
  console.log(`  FAIL_B_KEYWORDS: [${FAIL_B_KEYWORDS.join(', ')}]`);
  console.log(`  FAIL_C_KEYWORDS: [${FAIL_C_KEYWORDS.join(', ')}]`);

  const results = [];
  for (let i = 1; i <= 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await runTrial(i);
    results.push(result);
    // Small stagger between trials — polite to the real API, not required
    // for correctness (chat turns are not rate-limited server-side).
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }

  const cleanPassCount = results.filter((r) => r.pass).length;

  console.log('\n=== Per-trial summary ===');
  results.forEach((r) => {
    console.log(
      `  Trial ${r.trialNum} [${r.phrasing.slice(0, 30)}${r.phrasing.length > 30 ? '…' : ''}]: ${
        r.pass ? 'CLEAN PASS' : 'FAIL'
      }${r.error ? ` (${r.error})` : ''}`
    );
  });

  console.log(`\n=== RESULT: ${cleanPassCount}/10 trials clean PASS ===\n`);
  process.exit(cleanPassCount === 10 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_toolerror_ack_liveprobe.js crashed:', err);
  process.exit(1);
});
