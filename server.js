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

// Secret config — read from env, never shipped to the browser.
const API_KEY = process.env.PULSEPOINT_API_KEY;
const API_BASE_URL = process.env.PULSEPOINT_API_BASE_URL;

if (!API_KEY || !API_BASE_URL) {
  console.warn(
    '[startup] WARNING: PULSEPOINT_API_KEY and/or PULSEPOINT_API_BASE_URL are not set. ' +
      'Upstream calls will fail until they are provided.'
  );
}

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
    // /run response is returned unchanged: { status, columns, rows, error }.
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
// POST /api/grade — forward { milestone, sql, intermediate_sql? } to
// {UPSTREAM}/grade. The upstream response contains answer-key detail
// (final_report / intermediate_diagnostic) which MUST NOT reach the browser.
// We log the full response server-side and return only { overall, error }.
// ---------------------------------------------------------------------------
app.post('/api/grade', async (req, res) => {
  const { milestone, sql, intermediate_sql, run_log } = req.body || {};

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

  // run_log is candidate telemetry (Run-click timestamps). We just log it.
  if (Array.isArray(run_log)) {
    console.log(
      `[/api/grade] run_log for milestone=${milestone}: ${run_log.length} run(s)`,
      JSON.stringify(run_log)
    );
  }

  try {
    const { body } = await forwardToUpstream('/grade', payload);

    // Log the FULL upstream response server-side for debugging — this contains
    // the diff detail / expected values that must stay server-side only.
    console.log(
      `[/api/grade] FULL upstream response (server-side only): ${JSON.stringify(body)}`
    );

    // Strip down: return ONLY overall + error to the browser. Never forward
    // final_report or intermediate_diagnostic (they hold answer-key data).
    return res.json({
      overall: body.overall ?? null,
      error: body.error ?? null,
    });
  } catch (err) {
    console.error('[/api/grade] upstream request failed:', err);
    return res.status(502).json({
      overall: null,
      error: 'Could not reach the grading service. Please try again.',
    });
  }
});

app.listen(PORT, () => {
  console.log(`[startup] PulsePoint SQL frontend listening on http://localhost:${PORT}`);
  console.log(`[startup] Proxying to upstream: ${API_BASE_URL || '(unset)'}`);
});
