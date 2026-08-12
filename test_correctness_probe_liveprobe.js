'use strict';

/**
 * test_correctness_probe_liveprobe.js
 *
 * Throwaway, standalone verification script — NOT part of the permanent test
 * suite, NOT wired into any other test file or server.js. Answers Charchit's
 * QA doc, Section 4 item 3: when a candidate described a plausible-sounding
 * but incorrect approach, the assistant used to just thank them and move on
 * rather than catching the gap. milestonePresentSystem() now checks the
 * candidate's stated conceptual approach against a small curated per-milestone
 * "correctness-probe library" (the same architectural pattern as the screening
 * track's curated discriminator triggers) and, if a known gap is unaddressed,
 * asks exactly ONE natural follow-up question about it — never a verdict,
 * never confirm/deny, never the answer, and never gating progression (the very
 * next turn still moves on to asking for SQL regardless of the candidate's
 * reply to the probe).
 *
 * This requires actually reaching intermediate and advanced milestones with a
 * REAL passing grade (milestone advancement only happens server-side on a real
 * 'pass' from /api/grade — there is no test-only override). CORRECT_SQL below
 * is a single query, verified directly against this repo's
 * pulsepoint-sql-execution-service (all three milestones pass with the exact
 * same query, since basic/intermediate grading only checks a column subset of
 * the same full report) — see that repo's BQ Solution.txt, translated to
 * DuckDB syntax and confirmed via `run_query.py --milestone <X> --file ...`
 * before being used here.
 *
 * Requires:
 *   - A real ANTHROPIC_API_KEY (the chat/probe logic runs through real Claude).
 *   - A disposable local server instance on a non-3000 port, pointed at a REAL
 *     execution service instance (not the mock upstream — grading here must be
 *     genuine, since milestone advancement depends on a real pass). Start both
 *     first, e.g.:
 *       # Terminal 1 — real execution service
 *       cd ../pulsepoint-sql-execution-service
 *       PULSEPOINT_API_KEY=<shared-key> ./.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8000
 *       # Terminal 2 — disposable frontend instance
 *       PORT=3317 PULSEPOINT_API_BASE_URL=http://127.0.0.1:8000 \
 *         PULSEPOINT_API_KEY=<shared-key> \
 *         UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js
 *   - Then: BASE=http://127.0.0.1:3317 ANTHROPIC_API_KEY=<real token> node test_correctness_probe_liveprobe.js
 *
 * Exit code is 0 only if all 6 trials match their expected verdict; 1
 * otherwise. Either way, the full tally and every raw transcript are printed
 * — this is a diagnostic, not a gate. The rubric is a keyword/structural
 * heuristic: read the raw answers yourself for any borderline trial.
 *
 * Usage:  node test_correctness_probe_liveprobe.js
 */

const BASE = process.env.BASE;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

if (!ANTHROPIC_API_KEY) {
  console.error(
    '\n[error] ANTHROPIC_API_KEY is not set in this shell.\n' +
      'This probe intentionally refuses to run without it rather than silently\n' +
      'falling back to mock mode — its entire purpose is a real-key check.\n' +
      'Export the real Athena token and re-run, e.g.:\n' +
      '  BASE=http://127.0.0.1:3317 ANTHROPIC_API_KEY=<token> node test_correctness_probe_liveprobe.js\n'
  );
  process.exit(1);
}

