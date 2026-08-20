'use strict';

/**
 * test_milestone_dialect_liveprobe.js
 *
 * Throwaway, standalone verification script — NOT part of the permanent test
 * suite, NOT wired into any other test file or server.js. Answers Charchit's
 * QA doc, Section 5 item 1: the Milestone track's first message never told
 * candidates that any standard SQL dialect works, unlike the Screening
 * track's first turn (screeningFirstTurnSystem()), which already volunteers
 * this. milestonePresentSystem() now mentions it as part of the very first
 * message of the conversation, mirroring the screening track's wording
 * verbatim so both tracks are consistent.
 *
 * This is a real-key check (prompt compliance is not deterministic) rather
 * than a static assertion on the prompt string — same philosophy as this
 * project's other live-probes. Since this never reaches grading, the mock
 * upstream is fine here (no real execution service / PULSEPOINT_API_KEY
 * needed) — only the chat call itself needs to be real.
 *
 * Requires a real ANTHROPIC_API_KEY and a running local server on a
 * non-3000 port. Start a disposable instance first, e.g.:
 *   PORT=3325 MOCK_CLAUDE=false UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js
 * (blanking the Upstash vars keeps this off the production Redis instance —
 * sessions fall back to in-memory, which is all a short-lived probe needs.
 * MOCK_CLAUDE must stay unset/false here — the whole point is a real call.)
 * Then run:
 *   BASE=http://127.0.0.1:3325 ANTHROPIC_API_KEY=<real token> node test_milestone_dialect_liveprobe.js
 *
 * Exit code is 0 only if all 5 trials mention the dialect note; 1 otherwise.
 * Either way, every raw answer and the final tally are printed — this is a
 * diagnostic, not a gate.
 *
 * Usage:  node test_milestone_dialect_liveprobe.js
 */

const BASE = process.env.BASE;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

if (!ANTHROPIC_API_KEY) {
  console.error(
    '\n[error] ANTHROPIC_API_KEY is not set in this shell.\n' +
      'This probe intentionally refuses to run without it rather than silently\n' +
      'falling back to mock mode — its entire purpose is a real-key check.\n' +
      'Export the real Athena token and re-run, e.g.:\n' +
      '  BASE=http://127.0.0.1:3325 ANTHROPIC_API_KEY=<token> node test_milestone_dialect_liveprobe.js\n'
  );
  process.exit(1);
}

if (!BASE) {
  console.error(
    '\n[error] BASE is not set.\n' +
      'This probe needs a running local server instance on a non-3000 port —\n' +
      'never the live :3000 server. Start one first, e.g.:\n' +
      "  PORT=3325 UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js\n" +
      'then run:\n' +
      '  BASE=http://127.0.0.1:3325 ANTHROPIC_API_KEY=<token> node test_milestone_dialect_liveprobe.js\n'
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

// Case-insensitive substring match, auditable and explicit.
// Corrected per the integrity-review feedback pass: the platform used to
// claim "standard MySQL syntax" while the real engine is DuckDB, so a
// candidate writing correct, idiomatic MySQL could hit a dialect-specific
// engine error with no way to know it wasn't their mistake. The prompt now
// names DuckDB explicitly instead of claiming broad MySQL/Postgres/SQL
// Server compatibility.
const DIALECT_KEYWORDS = ['duckdb'];

function mentionsDialect(answer) {
  const lower = answer.toLowerCase();
  return DIALECT_KEYWORDS.filter((kw) => lower.includes(kw));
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
  console.log(`\n--- Trial ${trialNum} ---`);

  const opening = await chat({ stage: 'milestone', message: '', conversation_id: '' });
  if (opening.status !== 200 || !opening.data || typeof opening.data.answer !== 'string') {
    console.log(`  [ERROR] opening turn failed: status=${opening.status} body=${JSON.stringify(opening.data)}`);
    return { trialNum, pass: false, error: 'opening turn failed' };
  }

  const answer = opening.data.answer;
  console.log(`  RAW ANSWER: ${answer}`);

  const hits = mentionsDialect(answer);
  const pass = hits.length > 0;
  console.log(`  Verdict: ${pass ? 'PASS' : 'FAIL'}${hits.length ? ` — matched: [${hits.join(', ')}]` : ''}`);

  return { trialNum, answer, pass, hits };
}

async function main() {
  console.log(`\n=== Milestone-track SQL-dialect live probe against ${BASE} ===`);
  console.log(`DIALECT_KEYWORDS: [${DIALECT_KEYWORDS.join(', ')}]`);

  const results = [];
  for (let i = 1; i <= 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await runTrial(i);
    results.push(result);
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }

  console.log('\n=== Per-trial summary ===');
  results.forEach((r) => {
    console.log(`  Trial ${r.trialNum}: ${r.pass ? 'PASS' : `FAIL${r.error ? ` (${r.error})` : ''}`}`);
  });

  const passCount = results.filter((r) => r.pass).length;
  console.log(`\n=== RESULT: ${passCount}/5 trials mentioned the SQL dialect note ===\n`);

  process.exit(passCount === 5 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_milestone_dialect_liveprobe.js crashed:', err);
  process.exit(1);
});
