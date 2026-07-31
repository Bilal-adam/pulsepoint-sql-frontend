'use strict';

/**
 * PulsePoint SQL frontend — BFF (backend-for-frontend) server.
 *
 * Responsibilities:
 *   1. Serve the static two-pane SQL editor page from ./public.
 *   2. Proxy candidate SQL to the upstream FastAPI grading service, injecting
 *      the secret X-API-Key header server-side so it is NEVER exposed to the
 *      browser.
 *   3. For /api/grade, strip the answer-key detail (final_report /
 *      intermediate_diagnostic) out of the upstream response before it reaches
 *      the client — only { overall, error } is returned to the browser.
 */

const path = require('path');
const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;

// Minimum trimmed SQL length required to Submit (mirrors the client check).
const MIN_SQL_LENGTH = 20;

// Generic message substituted for the real guardrail reason on any "blocked"
// result, so the specific guardrail detail never leaves the server. Must stay
// word-for-word identical to BLOCKED_MESSAGE in src/main.js.
const BLOCKED_MESSAGE =
  "This query can't be run in this environment. Please write a query that selects and analyzes the provided data directly.";

// Secret config — read from env, never shipped to the browser.
const API_KEY = process.env.PULSEPOINT_API_KEY;
const API_BASE_URL = process.env.PULSEPOINT_API_BASE_URL;

if (!API_KEY || !API_BASE_URL) {
  console.warn(
    '[startup] WARNING: PULSEPOINT_API_KEY and/or PULSEPOINT_API_BASE_URL are not set. ' +
      'Upstream calls will fail until they are provided.'
  );
}

// Dify chat config — secrets read from env, never shipped to the browser. Two
// separate app keys: one per bot (Track A screening vs Track B milestone).
const DIFY_API_BASE_URL = process.env.DIFY_API_BASE_URL;
const DIFY_MILESTONE_API_KEY = process.env.DIFY_MILESTONE_API_KEY;
const DIFY_SCREENING_API_KEY = process.env.DIFY_SCREENING_API_KEY;

if (!DIFY_API_BASE_URL || !DIFY_MILESTONE_API_KEY || !DIFY_SCREENING_API_KEY) {
  console.warn(
    '[startup] WARNING: DIFY_API_BASE_URL / DIFY_MILESTONE_API_KEY / DIFY_SCREENING_API_KEY ' +
      'are not all set. /api/chat/message will fail until they are provided.'
  );
}

// Fixed neutral opener sent to Dify when the candidate has not typed anything
// yet (first page load) — kicks off the bot's greeting/task-presentation.
const CHAT_OPENER = 'Hello';

// Normalize base URL so we can safely append paths regardless of trailing slash.
function upstreamUrl(pathname) {
  const base = (API_BASE_URL || '').replace(/\/+$/, '');
  return `${base}${pathname}`;
}

app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Forward a POST to the upstream FastAPI service with the secret key header.
 * Returns { ok, status, body } where `body` is the parsed JSON (or raw text).
 */