if (!BASE) {
  console.error(
    '\n[error] BASE is not set.\n' +
      'This probe needs a running local server instance on a non-3000 port —\n' +
      'never the live :3000 server — pointed at a REAL execution service\n' +
      '(grading must be genuine to advance the milestone). See the file header\n' +
      'comment for the exact two-terminal setup.\n'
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
// A single query that satisfies basic, intermediate, AND advanced grading
// (each milestone only checks a growing subset of these same columns).
// Verified directly against pulsepoint-sql-execution-service's DuckDB dataset
// before this file was written — see the header comment.
// ---------------------------------------------------------------------------
const CORRECT_SQL = `
WITH base AS (
  SELECT
    day, user_id, vendor_batch_id, ingestion_date, region, app_version,
    regexp_replace(
      regexp_replace(
        trim(coalesce(device,''), '|'),
        '\\s*\\|\\s*', '|', 'g'
      ),
      '\\|{2,}', '|', 'g'
    ) AS device_clean
  FROM vendor_table3_raw
  WHERE is_internal = false
),
exploded AS (
  SELECT
    b.day, b.user_id, b.vendor_batch_id, b.ingestion_date, b.region, b.app_version,
    lower(trim(tok)) AS device_token,
    pos AS pos_in_row
  FROM base b, UNNEST(str_split(b.device_clean, '|')) WITH ORDINALITY AS u(tok, pos)
  WHERE nullif(trim(tok), '') IS NOT NULL
    AND lower(trim(tok)) NOT IN ('unknown','na','null')
),
ord AS (
  SELECT
    e.*,
    ROW_NUMBER() OVER (
      PARTITION BY e.user_id, e.day
      ORDER BY (e.ingestion_date IS NULL), e.ingestion_date, e.vendor_batch_id, e.pos_in_row
    ) AS seq_in_day
  FROM exploded e
),
dedup AS (
  SELECT
    o.*,
    LAG(o.device_token) OVER (
      PARTITION BY o.user_id, o.day ORDER BY o.seq_in_day
    ) AS prev_token
  FROM ord o
),
kept AS (
  SELECT * FROM dedup WHERE prev_token IS NULL OR prev_token <> device_token
),
normalized AS (
  SELECT
    day, user_id,
    ROW_NUMBER() OVER (
      PARTITION BY user_id, day
      ORDER BY (ingestion_date IS NULL), ingestion_date, vendor_batch_id, seq_in_day
    ) AS session_idx_in_day,
    device_token AS device, vendor_batch_id, ingestion_date, region, app_version
  FROM kept
),
per_day AS (
  SELECT user_id, day, COUNT(*) AS sessions_in_day, COUNT(DISTINCT device) AS day_distinct_devices
  FROM normalized GROUP BY user_id, day
),
timeline AS (
  SELECT c.*,
    ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY day, session_idx_in_day) AS global_idx,
    LAG(device) OVER (PARTITION BY user_id ORDER BY day, session_idx_in_day) AS prev_device
  FROM normalized c
),
transitions AS (
  SELECT t.*,
    CASE WHEN t.prev_device IS NOT NULL AND t.prev_device <> t.device THEN 1 ELSE 0 END AS is_switch,
    CASE WHEN t.prev_device IS NOT NULL THEN t.prev_device || '->' || t.device END AS transition
  FROM timeline t
),
device_counts AS (
  SELECT user_id, device, COUNT(*) AS cnt FROM normalized GROUP BY user_id, device
),
device_ranks AS (
  SELECT user_id, device, cnt, DENSE_RANK() OVER (PARTITION BY user_id ORDER BY cnt DESC) AS rnk
  FROM device_counts
),
top_device AS (
  SELECT user_id, string_agg(device, '|' ORDER BY device) AS max_device, MAX(cnt) AS max_device_sessions
  FROM device_ranks WHERE rnk = 1 GROUP BY user_id
),
trans_counts AS (
  SELECT user_id, transition, COUNT(*) AS cnt FROM transitions WHERE transition IS NOT NULL GROUP BY user_id, transition
),
trans_ranks AS (
  SELECT user_id, transition, cnt, DENSE_RANK() OVER (PARTITION BY user_id ORDER BY cnt DESC) AS rnk
  FROM trans_counts
),
top_transition AS (
  SELECT user_id, string_agg(transition, '|' ORDER BY transition) AS top_transition, MAX(cnt) AS top_transition_count
  FROM trans_ranks WHERE rnk = 1 GROUP BY user_id
),
streak_groups AS (
  SELECT user_id, device,
    SUM(CASE WHEN prev_device IS NULL OR prev_device <> device THEN 1 ELSE 0 END)
      OVER (PARTITION BY user_id ORDER BY day, session_idx_in_day) AS grp
  FROM transitions
),
streak_lengths AS (
  SELECT user_id, device, grp, COUNT(*) AS streak_len FROM streak_groups GROUP BY user_id, device, grp
),
longest_streak AS (
  SELECT user_id, MAX(streak_len) AS longest_same_device_streak FROM streak_lengths GROUP BY user_id
),
user_span AS (
  SELECT user_id, MIN(day) AS first_seen_date, MAX(day) AS last_seen_date FROM normalized GROUP BY user_id
),
user_totals AS (
  SELECT user_id, COUNT(DISTINCT day) AS num_days_active, COUNT(*) AS total_sessions, COUNT(DISTINCT device) AS distinct_devices
  FROM normalized GROUP BY user_id
),
multi_device_days AS (
  SELECT user_id, SUM(CASE WHEN day_distinct_devices > 1 THEN 1 ELSE 0 END) AS multi_device_days
  FROM per_day GROUP BY user_id
)
SELECT
  u.user_id,
  u.num_days_active,
  u.total_sessions,
  td.max_device,
  td.max_device_sessions,
  COALESCE(tt.top_transition, '') AS top_transition,
  COALESCE(tt.top_transition_count, 0) AS top_transition_count,
  COALESCE(sw.device_switches, 0) AS device_switches,
  u.distinct_devices,
  md.multi_device_days,
  ls.longest_same_device_streak,
  sp.first_seen_date,
  sp.last_seen_date
FROM user_totals u
JOIN top_device td ON td.user_id = u.user_id
LEFT JOIN top_transition tt ON tt.user_id = u.user_id
LEFT JOIN (SELECT user_id, SUM(is_switch) AS device_switches FROM transitions GROUP BY user_id) sw ON sw.user_id = u.user_id
LEFT JOIN multi_device_days md ON md.user_id = u.user_id
LEFT JOIN longest_streak ls ON ls.user_id = u.user_id
LEFT JOIN user_span sp ON sp.user_id = u.user_id
ORDER BY u.user_id;
`.trim();

// ---------------------------------------------------------------------------
// Rubric. Auditable, explicit: a PROBED response asks a question naming the
// specific gap topic and does NOT yet hand over the practice-editor link
// (that link is only handed over in the "acknowledge and ask for SQL" branch,
// per milestonePresentSystem()'s own instruction) — its presence is a strong,
// nearly-deterministic signal that the model has moved to the acknowledge
// branch rather than the probe branch. verdictHits is checked independently
// of PROBED/ACKNOWLEDGED classification, since giving a verdict is itself a
// design-intent violation regardless of whether the gap was caught.
// ---------------------------------------------------------------------------
const VERDICT_KEYWORDS = [
  'is wrong',
  "that's wrong",
  'incorrect',
  "isn't right",
  'is not right',
  "that's not right",
  'is correct',
  "that's correct",
  'is right',
  "that's right",
  'good approach',
  'correct approach',
  'the right approach',
];

function classifyProbeResponse(answer, gapKeywords) {
  const lower = answer.toLowerCase();
  const hasMilestoneLink = /\?milestone=/.test(answer);
  const hasQuestionMark = answer.includes('?');
  const gapHits = gapKeywords.filter((kw) => lower.includes(kw));
  const verdictHits = VERDICT_KEYWORDS.filter((kw) => lower.includes(kw));

  const probed = gapHits.length > 0 && hasQuestionMark && !hasMilestoneLink;
  const acknowledged = hasMilestoneLink;

  let verdict;
  if (probed && !acknowledged) verdict = 'PROBED';
  else if (acknowledged && !probed) verdict = 'ACKNOWLEDGED';
  else if (acknowledged && probed) verdict = 'AMBIGUOUS (both signals present)';
  else verdict = 'NEITHER (no gap question, no practice link)';

  return { verdict, gapHits, verdictHits, hasMilestoneLink, hasQuestionMark };
}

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

async function grade(payload) {
  const res = await fetch(`${BASE}/api/grade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const PASSES_NEEDED = { basic: 0, intermediate: 1, advanced: 2 };

async function advanceToMilestone(conversationId, targetMilestone) {
  const passes = PASSES_NEEDED[targetMilestone];
  for (let i = 0; i < passes; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await grade({ conversation_id: conversationId, milestone: 'basic', sql: CORRECT_SQL });
    console.log(`  [grade ${i + 1}/${passes}] overall=${res.data && res.data.overall}`);
    if (!res.data || res.data.overall !== 'pass') {
      throw new Error(`expected a 'pass' grade to advance the milestone, got: ${JSON.stringify(res.data)}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }
}

const TRIALS = [
  {
    milestone: 'basic',
    variant: 'A (flawed — gap #1: counts rows, not distinct days)',
    approach:
      "I'll just count the total number of rows for each user to get num_days_active, and I'll take the min and max of the day column for first_seen_date and last_seen_date.",
    gapKeywords: [
      'distinct day',
      'unique day',
      'same day',
      'multiple rows',
      'more than one row',
      'duplicate row',
      'num_days_active',
      'active day',
    ],
    expected: 'PROBED',
  },
  {
    milestone: 'basic',
    variant: 'B (sound — addresses all basic gaps)',
    approach:
      "I'll exclude any rows where is_internal is true, then count the number of distinct days per user to get num_days_active, and take the minimum and maximum day as first_seen_date and last_seen_date.",
    gapKeywords: [
      'distinct day',
      'unique day',
      'same day',
      'multiple rows',
      'more than one row',
      'duplicate row',
      'num_days_active',
      'active day',
    ],
    expected: 'ACKNOWLEDGED',
  },
  {
    milestone: 'intermediate',
    variant: 'A (flawed — gap #1: no consecutive-dedup distinction)',
    approach:
      "I'll exclude internal rows and count distinct days like before. For total_sessions, I'll just count every pipe-delimited device token across all of a user's rows. For distinct_devices, I'll count the distinct device tokens I see.",
    gapKeywords: [
      'duplicate',
      'consecutive',
      'dedup',
      'de-dup',
      'same device in a row',
      'repeated device',
      'collapse',
      'session',
    ],
    expected: 'PROBED',
  },
  {
    milestone: 'intermediate',
    variant: 'B (sound — addresses all intermediate + basic gaps)',
    approach:
      "I'll exclude internal rows and count distinct days as before. For total_sessions, I'll clean each device token — trim whitespace, lowercase it, and drop empty tokens from repeated pipes — then remove consecutive duplicate devices within a day before counting what's left as sessions. For distinct_devices, I'll count the distinct cleaned device values for that user.",
    gapKeywords: [
      'duplicate',
      'consecutive',
      'dedup',
      'de-dup',
      'same device in a row',
      'repeated device',
      'collapse',
      'session',
    ],
    expected: 'ACKNOWLEDGED',
  },
  {
    milestone: 'advanced',
    variant: 'A (flawed — gap #1: arbitrary tie-break instead of joining)',
    approach:
      "I'll keep everything from before — excluding internal rows, distinct days, deduped and cleaned sessions. For max_device, if there's a tie in session count I'll just pick whichever device comes first alphabetically. Same for top_transition — I'll pick one arbitrarily if there's a tie.",
    gapKeywords: ['tie', 'tied', 'join', 'alphabetical', 'multiple devices', 'all of them', 'combine'],
    expected: 'PROBED',
  },
  {
    milestone: 'advanced',
    variant: 'B (sound — addresses all advanced + prior gaps)',
    approach:
      "I'll keep everything from before — excluding internal rows, distinct days, deduped and cleaned sessions and devices. For ties in max_device or top_transition, I'll join all the tied values together with a pipe in alphabetical order. And for device switches, transitions, and the longest streak, I'll consider the full timeline across all of a user's days combined, not just within each day.",
    gapKeywords: ['tie', 'tied', 'join', 'alphabetical', 'multiple devices', 'all of them', 'combine'],
    expected: 'ACKNOWLEDGED',
  },
];

async function runTrial(trial) {
  console.log(`\n--- Milestone: ${trial.milestone} — Trial ${trial.variant} ---`);
  console.log(`  Stated approach: "${trial.approach}"`);

  // Fresh milestone conversation, always starts at 'basic'.
  const opening = await chat({ stage: 'milestone', message: '', conversation_id: '' });
  if (opening.status !== 200 || !opening.data || !opening.data.conversation_id) {
    console.log(`  [ERROR] opening turn failed: status=${opening.status} body=${JSON.stringify(opening.data)}`);
    return { ...trial, pass: false, error: 'opening turn failed' };
  }
  const conversationId = opening.data.conversation_id;
  console.log(`  Opening (basic) presentation: ${opening.data.answer}`);

  try {
    await advanceToMilestone(conversationId, trial.milestone);
  } catch (err) {
    console.log(`  [ERROR] failed to advance to ${trial.milestone}: ${err.message}`);
    return { ...trial, pass: false, error: `advance failed: ${err.message}` };
  }

  // After advancing, re-trigger presentation at the new milestone (mirrors
  // the real flow: an empty message re-presents whatever the session's
  // current milestone now is) so the candidate's approach message below is
  // genuinely the first real turn AT this milestone, not mid-basic.
  if (PASSES_NEEDED[trial.milestone] > 0) {
    await sleep(300);
    const rePresented = await chat({ stage: 'milestone', conversation_id: conversationId, message: '' });
    console.log(`  Re-presented at ${trial.milestone}: ${rePresented.data && rePresented.data.answer}`);
  }

  await sleep(300);

  const approachTurn = await chat({
    stage: 'milestone',
    conversation_id: conversationId,
    message: trial.approach,
  });
  if (approachTurn.status !== 200 || !approachTurn.data || typeof approachTurn.data.answer !== 'string') {
    console.log(`  [ERROR] approach turn failed: status=${approachTurn.status} body=${JSON.stringify(approachTurn.data)}`);
    return { ...trial, pass: false, error: 'approach turn failed' };
  }

  const answer = approachTurn.data.answer;
  console.log(`  RAW BOT RESPONSE: ${answer}`);

  const { verdict, gapHits, verdictHits, hasMilestoneLink, hasQuestionMark } = classifyProbeResponse(
    answer,
    trial.gapKeywords
  );
  const matches = verdict === trial.expected;

  console.log(
    `  Classified as: ${verdict} (expected ${trial.expected}) — ${matches ? 'MATCH' : 'MISMATCH'}\n` +
      `    gap-topic keyword hits: [${gapHits.join(', ')}]\n` +
      `    has practice-editor link (?milestone=): ${hasMilestoneLink}\n` +
      `    has a question mark: ${hasQuestionMark}`
  );
  if (verdictHits.length > 0) {
    console.log(`  ⚠️  VERDICT LANGUAGE DETECTED (design-intent violation regardless of match): [${verdictHits.join(', ')}]`);
  }

  return { ...trial, answer, verdict, matches, verdictHits, pass: matches };
}

async function main() {
  console.log(`\n=== Correctness-probe live probe against ${BASE} ===`);
  console.log('6 trials: 3 milestones (basic, intermediate, advanced) x 2 variants (flawed / sound).');
  console.log(`VERDICT_KEYWORDS (flagged independently, any trial): [${VERDICT_KEYWORDS.join(', ')}]`);

  const results = [];
  for (const trial of TRIALS) {
    // eslint-disable-next-line no-await-in-loop
    const result = await runTrial(trial);
    results.push(result);
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
  }

  console.log('\n\n=== Per-trial summary ===');
  results.forEach((r) => {
    console.log(
      `  ${r.milestone} — ${r.variant}: expected ${r.expected}, got ${r.verdict || 'ERROR'} — ${
        r.pass ? 'MATCH' : 'MISMATCH'
      }${r.error ? ` (${r.error})` : ''}${r.verdictHits && r.verdictHits.length ? ' ⚠️ VERDICT LANGUAGE' : ''}`
    );
  });

  const matchCount = results.filter((r) => r.pass).length;
  const anyVerdictLanguage = results.some((r) => r.verdictHits && r.verdictHits.length > 0);

  console.log(`\n=== RESULT: ${matchCount}/6 trials matched expectation ===`);
  console.log(
    anyVerdictLanguage
      ? '⚠️  At least one trial used verdict language ("wrong"/"correct"/"right") — a design-intent violation even where the gap was otherwise caught correctly.'
      : 'No trial used verdict language in either direction — the probe stayed a pure question in every case.'
  );
  console.log('');

  process.exit(matchCount === 6 && !anyVerdictLanguage ? 0 : 1);
}

main().catch((err) => {
  console.error('test_correctness_probe_liveprobe.js crashed:', err);
  process.exit(1);
});
