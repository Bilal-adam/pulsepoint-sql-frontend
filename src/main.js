// Frontend entry point. Bundled to public/bundle.js by esbuild.
// Sets up the CodeMirror 6 SQL editor and wires the Run / Submit buttons.

import { EditorView, basicSetup } from 'codemirror';
import { sql } from '@codemirror/lang-sql';
import { EditorState } from '@codemirror/state';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// The milestone this page grades is chosen from the #milestone-select dropdown
// (one of the execution service's enum values: "basic" | "intermediate" |
// "advanced"). Read at submit time via getMilestone() so a mid-session change
// to the dropdown takes effect on the next Submit.

// Minimum trimmed SQL length required to Submit (not enforced on Run).
const MIN_SQL_LENGTH = 20;

const STARTER_SQL = 'SELECT 1 AS example;';

// Generic, uninformative message shown whenever a guardrail trips (status /
// overall === "blocked"), regardless of which guardrail it was. query_error
// still surfaces the real backend message; blocked never does.
const BLOCKED_MESSAGE =
  "This query can't be run in this environment. Please write a query that selects and analyzes the provided data directly.";

// Timestamp marking the start of the current behavioral sample. Captured at
// page load and reset after each Submit response so every Submit attempt
// measures a fresh sample. Sent to the BFF with /api/grade so it can compute
// time-to-first-run behavioral signals. Advisory only — never affects grading
// or client-visible responses.
let pageLoadTimestamp = new Date().toISOString();

// ---------------------------------------------------------------------------
// Run log — in-memory record of every "Run" click:
// { timestamp, sequence_number, sql_length, sql_text }.
// Sent to the BFF with /api/grade as `run_log` (BFF just logs it for now).
// ---------------------------------------------------------------------------
const runLog = [];
let runSequence = 0;