async function forwardToUpstream(pathname, payload) {
  const res = await fetch(upstreamUrl(pathname), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': API_KEY || '',
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch (_e) {
    body = { error: `Upstream returned non-JSON response: ${text.slice(0, 500)}` };
  }
  return { ok: res.ok, status: res.status, body };
}

// ---------------------------------------------------------------------------
// POST /api/run  — forward { sql } to {UPSTREAM}/run, pass body through as-is.
// ---------------------------------------------------------------------------
app.post('/api/run', async (req, res) => {
  const { sql } = req.body || {};

  if (typeof sql !== 'string') {
    return res.status(400).json({
      status: 'query_error',
      columns: [],
      rows: [],
      error: 'Request body must include a "sql" string.',
    });
  }

  try {
    const { body } = await forwardToUpstream('/run', { sql });
    // /run response passes through unchanged EXCEPT that a "blocked" result has
    // its guardrail-specific error replaced with the generic BLOCKED_MESSAGE so
    // the real reason never reaches the client. query_error keeps its real error.
    if (body.status === 'blocked') {
      return res.json({ ...body, error: BLOCKED_MESSAGE });
    }
    return res.json(body);
  } catch (err) {
    console.error('[/api/run] upstream request failed:', err);
    return res.status(502).json({
      status: 'query_error',
      columns: [],
      rows: [],
      error: 'Could not reach the grading service. Please try again.',
    });
  }
});

// ---------------------------------------------------------------------------
// Behavioral signal: bulk-paste vs. iterative-build detection.
//
// Advisory only. Computed entirely from candidate telemetry that the client
// already sends (run_log + page_load_timestamp) plus the submitted sql. The
// result is logged server-side and NEVER returned to the browser or used for
// scoring. Guards against an empty/malformed run_log so the endpoint never
// crashes — in the degenerate case we default bulk_pattern to true and metrics
// to 0/null.
// ---------------------------------------------------------------------------
function computeBehaviorSignal(run_log, page_load_timestamp, sql) {
  const runs = Array.isArray(run_log) ? run_log : [];
  const finalLength = typeof sql === 'string' ? sql.length : 0;

  const numRuns = runs.length;
  const firstRun = numRuns > 0 ? runs[0] : null;
  const firstRunLength =
    firstRun && typeof firstRun.sql_length === 'number' ? firstRun.sql_length : 0;

  const growthRatio = finalLength > 0 ? firstRunLength / finalLength : 0;

  let timeToFirstRunSeconds = null;
  if (firstRun && firstRun.timestamp && page_load_timestamp) {
    const delta =
      new Date(firstRun.timestamp) - new Date(page_load_timestamp);
    // Guard against unparseable timestamps yielding NaN.
    timeToFirstRunSeconds = Number.isFinite(delta) ? delta / 1000 : null;
  }

  const bulkPattern =
    numRuns === 0 ? true : numRuns <= 1 && growthRatio >= 0.9;

  return {
    num_runs: numRuns,
    first_run_length: firstRunLength,
    final_length: finalLength,
    growth_ratio: growthRatio,
    time_to_first_run_seconds: timeToFirstRunSeconds,
    bulk_pattern: bulkPattern,
  };
}

// ---------------------------------------------------------------------------
// POST /api/grade — forward { milestone, sql, intermediate_sql? } to
// {UPSTREAM}/grade. The upstream response contains answer-key detail
// (final_report / intermediate_diagnostic) which MUST NOT reach the browser.
// We log the full response server-side and return only { overall, error }.
// ---------------------------------------------------------------------------
app.post('/api/grade', async (req, res) => {
  const { milestone, sql, intermediate_sql, run_log, page_load_timestamp } =
    req.body || {};

  if (typeof sql !== 'string' || milestone === undefined || milestone === null) {
    return res.status(400).json({
      overall: null,
      error: 'Request body must include "milestone" and a "sql" string.',
    });
  }

  // Minimum-length guard: reject too-short submissions before forwarding
  // anything upstream.
  if (sql.trim().length < MIN_SQL_LENGTH) {
    console.log(
      `[/api/grade] rejected: sql too short (${sql.trim().length} < ${MIN_SQL_LENGTH}); not forwarding upstream`
    );
    return res.status(400).json({
      overall: null,
      error: 'Query is too short to submit.',
    });
  }

  // Build the upstream payload. Only include intermediate_sql when provided.
  const payload = { milestone, sql };
  if (typeof intermediate_sql === 'string' && intermediate_sql.length > 0) {
    payload.intermediate_sql = intermediate_sql;
  }

  // Advisory behavioral signal: distinguish a bulk paste-and-submit from an
  // iterative build. Computed from candidate telemetry (run_log timestamps +
  // sql_length) and the page-load timestamp. This is server-side only and
  // NEVER influences grading or the client-visible response.
  const behavior = computeBehaviorSignal(run_log, page_load_timestamp, sql);

  try {
    const { body } = await forwardToUpstream('/grade', payload);

    // Log the FULL upstream response server-side for debugging — this contains
    // the diff detail / expected values that must stay server-side only.
    console.log(
      `[/api/grade] FULL upstream response (server-side only): ${JSON.stringify(body)}`
    );

    // Emit the behavioral signal as a single structured server-side log line.
    // These metrics are advisory only and MUST NOT be added to the response.
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        milestone,
        num_runs: behavior.num_runs,
        first_run_length: behavior.first_run_length,
        final_length: behavior.final_length,
        growth_ratio: behavior.growth_ratio,
        time_to_first_run_seconds: behavior.time_to_first_run_seconds,
        bulk_pattern: behavior.bulk_pattern,
        overall: body.overall ?? null,
      })
    );

    // Strip down: return ONLY overall + error to the browser. Never forward
    // final_report or intermediate_diagnostic (they hold answer-key data),
    // and never any of the behavioral metrics computed above. On a "blocked"
    // result, replace the guardrail-specific error with the generic
    // BLOCKED_MESSAGE so the real reason never leaves the server.
    const clientError =
      body.overall === 'blocked' ? BLOCKED_MESSAGE : body.error ?? null;
    return res.json({
      overall: body.overall ?? null,
      error: clientError,
    });
  } catch (err) {
    console.error('[/api/grade] upstream request failed:', err);
    return res.status(502).json({
      overall: null,
      error: 'Could not reach the grading service. Please try again.',
    });
  }
});

