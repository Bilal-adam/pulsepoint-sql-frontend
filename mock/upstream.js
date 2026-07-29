'use strict';

/**
 * TEST-ONLY mock of the upstream FastAPI grading service.
 *
 * This is NOT part of the deliverable's runtime. It exists so the BFF and
 * frontend can be exercised end-to-end locally before the real tunnel URL /
 * API key are supplied. Point PULSEPOINT_API_BASE_URL at this server for tests.
 *
 * It emulates the two upstream endpoints:
 *   POST /run   -> { status, columns, rows, error }
 *   POST /grade -> { overall, final_report, intermediate_diagnostic, error }
 *
 * The /grade response deliberately includes rich answer-key detail
 * (expected vs. actual) so we can verify the BFF strips it out.
 */

const express = require('express');

const app = express();
const PORT = process.env.MOCK_PORT || 4000;
const EXPECTED_KEY = process.env.MOCK_EXPECTED_KEY || 'test-key-123';

app.use(express.json({ limit: '256kb' }));

// Simple auth check to prove the BFF forwards the key correctly.
app.use((req, res, next) => {
  const key = req.get('X-API-Key');
  if (key !== EXPECTED_KEY) {
    return res.status(401).json({ error: 'Invalid or missing X-API-Key.' });
  }
  next();
});

app.post('/run', (req, res) => {
  const sql = String((req.body && req.body.sql) || '');
  const normalized = sql.trim().toLowerCase();

  // Blocked: destructive / DDL statements.
  if (/\b(drop|delete|truncate|alter|update|insert|create)\b/.test(normalized)) {
    return res.json({
      status: 'blocked',
      columns: [],
      rows: [],
      error: 'Only read-only SELECT statements are permitted.',
    });
  }

  // Malformed: not a SELECT / obvious syntax error.
  if (!normalized.startsWith('select') || normalized.includes('slect')) {
    return res.json({
      status: 'query_error',
      columns: [],
      rows: [],
      error: 'syntax error at or near the start of your query',
    });
  }

  // Success: return a small sample result set.
  return res.json({
    status: 'ok',
    columns: ['id', 'name', 'signups'],
    rows: [
      [1, 'North', 42],
      [2, 'South', 17],
      [3, 'East', null],
    ],
    error: null,
  });
});

app.post('/grade', (req, res) => {
  const sql = String((req.body && req.body.sql) || '').toLowerCase();

  // Pretend a query mentioning "correct" is the right answer.
  const isCorrect = sql.includes('correct');

  // Full response INCLUDING answer-key detail. The BFF must strip
  // final_report / intermediate_diagnostic before returning to the browser.
  return res.json({
    overall: isCorrect ? 'pass' : 'fail',
    error: null,
    final_report: {
      passed: isCorrect,
      expected_rows: [
        [1, 'North', 42],
        [2, 'South', 17],
      ],
      actual_rows: isCorrect
        ? [
            [1, 'North', 42],
            [2, 'South', 17],
          ]
        : [[1, 'North', 99]],
      diff: isCorrect
        ? []
        : [{ row: 1, column: 'signups', expected: 42, actual: 99 }],
    },
    intermediate_diagnostic: {
      expected_sql: 'SELECT id, name, signups FROM regions ORDER BY id',
      note: 'This is answer-key data that must never reach the candidate.',
    },
  });
});

app.listen(PORT, () => {
  console.log(`[mock-upstream] listening on http://localhost:${PORT} (expects X-API-Key: ${EXPECTED_KEY})`);
});