function recordRun() {
  runSequence += 1;
  const currentSql = getSql();
  runLog.push({
    timestamp: new Date().toISOString(),
    sequence_number: runSequence,
    sql_length: currentSql.length,
    sql_text: currentSql,
  });
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------
const editor = new EditorView({
  state: EditorState.create({
    doc: STARTER_SQL,
    extensions: [basicSetup, sql()],
  }),
  parent: document.getElementById('editor'),
});

function getSql() {
  return editor.state.doc.toString();
}

// Current milestone from the dropdown, read at call time (not cached) so the
// latest selection is used. Falls back to "basic" if the element is missing.
function getMilestone() {
  const el = document.getElementById('milestone-select');
  return el ? el.value : 'basic';
}

// Pre-select the dropdown from a `milestone` URL query param on load, so a link
// like ?milestone=intermediate opens with that milestone already chosen. Only
// the three exact enum values are honored; anything else (or a missing param)
// leaves the dropdown at its existing default. This sets the initial value
// only — getMilestone() still reads the dropdown live at submit time, so manual
// changes after load are unaffected.
const VALID_MILESTONES = ['basic', 'intermediate', 'advanced'];

function initMilestoneFromUrl() {
  const requested = new URLSearchParams(window.location.search).get('milestone');
  if (!VALID_MILESTONES.includes(requested)) return;

  const el = document.getElementById('milestone-select');
  if (el) el.value = requested;
}

initMilestoneFromUrl();

// ---------------------------------------------------------------------------
// Output rendering helpers
// ---------------------------------------------------------------------------
const outputEl = document.getElementById('output');

function clearOutput() {
  outputEl.innerHTML = '';
}

function renderMessage(text, kind) {
  clearOutput();
  const div = document.createElement('div');
  div.className = `message ${kind || ''}`.trim();
  div.textContent = text;
  outputEl.appendChild(div);
}

function renderBanner(overall) {
  clearOutput();
  const banner = document.createElement('div');
  const status = String(overall || '').toLowerCase();
  banner.className = `banner banner-${status || 'unknown'}`;

  const labels = {
    pass: 'PASS',
    fail: 'FAIL',
    pass_with_warning: 'PASS (with warning)',
  };
  banner.textContent = labels[status] || `Result: ${overall}`;
  outputEl.appendChild(banner);
}

// Build a scrollable table element from columns + rows. Shared by the live
// query output (renderTable) and the static sample-data preview.
function buildTableElement(cols, data) {
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';

  const table = document.createElement('table');

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  cols.forEach((c) => {
    const th = document.createElement('th');
    th.textContent = String(c);
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  data.forEach((row) => {
    const tr = document.createElement('tr');
    // Rows may be arrays (positional) or objects (keyed by column name).
    const values = Array.isArray(row) ? row : cols.map((c) => row[c]);
    values.forEach((v) => {
      const td = document.createElement('td');
      td.textContent = v === null || v === undefined ? 'NULL' : String(v);
      if (v === null || v === undefined) td.classList.add('null-cell');
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);

  wrap.appendChild(table);
  return wrap;
}

function renderTable(columns, rows) {
  clearOutput();

  const cols = Array.isArray(columns) ? columns : [];
  const data = Array.isArray(rows) ? rows : [];

  if (cols.length === 0 && data.length === 0) {
    renderMessage('Query ran successfully but returned no rows.', 'info');
    return;
  }

  const meta = document.createElement('div');
  meta.className = 'result-meta';
  meta.textContent = `${data.length} row${data.length === 1 ? '' : 's'}`;

  outputEl.appendChild(meta);
  outputEl.appendChild(buildTableElement(cols, data));
}

// ---------------------------------------------------------------------------
// Static sample-data preview (vendor_table3_raw) shown before any Run/Submit.
// Hardcoded — no API call, no dependency on the live service.
// ---------------------------------------------------------------------------
const SAMPLE_COLUMNS = [
  'day',
  'user_id',
  'device',
  'vendor_batch_id',
  'ingestion_date',
  'region',
  'app_version',
  'is_internal',
];

const SAMPLE_ROWS = [
  ['2026-07-01', 100234, 'ios', 'vb_20260701_01', '2026-07-02 03:15:22', 'us-east', '4.12.0', false],
  ['2026-07-01', 100987, 'android', 'vb_20260701_01', '2026-07-02 03:15:22', 'us-west', '4.12.0', false],
  ['2026-07-01', 100045, 'web', 'vb_20260701_02', '2026-07-02 03:16:04', 'eu-central', '4.11.3', true],
  ['2026-07-02', 101532, 'ios', 'vb_20260702_01', '2026-07-03 02:58:47', 'apac', '4.12.1', false],
  ['2026-07-02', 100987, 'android', 'vb_20260702_01', '2026-07-03 02:58:47', 'us-west', '4.12.1', false],
];

function renderSamplePreview() {
  clearOutput();

  const label = document.createElement('div');
  label.className = 'sample-label';
  label.textContent = 'Sample data (vendor_table3_raw) — first 5 rows';

  const note = document.createElement('div');
  note.className = 'sample-note';
  note.textContent = 'Preview only — this is not query output. Click Run to execute your query.';

  outputEl.appendChild(label);
  outputEl.appendChild(note);
  outputEl.appendChild(buildTableElement(SAMPLE_COLUMNS, SAMPLE_ROWS));
}

// ---------------------------------------------------------------------------
// Buttons / network
// ---------------------------------------------------------------------------
const runBtn = document.getElementById('run-btn');
const submitBtn = document.getElementById('submit-btn');

function setBusy(busy) {
  runBtn.disabled = busy;
  submitBtn.disabled = busy;
}

async function handleRun() {
  recordRun();
  setBusy(true);
  renderMessage('Running…', 'info');

  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: getSql() }),
    });
    const data = await res.json();

    if (data.status === 'ok') {
      renderTable(data.columns, data.rows);
    } else if (data.status === 'blocked') {
      renderMessage(BLOCKED_MESSAGE, 'error');
    } else {
      // query_error (or any other unexpected non-ok status) -> show the real message.
      renderMessage(
        "Query didn't run — " + (data.error || 'Unknown error.'),
        'error'
      );
    }
  } catch (err) {
    renderMessage('Query did not run: could not reach the server.', 'error');
  } finally {
    setBusy(false);
  }
}

// Submit only ever fires on an explicit click of the Submit button.
async function handleSubmit() {
  // Minimum-length guard: block submission client-side (no request fires) if
  // the query is too short. Run is unaffected by this check.
  if (getSql().trim().length < MIN_SQL_LENGTH) {
    renderMessage(
      'Your query is too short to submit — please write a complete query.',
      'error'
    );
    return;
  }

  setBusy(true);
  renderMessage('Submitting…', 'info');

  try {
    const res = await fetch('/api/grade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        milestone: getMilestone(),
        sql: getSql(),
        run_log: runLog,
        page_load_timestamp: pageLoadTimestamp,
      }),
    });
    const data = await res.json();

    if (data.overall === 'blocked') {
      renderMessage(BLOCKED_MESSAGE, 'error');
    } else if (data.overall === 'query_error') {
      renderMessage('Submission error — ' + (data.error || 'Unknown error.'), 'error');
    } else {
      // pass / fail / pass_with_warning -> banner, unchanged.
      renderBanner(data.overall);
    }
  } catch (err) {
    renderMessage('Submission error: could not reach the server.', 'error');
  } finally {
    setBusy(false);
    // Start a fresh behavioral sample for the next Submit attempt: clear the
    // run log (in place, since it's a const reference sent by identity) and
    // re-baseline the page-load timestamp and run sequence. Runs regardless of
    // pass/fail/error so leftover entries never carry over between attempts.
    runLog.length = 0;
    runSequence = 0;
    pageLoadTimestamp = new Date().toISOString();
  }
}

runBtn.addEventListener('click', handleRun);
submitBtn.addEventListener('click', handleSubmit);

// Show the static sample-data preview on load, before any Run/Submit. The first
// Run replaces it with live query output via renderTable (see handleRun).
renderSamplePreview();