// ---------------------------------------------------------------------------
// POST /api/log-screening-behavior — screening mode (Track A) telemetry.
//
// Screening mode has no Submit, so the client posts its running run_log on every
// Run click. Advisory/logging only, exactly like /api/grade's behavioral block:
// the computed metrics NEVER affect anything returned to the candidate, and this
// endpoint returns only { ok: true } (never any of the computed metrics).
// ---------------------------------------------------------------------------
app.post('/api/log-screening-behavior', (req, res) => {
  const { stage, problem, sql, run_log, page_load_timestamp } = req.body || {};
  // Reuse the existing behavioral-signal computation — do not duplicate it.
  const behavior = computeBehaviorSignal(run_log, page_load_timestamp, sql);
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      stage: stage || 'screening',
      problem: problem || null,
      num_runs: behavior.num_runs,
      first_run_length: behavior.first_run_length,
      final_length: behavior.final_length,
      growth_ratio: behavior.growth_ratio,
      time_to_first_run_seconds: behavior.time_to_first_run_seconds,
      bulk_pattern: behavior.bulk_pattern,
    })
  );
  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /api/chat/message — server-side proxy to the Dify chat API.
//
// Keeps the per-bot Dify app keys server-side (never exposed to the browser),
// exactly like /api/run and /api/grade keep the execution-service key. Selects
// the correct key from `stage` (screening vs milestone), forwards a blocking
// chat request, logs the full raw Dify response server-side for debugging, and
// returns ONLY { answer, conversation_id } to the client — no usage/token/meta
// fields, matching the minimal-surface convention used elsewhere.
// ---------------------------------------------------------------------------
app.post('/api/chat/message', async (req, res) => {
  const body = req.body || {};

  // 1. Validate stage; default to "milestone" (frontend's default) if invalid.
  const stage = body.stage === 'screening' ? 'screening' : 'milestone';

  // 2. Select the per-bot API key.
  const apiKey =
    stage === 'screening' ? DIFY_SCREENING_API_KEY : DIFY_MILESTONE_API_KEY;

  // An empty/missing message is a "start" trigger: send the fixed opener so the
  // bot greets/presents the task without the candidate typing first.
  const query =
    typeof body.message === 'string' && body.message.trim().length > 0
      ? body.message
      : CHAT_OPENER;

  // Pass conversation_id through as-is; "" tells Dify to start a new conversation.
  const conversationId =
    typeof body.conversation_id === 'string' ? body.conversation_id : '';

  // Client-generated per-session identifier, required by Dify as the "user" field.
  const difyUserId =
    typeof body.dify_user_id === 'string' ? body.dify_user_id : '';

  // Dify workflow inputs. In screening mode, forward the frontend's ?problem=
  // letter so the bot discusses the same problem the editor/preview shows,
  // instead of Dify's own random Problem Choice node. The key name
  // `problem_choice` MUST match the Dify workflow's input variable name — this
  // needs to be confirmed on the Dify side before it takes effect there.
  // Any non-screening stage, or a missing/invalid problem, keeps inputs = {}
  // exactly as before (zero change for milestone mode).
  const inputs = {};
  if (stage === 'screening' && ['A', 'B', 'C', 'D'].includes(body.problem)) {
    inputs.problem_choice = body.problem;
  }

  try {
    const difyRes = await fetch(
      `${(DIFY_API_BASE_URL || '').replace(/\/+$/, '')}/chat-messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey || ''}`,
        },
        body: JSON.stringify({
          inputs,
          query,
          response_mode: 'blocking',
          conversation_id: conversationId,
          user: difyUserId,
        }),
      }
    );

    const text = await difyRes.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_e) {
      data = { _raw: text };
    }

    // 6. Log the FULL raw Dify response server-side only (never to the client).
    console.log(
      `[/api/chat/message] stage=${stage} FULL raw Dify response (server-side only): ${JSON.stringify(
        data
      )}`
    );

    // 5. On a non-200 from Dify, return a safe generic error — never the raw
    // Dify error body or the API key.
    if (!difyRes.ok) {
      console.error(
        `[/api/chat/message] Dify returned ${difyRes.status} for stage=${stage}`
      );
      return res.status(502).json({
        error: true,
        message: 'The assistant is unavailable right now. Please try again.',
      });
    }

    // 4. Return ONLY the minimal surface to the client.
    return res.json({
      answer: data.answer ?? '',
      conversation_id: data.conversation_id ?? '',
    });
  } catch (err) {
    console.error('[/api/chat/message] request to Dify failed:', err);
    return res.status(502).json({
      error: true,
      message: 'Could not reach the assistant. Please try again.',
    });
  }
});

app.listen(PORT, () => {
  console.log(`[startup] PulsePoint SQL frontend listening on http://localhost:${PORT}`);
  console.log(`[startup] Proxying to upstream: ${API_BASE_URL || '(unset)'}`);
});
