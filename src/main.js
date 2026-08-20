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

// Debounced server-side auto-save of the editor's contents, so a refresh
// restores the candidate's in-progress SQL instead of resetting to
// STARTER_SQL. Fire-and-forget: a failed save never surfaces to the
// candidate and never blocks typing. No-ops until a real session id exists
// (chatConversationId is set by bootstrapSession()) and is silently skipped
// while a just-restored session is being programmatically written back into
// the editor (see rehydrateEditor()), so restoring saved content does not
// immediately re-save it as if it were a fresh edit.
const EDITOR_SAVE_DEBOUNCE_MS = 800;
let editorSaveTimer = null;
let suppressNextEditorSave = false;

function scheduleEditorSave() {
  if (suppressNextEditorSave) {
    suppressNextEditorSave = false;
    return;
  }
  if (editorSaveTimer) clearTimeout(editorSaveTimer);
  editorSaveTimer = setTimeout(() => {
    if (!chatConversationId) return;
    fetch(`/api/session/${encodeURIComponent(chatConversationId)}/editor-sql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: getSql() }),
    }).catch(() => {});
  }, EDITOR_SAVE_DEBOUNCE_MS);
}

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
  // duration_ms/status/detail are UI-only fields filled in by handleRun()
  // once the /api/run response comes back (see renderRunHistory()) — the
  // server's run_log consumer (computeBehaviorSignal) only ever reads
  // timestamp/sql_length, so their presence here doesn't change anything
  // sent to or used by the backend.
  const entry = {
    timestamp: new Date().toISOString(),
    sequence_number: runSequence,
    sql_length: currentSql.length,
    sql_text: currentSql,
    duration_ms: null,
    status: null,
    detail: null,
  };
  runLog.push(entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Behavioral integrity signals (advisory only — NEVER affects grading).
//
// Client-side signals captured per session for later human review:
//   * blocked clipboard paste attempts into the editor or chat input,
//   * tab/window focus loss (blur -> focus cycles), and
//   * editor content changing while the editor did NOT have focus — a
//     best-effort signal for programmatic/extension-driven text injection
//     (e.g. a tool dispatching input events without ever focusing the
//     editor first). Not a reliable detector on its own; a sophisticated
//     tool can fake focus too. Advisory only, like everything else here.
// Buffers are in-memory only and reset on page load (single-sitting interview,
// no persistence across reloads). Sent to the BFF batched on each /api/grade
// call, plus a best-effort sendBeacon on tab-hide so nothing is lost if the tab
// is closed mid-session. Kept entirely separate from grading/pass-fail logic.
// ---------------------------------------------------------------------------
const behavioral = { pasteEvents: [], focusEvents: [], unfocusedEdits: [] };
// Total characters inserted into the doc via genuine typing, accumulated via
// the editor's updateListener. Paste is blocked before insertion (see the
// editor's paste handler below), so this never includes pasted content.
let totalInsertedChars = 0;
// Timestamp (ms) of the current unresolved blur, or null when focused.
let blurStartMs = null;

// Aggregate snapshot the reviewer sees. Computed at send time from the buffers.
function buildBehavioralSignals() {
  const totalPastedChars = behavioral.pasteEvents.reduce(
    (sum, e) => sum + e.pastedCharCount,
    0
  );
  const totalBlurMs = behavioral.focusEvents.reduce(
    (sum, e) => sum + e.durationMs,
    0
  );
  const totalUnfocusedEditChars = behavioral.unfocusedEdits.reduce(
    (sum, e) => sum + e.insertedChars,
    0
  );
  return {
    pasteEvents: behavioral.pasteEvents.slice(),
    focusEvents: behavioral.focusEvents.slice(),
    unfocusedEdits: behavioral.unfocusedEdits.slice(),
    totalPastedChars,
    // Typed characters = everything inserted while the editor had focus.
    // Paste is already excluded (blocked before insertion); unfocused-edit
    // chars are excluded too, since they aren't genuine focused typing.
    totalTypedChars: Math.max(0, totalInsertedChars - totalUnfocusedEditChars),
    blurCount: behavioral.focusEvents.length,
    totalBlurMs,
    totalUnfocusedEdits: behavioral.unfocusedEdits.length,
    totalUnfocusedEditChars,
  };
}

// Shown when a paste attempt is blocked, so a candidate sees an explanation
// instead of pasting silently doing nothing (which would just read as a
// broken page). Reuses each pane's existing message surface rather than
// introducing new UI chrome: the Output pane's info-message for the editor,
// a 'notice' chat bubble (same style as SESSION_RESET_NOTICE) for chat.
const PASTE_BLOCKED_MESSAGE = 'Pasting is disabled during this assessment.';
function notifyPasteBlocked(target) {
  if (target === 'chat') {
    appendChatMessage(PASTE_BLOCKED_MESSAGE, 'notice');
  } else {
    renderMessage(PASTE_BLOCKED_MESSAGE, 'info');
  }
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------
const editor = new EditorView({
  state: EditorState.create({
    doc: STARTER_SQL,
    extensions: [
      basicSetup,
      sql(),
      // Count inserted characters (typed only — paste is blocked below before
      // it ever reaches here) and flag any change that happened while the
      // editor did not have focus (see behavioral.unfocusedEdits doc above).
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        let insertedLen = 0;
        update.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
          insertedLen += inserted.length;
        });
        totalInsertedChars += insertedLen;
        if (!update.view.hasFocus && insertedLen > 0) {
          behavioral.unfocusedEdits.push({
            timestamp: new Date().toISOString(),
            insertedChars: insertedLen,
          });
        }
        scheduleEditorSave();
      }),
      // Block clipboard pastes into the editor (Section: disable LLM/AI
      // assistance during tests — pasting AI-generated SQL is the most
      // common vector). The attempt is still fully logged: pastedCharCount
      // is read from the clipboard before preventDefault, so a blocked
      // attempt is, if anything, a STRONGER integrity signal than a
      // permitted one used to be.
      EditorView.domEventHandlers({
        paste(event) {
          const text =
            (event.clipboardData && event.clipboardData.getData('text')) || '';
          const pastedCharCount = text.length;
          behavioral.pasteEvents.push({
            timestamp: new Date().toISOString(),
            pastedCharCount,
            resultingEditorCharCount: getSql().length,
            blocked: true,
            target: 'editor',
          });
          if (pastedCharCount > 0) notifyPasteBlocked('editor');
          event.preventDefault();
          return true; // handled — do not let CodeMirror insert the text
        },
      }),
    ],
  }),
  parent: document.getElementById('editor'),
});

function getSql() {
  return editor.state.doc.toString();
}

// Replaces the entire editor contents in one CodeMirror transaction. Used
// only to restore a previously-saved session's SQL on rehydration — never
// called as part of the Run/Submit path.
function setSql(text) {
  editor.dispatch({
    changes: { from: 0, to: editor.state.doc.length, insert: text },
  });
}

// Test-only hook: exposes the CodeMirror view so headless-browser test
// automation (e.g. test_editor_persistence.js) can dispatch a transaction
// directly instead of synthesizing real keystrokes — the same technique
// setSql() uses above. Grants nothing a candidate doesn't already have via
// the visible, editable textarea; never read by any candidate-facing path.
window.__pulsepointEditor = editor;

// --- Focus-loss tracking (visibilitychange primary; blur/focus fallback) -----
// A blur starts a timer; the next focus/visible closes it into one focusEvent.
// Guards ensure the visibilitychange and window blur/focus paths never
// double-count a single blur cycle.
//
// The beacon flush used to fire only from the visibilitychange branch below.
// A plain window.blur (e.g. devtools/another app taking focus without the
// document ever becoming "hidden," which doesn't fire visibilitychange on
// every platform) still started the blur timer here, but never triggered a
// send — so that blur's signal could be lost entirely if the tab was closed
// before a later visibilitychange happened to fire. Sending the beacon here,
// on every genuine blur start (guarded by the same blurStartMs dedupe so a
// visibilitychange+blur pair firing together doesn't double-send), closes
// that gap.
function onBlurStart() {
  if (blurStartMs !== null) return;
  blurStartMs = Date.now();
  sendBehaviorBeacon();
}
function onFocusResume() {
  if (blurStartMs === null) return;
  const resumed = Date.now();
  behavioral.focusEvents.push({
    blurredAt: new Date(blurStartMs).toISOString(),
    resumedAt: new Date(resumed).toISOString(),
    durationMs: resumed - blurStartMs,
  });
  blurStartMs = null;
}

// Best-effort beacon so signals survive a mid-session tab close. No-op until a
// chat session exists (nothing to attach to server-side).
function sendBehaviorBeacon() {
  try {
    if (!chatConversationId || !navigator.sendBeacon) return;
    const payload = {
      conversation_id: chatConversationId,
      event: { type: 'beacon', at: new Date().toISOString(), ...buildBehavioralSignals() },
    };
    navigator.sendBeacon(
      '/api/track-event',
      new Blob([JSON.stringify(payload)], { type: 'application/json' })
    );
  } catch (_e) {
    /* fire-and-forget: never surface beacon failures */
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    // onBlurStart() now sends the beacon itself (guarded by blurStartMs), so
    // this path and the window.blur fallback below can never double-send.
    onBlurStart();
  } else if (document.visibilityState === 'visible') {
    onFocusResume();
  }
});
window.addEventListener('blur', onBlurStart);
window.addEventListener('focus', onFocusResume);

// Current milestone shown in the (now read-only) status display. The server
// derives the AUTHORITATIVE milestone from the chat session when grading, so
// this value is only sent as a fallback for session-less calls and is otherwise
// for display/debug. Read at call time; falls back to "basic" if absent.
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
const {
  pickProblemLetter,
  PROBLEM_LETTERS,
  isInvalidProblemParam,
  isInvalidMilestoneParam,
} = require('./problemSelect.js');
const { escapeHtml, linkifyPracticeLink } = require('./chatLinkify.js');

const VALID_MILESTONES = ['basic', 'intermediate', 'advanced'];

function initMilestoneFromUrl() {
  const requested = new URLSearchParams(window.location.search).get('milestone');
  if (!VALID_MILESTONES.includes(requested)) return;

  const el = document.getElementById('milestone-select');
  if (el) el.value = requested;
}

// Captured BEFORE initMilestoneFromUrl() runs, from the same query string, so
// it reflects whether a milestone param was present-but-invalid (not simply
// absent) — used later to show a one-time candidate-facing notice.
const MILESTONE_PARAM_WAS_INVALID = isInvalidMilestoneParam(
  new URLSearchParams(window.location.search).get('milestone')
);

// Single-use OTP link code (Section 5a + 5b), read once here and sent with
// every createSession() call. Empty string when absent — matches every other
// URL-param read on this page.
const OTP_PARAM = new URLSearchParams(window.location.search).get('otp') || '';

initMilestoneFromUrl();

// ---------------------------------------------------------------------------
// Screening mode (Track A) detection
//
// Activated ONLY by ?stage=screening. In screening mode this page is a practice
// sandbox against one of four small reference tables (selected by ?problem=A..D):
// only Run is used (no grading), the milestone dropdown and Submit button are
// hidden, a "Problem: X" indicator replaces the dropdown, and the preview shows
// that problem's table. Any other or missing `stage` value leaves the page in
// Milestone-bot mode (Track B), fully unchanged.
// ---------------------------------------------------------------------------
const PROBLEM_LETTERS_FOR_REHYDRATE = PROBLEM_LETTERS;

const screeningParams = new URLSearchParams(window.location.search);
const IS_SCREENING =
  screeningParams.get('stage') === 'screening' || window.location.pathname === '/screening';

// Captured from the raw param before pickProblemLetter() resolves it to a
// concrete letter — true only when a problem param was present but did not
// match any known letter, never when it was simply absent.
const PROBLEM_PARAM_WAS_INVALID = isInvalidProblemParam(screeningParams.get('problem'));

// Problem letter A/B/C/D. A valid ?problem= param is honored as-is; otherwise
// one is chosen at random and written back into the URL (without reloading)
// so a refresh or a shared link stays pinned to the same problem instead of
// re-rolling on every load. Never crashes.
let PROBLEM_LETTER = (() => {
  const existingParam = screeningParams.get('problem');
  const chosen = pickProblemLetter(existingParam);
  if (IS_SCREENING && chosen !== (existingParam || '').toUpperCase()) {
    const url = new URL(window.location.href);
    url.searchParams.set('problem', chosen);
    window.history.replaceState({}, '', url.toString());
  }
  return chosen;
})();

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

// Deliberately verdict-neutral: whether a candidate passed or failed is a
// hiring decision for the reviewer to make, not something shown here. This
// used to render the literal word "PASS"/"FAIL" (plus "PASS (with warning)");
// now every one of those statuses gets the same acknowledgment text, so
// nothing about the outcome is visible in the UI. `overall` is still passed
// in and kept in the className (banner-pass/banner-fail/etc.) purely so any
// existing CSS/test hooks keyed off that class keep working — it is never
// rendered as text.
function renderBanner(overall) {
  clearOutput();
  const banner = document.createElement('div');
  const status = String(overall || '').toLowerCase();
  banner.className = `banner banner-${status || 'unknown'}`;
  banner.textContent = 'Your response has been recorded.';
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

// `runMeta`, when provided, is { runNumber, durationMs } — execution
// metadata shown alongside the row count so a candidate/reviewer has context
// on every run, not just the results themselves.
function renderTable(columns, rows, runMeta) {
  clearOutput();

  const cols = Array.isArray(columns) ? columns : [];
  const data = Array.isArray(rows) ? rows : [];

  if (cols.length === 0 && data.length === 0) {
    renderMessage('Query ran successfully but returned no rows.', 'info');
    return;
  }

  const meta = document.createElement('div');
  meta.className = 'result-meta';
  let metaText = `${data.length} row${data.length === 1 ? '' : 's'}`;
  if (runMeta) {
    if (typeof runMeta.runNumber === 'number') metaText += ` — run ${runMeta.runNumber}`;
    if (typeof runMeta.durationMs === 'number') {
      metaText += ` — ${(runMeta.durationMs / 1000).toFixed(2)}s`;
    }
  }
  meta.textContent = metaText;

  outputEl.appendChild(meta);
  outputEl.appendChild(buildTableElement(cols, data));
}

// ---------------------------------------------------------------------------
// Run history panel (below Output) — every Run attempt since the last
// Submit, so a candidate can see what they already tried without re-running
// it. Sourced entirely from the client's own `runLog` (already tracked for
// grading-context purposes, just never rendered) — no backend change.
// Resets when runLog resets, i.e. after every Submit, same as the existing
// per-attempt behavioral sample.
// ---------------------------------------------------------------------------
const runHistoryListEl = document.getElementById('run-history-list');

function renderRunHistory() {
  if (!runHistoryListEl) return;
  while (runHistoryListEl.firstChild) runHistoryListEl.removeChild(runHistoryListEl.firstChild);

  runLog.forEach((entry) => {
    const item = document.createElement('div');
    item.className = 'run-entry';

    const metaLine = document.createElement('div');
    metaLine.className = 'run-entry-meta';
    const timeLabel = new Date(entry.timestamp).toTimeString().slice(0, 8);
    const durationLabel =
      typeof entry.duration_ms === 'number' ? `${(entry.duration_ms / 1000).toFixed(2)}s` : '…';
    const left = document.createElement('span');
    left.textContent = `Run ${entry.sequence_number} — ${timeLabel} — ${durationLabel}`;
    const status = document.createElement('span');
    status.className = `run-entry-status ${entry.status === 'ok' ? 'ok' : 'error'}`;
    status.textContent = entry.status === null ? 'running…' : entry.detail || entry.status;
    metaLine.appendChild(left);
    metaLine.appendChild(status);

    const sqlLine = document.createElement('div');
    sqlLine.className = 'run-entry-sql';
    sqlLine.textContent = entry.sql_text;

    item.appendChild(metaLine);
    item.appendChild(sqlLine);
    runHistoryListEl.appendChild(item);
  });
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

// Screening-mode (Track A) reference tables, keyed by problem letter. Same
// shape as SAMPLE_COLUMNS/SAMPLE_ROWS above: a table name plus columns + static
// preview rows. These tables already exist in the execution service alongside
// vendor_table3_raw, so POST /api/run works against them unmodified.
const PROBLEM_TABLES = {
  A: {
    table: 'transactions',
    columns: ['transaction_id', 'customer_id', 'amount', 'transaction_date'],
    rows: [
      ['101', 'C1', 250.00, '2024-01-03'],
      ['102', 'C1', 90.00,  '2024-01-05'],
      ['103', 'C2', 400.00, '2024-01-04'],
      ['104', 'C2', 150.00, '2024-01-04'],
    ],
  },
  B: {
    table: 'sales_reps',
    columns: ['rep_id', 'region', 'total_sales'],
    rows: [
      ['R1', 'West', 50000],
      ['R2', 'West', 50000],
      ['R3', 'West', 42000],
      ['R4', 'East', 61000],
    ],
  },
  C: {
    table: 'user_profiles',
    columns: ['user_id', 'tags'],
    rows: [
      ['U1', 'python|sql|excel'],
      ['U2', 'sql|tableau'],
      ['U3', 'python|sql'],
    ],
  },
  D: {
    table: 'user_signups',
    columns: ['signup_id', 'email', 'signup_date'],
    rows: [
      [1, 'a@example.com', '2024-01-01'],
      [2, 'b@example.com', '2024-01-02'],
      [3, 'a@example.com', '2024-01-05'],
      [4, 'c@example.com', '2024-01-03'],
    ],
  },
};

// Parameterized so both modes share one render path: Track B passes the default
// vendor_table3_raw constants; screening mode passes the chosen problem table.
function renderSamplePreview(tableName, columns, rows) {
  clearOutput();

  const label = document.createElement('div');
  label.className = 'sample-label';
  label.textContent = `Sample data (${tableName}) — first ${rows.length} rows`;

  const note = document.createElement('div');
  note.className = 'sample-note';
  note.textContent = 'Preview only — this is not query output. Click Run to execute your query.';

  outputEl.appendChild(label);
  outputEl.appendChild(note);
  outputEl.appendChild(buildTableElement(columns, rows));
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

// Screening-mode behavioral telemetry (Requirement 3). Screening has no Submit,
// so there is no natural "final" moment — instead the running run_log is sent on
// every Run click. Fire-and-forget: it never blocks handleRun()'s UI flow and a
// failure to reach the endpoint never surfaces to the candidate or affects Run.
// No-op outside screening mode. Advisory/logging only.
function logScreeningBehavior() {
  if (!IS_SCREENING) return;
  try {
    fetch('/api/log-screening-behavior', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: 'screening',
        problem: PROBLEM_LETTER,
        sql: getSql(),
        run_log: runLog,
        page_load_timestamp: pageLoadTimestamp,
        conversation_id: chatConversationId,
      }),
    }).catch(() => {});
  } catch (err) {
    console.warn('screening telemetry not sent');
  }
}

async function handleRun() {
  const entry = recordRun();
  const startMs = Date.now();
  // Fire-and-forget screening telemetry (no-op in Track B). recordRun() has
  // already pushed this click, so the sent run_log includes the current Run.
  logScreeningBehavior();
  setBusy(true);
  renderMessage('Running…', 'info');

  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: getSql(), conversation_id: chatConversationId }),
    });
    const data = await res.json();
    entry.duration_ms = Date.now() - startMs;

    if (data.status === 'ok') {
      const rowCount = Array.isArray(data.rows) ? data.rows.length : 0;
      entry.status = 'ok';
      entry.detail = `${rowCount} row${rowCount === 1 ? '' : 's'} returned`;
      renderTable(data.columns, data.rows, {
        runNumber: entry.sequence_number,
        durationMs: entry.duration_ms,
      });
    } else if (data.status === 'blocked') {
      entry.status = 'error';
      entry.detail = BLOCKED_MESSAGE;
      renderMessage(BLOCKED_MESSAGE, 'error');
    } else if (data.status === 'expired') {
      // A session timeout/completion, not a SQL problem — don't lump it under
      // the "Query didn't run —" prefix below, which implies the query itself
      // was at fault.
      entry.status = 'error';
      entry.detail = data.error || 'Your test session has ended.';
      renderMessage(data.error || 'Your test session has ended.', 'error');
    } else {
      // query_error (or any other unexpected non-ok status) -> show the real message.
      entry.status = 'error';
      entry.detail = data.error || 'Unknown error.';
      renderMessage(
        "Query didn't run — " + (data.error || 'Unknown error.'),
        'error'
      );
    }
  } catch (err) {
    entry.duration_ms = Date.now() - startMs;
    entry.status = 'error';
    entry.detail = 'Could not reach the server.';
    renderMessage('Query did not run: could not reach the server.', 'error');
  } finally {
    setBusy(false);
    renderRunHistory();
  }
}

// Shows the submit confirmation modal and resolves true/false depending on
// which button the candidate clicks. Reusable across repeated Submit clicks
// (e.g. across milestones) — both listeners are removed after either fires,
// so no stale handler accumulates from a prior open.
function showSubmitConfirm() {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('confirm-modal-backdrop');
    const cancelBtn = document.getElementById('confirm-cancel-btn');
    const yesBtn = document.getElementById('confirm-submit-btn');

    if (!backdrop || !cancelBtn || !yesBtn) {
      // Markup missing for some reason — never silently block submission.
      resolve(true);
      return;
    }

    function cleanup(result) {
      backdrop.classList.remove('visible');
      cancelBtn.removeEventListener('click', onCancel);
      yesBtn.removeEventListener('click', onYes);
      resolve(result);
    }
    function onCancel() {
      cleanup(false);
    }
    function onYes() {
      cleanup(true);
    }

    backdrop.classList.add('visible');
    cancelBtn.addEventListener('click', onCancel);
    yesBtn.addEventListener('click', onYes);
  });
}

// Submit only ever fires on an explicit click of the Submit button. A
// confirmation step sits between the click and the actual grading request, so
// one mis-click can no longer end an attempt without warning.
async function handleSubmit() {
  // Minimum-length guard: block submission client-side (no request fires, no
  // confirmation shown) if the query is too short. Run is unaffected.
  if (getSql().trim().length < MIN_SQL_LENGTH) {
    renderMessage(
      'Your query is too short to submit — please write a complete query.',
      'error'
    );
    return;
  }

  const confirmed = await showSubmitConfirm();
  if (!confirmed) return;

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
        // Tie this submission to the chat session so the server can drive the
        // conversational relay + milestone advancement from the single grading
        // path. Empty string when the chat hasn't started yet (no session).
        conversation_id: chatConversationId,
        // Advisory behavioral integrity signals batched with this submission
        // (paste + focus-loss). Purely additive metadata for later review —
        // the server must never let this influence overall/pass-fail.
        behavioral_signals: buildBehavioralSignals(),
      }),
    });
    const data = await res.json();

    if (data.overall === 'blocked') {
      renderMessage(BLOCKED_MESSAGE, 'error');
    } else if (data.overall === 'query_error') {
      renderMessage('Submission error — ' + (data.error || 'Unknown error.'), 'error');
    } else if (data.overall === 'expired') {
      // A session timeout/completion, not a submission problem — don't lump it
      // under the "Submission error —" prefix below.
      renderMessage(data.error || 'Your test session has ended.', 'error');
    } else {
      // pass / fail / pass_with_warning -> banner, unchanged.
      renderBanner(data.overall);
    }

    // Server-driven side effects, present only when a chat session was attached:
    // (a) show the interviewer's relay in the chat panel with no candidate typing,
    // (b) reflect any milestone advancement in the read-only status display.
    if (data.session_reset) {
      appendChatMessage(SESSION_RESET_NOTICE, 'notice');
    }
    if (typeof data.chat_message === 'string' && data.chat_message) {
      appendChatMessage(data.chat_message, 'bot');
    }
    if (typeof data.milestone === 'string' && data.milestone) {
      const milestoneEl = document.getElementById('milestone-select');
      if (milestoneEl) milestoneEl.value = data.milestone;
      updateProgressQuestion(data.milestone);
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
    renderRunHistory();
  }
}

runBtn.addEventListener('click', handleRun);
submitBtn.addEventListener('click', handleSubmit);

// Apply the screening-mode header layout: hide the milestone dropdown and the
// Submit button (screening never grades) and reveal the "Problem: X" indicator.
// No-op in Track B. display is toggled directly (not the [hidden] attribute) so
// the .milestone { display: flex } rule can never override it.
function initScreeningMode() {
  if (!IS_SCREENING) return;

  const milestoneControls = document.getElementById('milestone-controls');
  if (milestoneControls) milestoneControls.style.display = 'none';
  if (submitBtn) submitBtn.style.display = 'none';

  const indicator = document.getElementById('problem-indicator');
  const value = document.getElementById('problem-value');
  if (value) value.textContent = PROBLEM_LETTER;
  if (indicator) indicator.style.display = 'flex';
}

initScreeningMode();

// Show the static sample-data preview on load, before any Run/Submit. In
// screening mode this is the selected problem's reference table; otherwise the
// default vendor_table3_raw. The first Run replaces it with live query output
// via renderTable (see handleRun).
if (IS_SCREENING) {
  const preview = PROBLEM_TABLES[PROBLEM_LETTER];
  renderSamplePreview(preview.table, preview.columns, preview.rows);
} else {
  renderSamplePreview('vendor_table3_raw', SAMPLE_COLUMNS, SAMPLE_ROWS);
}

// ---------------------------------------------------------------------------
// Chat panel — in-page assistant wired to /api/chat/message.
//
// Purely additive: does not touch the editor/output/Run/Submit logic above.
// Reuses the same `stage` this page already derived from the URL (screening vs
// milestone/default) for every call — no separate detection. State is kept in
// module-level variables only (no localStorage/sessionStorage), matching the
// project's no-browser-storage rule.
// ---------------------------------------------------------------------------
const CHAT_STAGE = IS_SCREENING ? 'screening' : 'milestone';

// Candidate-facing text for a silent session rebuild (session_reset: true on
// the response), shown once via appendChatMessage(..., 'notice') at the
// moment it arrives — never persisted, never replayed by
// rehydrateChatTranscript(). Wording differs by stage: screening has no
// milestone concept, so it must not mention "Basic".
const SESSION_RESET_NOTICE = IS_SCREENING
  ? "Your session reconnected after a brief interruption — you're continuing from the start of the problem."
  : "Your session reconnected after a brief interruption — you're continuing from the Basic milestone.";

// One-time candidate-facing notices for Section 6 item 4 (silent fallback on
// an unrecognized ?problem=/?milestone= link param). Shown once at bootstrap,
// never persisted or replayed by rehydrateChatTranscript() — same pattern as
// SESSION_RESET_NOTICE above.
const PROBLEM_PARAM_INVALID_NOTICE =
  "The problem link you used wasn't recognized, so a problem was chosen for you instead.";
const MILESTONE_PARAM_INVALID_NOTICE =
  "The milestone link you used wasn't recognized, so the default milestone was kept.";

// Shown when a single-use OTP link (Section 5a + 5b) is rejected outright —
// the UI locks permanently in this case (see startBootstrap() below), so
// these are the last thing the candidate sees, not a one-time notice above
// an otherwise-working session.
const OTP_INVALID_NOTICE =
  'This link is not valid. Please contact your recruiter for a new link.';
const OTP_USED_NOTICE =
  'This link has already been used. Please contact your recruiter for a new link.';

// Random per-session identifier required by Dify as its "user" field. Distinct
// from any milestone-tracking user_id used elsewhere. Uses crypto.randomUUID()
// when available, with a plain RFC-4122-v4 fallback.
function generateChatUserId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const difyUserId = generateChatUserId();

// Server-generated session id, carried in the URL as ?cid=. "" tells the
// backend to start a new conversation; updated from each response so the thread
// continues across turns, and now also seeded from the URL so a reload or a
// server cold start resumes the same session instead of silently restarting it.
//
// Deliberately NOT stored in localStorage/sessionStorage: session state has to
// stay server-verifiable for integrity purposes, never client-editable.
let chatConversationId =
  new URLSearchParams(window.location.search).get('cid') || '';

// Candidate-supplied identity, captured once via the identity modal (see
// showIdentityModal() below) before the first session is ever created.
// Empty strings are sent as-is; server.js treats a blank/whitespace-only
// value as "not provided" (see sanitizeIdentityField()).
let candidateName = '';
let candidateEmail = '';

// Append/replace ?cid= without reloading, so the candidate can refresh or
// reopen the tab and land back in the same session.
function setSessionIdInUrl(cid) {
  const url = new URL(window.location.href);
  url.searchParams.set('cid', cid);
  window.history.replaceState({}, '', url.toString());
}

async function createSession(stage) {
  const res = await fetch('/api/session/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage, candidateName, candidateEmail, otp: OTP_PARAM }),
  });
  if (!res.ok) {
    let data = null;
    try {
      data = await res.json();
    } catch (_e) {
      // fall through with data === null
    }
    const err = new Error('session_create_failed');
    err.otpError = data && data.error ? data.error : 'unknown';
    throw err;
  }
  const data = await res.json();
  return (data && data.conversation_id) || '';
}

// Returns the stored session when one was rehydrated, otherwise null after
// minting a fresh one. Never throws: a failure here must not block the page.
async function bootstrapSession() {
  const stage = IS_SCREENING ? 'screening' : 'milestone';

  if (chatConversationId) {
    try {
      const res = await fetch(
        `/api/session/${encodeURIComponent(chatConversationId)}`
      );
      const data = await res.json();
      // Hard lock: a finished session (submitted or expired) returns only
      // { exists: true, ended: true, reason } — no stage, no transcript, no
      // editor content. Check this BEFORE the stage-match check below, since
      // an ended response has no `stage` field and would otherwise fail that
      // check and fall through into minting a brand-new session for a cid
      // that's actually done.
      if (data && data.exists && data.ended) {
        return { ended: true, reason: data.reason || null };
      }
      // Only rehydrate a session that actually matches this page's stage. A
      // cid carried over from a track switch (e.g. the "Switch to Screening
      // track" nav link) still resolves to a real, existing session — just
      // one created for the OTHER track. Without this check we'd replay that
      // session's mismatched transcript into the chat panel while the editor
      // already shows the new track's problem. The server's own
      // getOrCreateChatSession() applies this identical stage check, but only
      // once the candidate sends a chat message; checking here too closes the
      // window where a stale, wrong-track transcript would otherwise be
      // visible from page load until that first message.
      if (data && data.exists && data.stage === stage) return data;
    } catch (_e) {
      // Fall through and start fresh rather than stranding the candidate.
    }
  }

  try {
    chatConversationId = await createSession(stage);
    if (chatConversationId) setSessionIdInUrl(chatConversationId);
  } catch (e) {
    if (e && (e.otpError === 'otp_invalid' || e.otpError === 'otp_used')) {
      return { otpLocked: e.otpError };
    }
    // Any other failure: leave chatConversationId as-is; the chat handler
    // still mints one on its first turn, so the interview degrades to
    // pre-persistence behavior.
    return null;
  }

  if (!chatConversationId) return null;

  // POST /api/session/new intentionally returns only { conversation_id, stage }
  // (an established, test-locked contract) — it doesn't carry createdAt or the
  // TTL config the progress-indicator timer needs. One follow-up GET gives a
  // fresh session the exact same shape a rehydrated one already gets above,
  // so the timer/progress setup below can treat both cases identically.
  try {
    const res = await fetch(`/api/session/${encodeURIComponent(chatConversationId)}`);
    const data = await res.json();
    if (data && data.exists && !data.ended) return data;
  } catch (_e) {
    // Fall through — the timer just won't have a createdAt to work from.
  }
  return null;
}

// Replay a stored transcript into the chat pane. The synthetic empty "start"
// turn is skipped so the restored view matches what the candidate actually saw.
function rehydrateChatTranscript(session) {
  const messages = (session && session.messages) || [];
  for (const m of messages) {
    if (!m || typeof m.content !== 'string') continue;
    if (m.role === 'user' && m.content === '') continue;
    appendChatMessage(m.content, m.role === 'user' ? 'user' : 'bot');
  }
  return messages.length > 0;
}

// Restore the milestone dropdown to the session's authoritative position, so a
// candidate who had advanced does not reappear at "basic" after a cold start.
function rehydrateMilestone(session) {
  if (!session || !VALID_MILESTONES.includes(session.currentMilestone)) return;
  const el = document.getElementById('milestone-select');
  if (el) el.value = session.currentMilestone;
}

// Reconcile the screening problem letter with the session's authoritative
// server-side value on restore. Mirrors rehydrateMilestone() above, but for
// Screening's problem letter instead of Milestone's dropdown. No-op outside
// screening mode, for a fresh (non-restored) session, or when the server
// value is missing/invalid — in all of those cases the module-load pick
// already stands and needs no correction.
function rehydrateProblem(restored) {
  if (!IS_SCREENING || !restored) return;
  const serverChoice = restored.problemChoice;
  if (!PROBLEM_LETTERS_FOR_REHYDRATE.includes(serverChoice)) return;
  if (serverChoice === PROBLEM_LETTER) return;

  PROBLEM_LETTER = serverChoice;

  // Keep the URL's ?problem= in sync, same pattern as the module-load pick.
  const url = new URL(window.location.href);
  url.searchParams.set('problem', PROBLEM_LETTER);
  window.history.replaceState({}, '', url.toString());

  // Correct the badge, if the screening indicator is already showing.
  const value = document.getElementById('problem-value');
  if (value) value.textContent = PROBLEM_LETTER;

  // Correct the sample-data preview to match the real problem. Safe to
  // re-render unconditionally here: this runs inside bootstrapSession()'s
  // resolution, before the candidate has had a chance to click Run (which
  // would replace the preview with live output via renderTable()).
  const preview = PROBLEM_TABLES[PROBLEM_LETTER];
  if (preview) renderSamplePreview(preview.table, preview.columns, preview.rows);
}

// Reconcile the editor's contents with the session's last-saved SQL on
// restore, mirroring rehydrateMilestone()/rehydrateProblem() above. Applies
// to BOTH tracks (unlike rehydrateProblem, which is screening-only) since
// Charchit's finding covers the editor generically, not one track. No-op if
// there's nothing saved yet, or if the current editor content already
// matches (e.g. STARTER_SQL on both sides).
function rehydrateEditor(restored) {
  if (!restored) return;
  const saved = restored.editorSql;
  if (typeof saved !== 'string' || saved.length === 0) return;
  if (saved === getSql()) return;

  // The programmatic dispatch below will itself fire the updateListener and
  // schedule a redundant auto-save of the exact content we just restored;
  // suppress that one save so restoring doesn't immediately re-save.
  suppressNextEditorSave = true;
  setSql(saved);
}

// Restore the Run history panel from the session's server-side runHistory, the
// same way rehydrateChatTranscript() restores the chat transcript — this used
// to be sourced purely from the client-side runLog array, which reset on
// every page reload, unlike the chat transcript. Only the entries since the
// last Submit belong to the "current attempt" panel: a Submit already clears
// it client-side (see handleSubmit's finally block), so a reload right after
// submitting should show it empty too, not replay the finished milestone's
// old runs.
function rehydrateRunHistory(restored) {
  if (!restored || !Array.isArray(restored.runHistory)) return;

  const history = restored.runHistory;
  let sinceIdx = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].source === 'submit') {
      sinceIdx = i + 1;
      break;
    }
  }
  const relevant = history.slice(sinceIdx);
  if (relevant.length === 0) return;

  relevant.forEach((h) => {
    runSequence += 1;
    runLog.push({
      timestamp: h.timestamp,
      sequence_number: runSequence,
      sql_length: typeof h.sql === 'string' ? h.sql.length : 0,
      sql_text: typeof h.sql === 'string' ? h.sql : '',
      // Duration/exact row count aren't persisted server-side for a Run
      // (only sql/status/error/timestamp are) — restored entries show a
      // generic status instead of "N rows returned"; new runs after this
      // still show full detail as before.
      duration_ms: null,
      status: h.error ? 'error' : 'ok',
      detail: h.error || 'ok',
    });
  });
  renderRunHistory();
}

// ---------------------------------------------------------------------------
// Progress/timer indicator (topbar) — a visible countdown + (Milestone only)
// "Question X of 3" so a candidate can pace themselves instead of guessing
// how much time/how many stages are left. Absent from the app entirely
// before this; both pieces are computed client-side from server-provided
// anchors (createdAt, testSessionTtlMinutes) so a TTL config change on the
// server doesn't require a matching frontend change.
// ---------------------------------------------------------------------------
const PROGRESS_WARN_THRESHOLD_MS = 5 * 60 * 1000; // last 5 minutes
let progressTimerInterval = null;

function formatCountdown(remainingMs) {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000));
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')} remaining`;
}

// Called on initial load and again after every Submit that advances the
// milestone, so "Question X of 3" always reflects the session's real
// position. No-op in Screening (no fixed question count for one open-ended
// problem) or if the milestone value isn't recognized.
function updateProgressQuestion(milestone) {
  if (IS_SCREENING) return;
  const idx = VALID_MILESTONES.indexOf(milestone);
  if (idx === -1) return;
  const labelEl = document.getElementById('progress-question-label');
  const valueEl = document.getElementById('progress-question-value');
  if (labelEl) labelEl.style.display = '';
  if (valueEl) {
    valueEl.style.display = '';
    valueEl.textContent = `${idx + 1} of ${VALID_MILESTONES.length}`;
  }
}

// Starts the countdown from a session's createdAt + TTL. Safe to call once
// per page load; does nothing if the anchors aren't present (e.g. bootstrap
// failed) rather than showing a misleading timer.
function startProgressIndicator(restored) {
  if (!restored || typeof restored.createdAt !== 'string') return;
  const ttlMinutes =
    typeof restored.testSessionTtlMinutes === 'number' ? restored.testSessionTtlMinutes : 30;
  const expiresAtMs = new Date(restored.createdAt).getTime() + ttlMinutes * 60 * 1000;
  if (!Number.isFinite(expiresAtMs)) return;

  const indicatorEl = document.getElementById('progress-indicator');
  const timerEl = document.getElementById('progress-timer');
  if (!indicatorEl || !timerEl) return;
  indicatorEl.style.display = '';

  if (!IS_SCREENING) updateProgressQuestion(restored.currentMilestone);

  function tick() {
    const remainingMs = expiresAtMs - Date.now();
    timerEl.textContent = formatCountdown(remainingMs);
    timerEl.classList.toggle('progress-timer-warn', remainingMs <= PROGRESS_WARN_THRESHOLD_MS);
    if (remainingMs <= 0 && progressTimerInterval) {
      clearInterval(progressTimerInterval);
      progressTimerInterval = null;
    }
  }
  tick();
  if (progressTimerInterval) clearInterval(progressTimerInterval);
  progressTimerInterval = setInterval(tick, 1000);
}

// Shows the identity-capture modal and resolves once the candidate clicks
// Continue (with or without filling either field). Never shown when a
// ?cid= is already present (see the gating logic below) — a rehydrated
// session must never interrupt an in-progress interview with this.
function showIdentityModal() {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('identity-modal-backdrop');
    const nameInput = document.getElementById('identity-name-input');
    const emailInput = document.getElementById('identity-email-input');
    const continueBtn = document.getElementById('identity-continue-btn');

    if (!backdrop || !continueBtn) {
      // Markup missing for some reason — never block the interview on it.
      resolve();
      return;
    }

    backdrop.classList.add('visible');
    if (nameInput) nameInput.focus();

    continueBtn.addEventListener(
      'click',
      () => {
        candidateName = nameInput ? nameInput.value : '';
        candidateEmail = emailInput ? emailInput.value : '';
        backdrop.classList.remove('visible');
        resolve();
      },
      { once: true }
    );
  });
}

const chatHistoryEl = document.getElementById('chat-history');
const chatInputEl = document.getElementById('chat-input');
const chatSendBtn = document.getElementById('chat-send-btn');

// Block clipboard pastes into the chat input too — same rationale as the
// editor's paste handler above, and closes a real pre-existing gap: paste
// into chat was never even captured before this, let alone blocked.
if (chatInputEl) {
  chatInputEl.addEventListener('paste', (event) => {
    const text = (event.clipboardData && event.clipboardData.getData('text')) || '';
    const pastedCharCount = text.length;
    behavioral.pasteEvents.push({
      timestamp: new Date().toISOString(),
      pastedCharCount,
      resultingEditorCharCount: null, // not applicable outside the SQL editor
      blocked: true,
      target: 'chat',
    });
    if (pastedCharCount > 0) notifyPasteBlocked('chat');
    event.preventDefault();
  });
}

// role: 'bot' | 'user' | 'system'. Appends a bubble and keeps the view pinned
// to the newest message. Returns the element so callers can remove it (loading).
function appendChatMessage(text, role) {
  const div = document.createElement('div');
  div.className = `chat-msg chat-msg-${role}`;
  if (role === 'bot') {
    div.innerHTML = linkifyPracticeLink(escapeHtml(text), window.location.origin);
  } else {
    div.textContent = text;
  }
  chatHistoryEl.appendChild(div);
  chatHistoryEl.scrollTop = chatHistoryEl.scrollHeight;
  return div;
}

function appendChatLoading() {
  const div = document.createElement('div');
  div.className = 'chat-msg chat-msg-loading';
  div.textContent = '…';
  chatHistoryEl.appendChild(div);
  chatHistoryEl.scrollTop = chatHistoryEl.scrollHeight;
  return div;
}

function setChatBusy(busy) {
  chatInputEl.disabled = busy;
  chatSendBtn.disabled = busy;
  if (hintBtn) hintBtn.disabled = busy;
  // Auto-focusing the chat input is only a convenience on desktop's
  // side-by-side layout. Below the 769px breakpoint (matching styles.css's
  // stacked mobile layout, where the page itself scrolls), focusing this
  // input — which sits at the bottom of a much taller stacked page — drags
  // the whole viewport down and off the SQL Editor/Output pair on load.
  const isDesktopWidth = window.matchMedia('(min-width: 769px)').matches;
  if (!busy && isDesktopWidth) chatInputEl.focus();
}

// Post one chat turn. `optimistic` controls whether the candidate's own message
// is rendered first (true for user sends; false for the silent opening trigger).
// `opts.wantsHint` routes this turn through the server's hint branch instead
// of the normal conversational flow (see handleHintRequest() below).
async function sendChatMessage(message, optimistic, opts) {
  const wantsHint = Boolean(opts && opts.wantsHint);
  if (optimistic) appendChatMessage(message, 'user');
  setChatBusy(true);
  const loading = appendChatLoading();

  try {
    const res = await fetch('/api/chat/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: CHAT_STAGE,
        message,
        conversation_id: chatConversationId,
        dify_user_id: difyUserId,
        // Screening mode forwards the page's chosen problem letter so the bot
        // presents the same problem the editor/preview shows; null otherwise.
        problem: CHAT_STAGE === 'screening' ? PROBLEM_LETTER : null,
        ...(wantsHint ? { wantsHint: true } : {}),
      }),
    });
    const data = await res.json();
    loading.remove();

    if (data && data.error) {
      // Backend { error: true, message } shape -> visible system message.
      appendChatMessage(
        data.message || 'The assistant is unavailable right now. Please try again.',
        'system'
      );
    } else {
      if (typeof data.conversation_id === 'string' && data.conversation_id) {
        chatConversationId = data.conversation_id;
        // Keep the URL's ?cid= in sync so a refresh lands on the actual
        // current session id, not a stale one — this matters most exactly
        // when a reset just happened and the id changed underneath us.
        setSessionIdInUrl(chatConversationId);
      }
      if (data.session_reset) {
        appendChatMessage(SESSION_RESET_NOTICE, 'notice');
      }
      appendChatMessage(data.answer || '(no response)', 'bot');
    }
  } catch (err) {
    loading.remove();
    appendChatMessage('Could not reach the assistant. Please try again.', 'system');
  } finally {
    setChatBusy(false);
  }
}

function handleChatSend() {
  const text = chatInputEl.value.trim();
  if (!text) return;
  chatInputEl.value = '';
  sendChatMessage(text, true);
}

const hintBtn = document.getElementById('hint-btn');

function handleHintRequest() {
  sendChatMessage('Requesting a hint…', true, { wantsHint: true });
}

// Only wire the chat if its DOM is present (defensive; it always is).
if (chatHistoryEl && chatInputEl && chatSendBtn) {
  chatSendBtn.addEventListener('click', handleChatSend);
  chatInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleChatSend();
    }
  });

  // Hints are Milestone-track only (Screening's integrity mechanism is the
  // pushback taxonomy, not hints) — hidden entirely in screening mode rather
  // than shown-then-declined.
  if (hintBtn && !IS_SCREENING) {
    hintBtn.style.display = '';
    hintBtn.addEventListener('click', handleHintRequest);
  }

  // Hard lock UI: replaces the editor/output/chat panes with a neutral
  // "this session has ended" message and permanently disables Run/Submit/chat,
  // for a cid whose session is already submitted or expired. No transcript or
  // editor content is ever fetched for this case (see bootstrapSession()).
  function showSessionEnded() {
    const panes = document.getElementById('panes');
    const ended = document.getElementById('session-ended');
    const indicator = document.getElementById('progress-indicator');
    if (panes) panes.style.display = 'none';
    if (ended) ended.classList.add('visible');
    if (indicator) indicator.style.display = 'none';
    if (progressTimerInterval) {
      clearInterval(progressTimerInterval);
      progressTimerInterval = null;
    }
    setBusy(true);
    setChatBusy(true);
  }

  // Resolve the session BEFORE the opening turn. If a prior session was
  // rehydrated we replay its transcript instead of firing the "start" trigger
  // again — otherwise a reload would append a duplicate opening message and
  // desynchronize the stored transcript from what the candidate sees.
  function startBootstrap() {
    setChatBusy(true);
    bootstrapSession()
      .then((restored) => {
        if (restored && restored.ended) {
          showSessionEnded();
          return; // no opening turn, no transcript fetch, nothing further
        }
        if (restored && restored.otpLocked) {
          const notice =
            restored.otpLocked === 'otp_used' ? OTP_USED_NOTICE : OTP_INVALID_NOTICE;
          appendChatMessage(notice, 'notice');
          setBusy(true); // permanently disables Run/Submit
          setChatBusy(true); // permanently disables chat input/send
          return; // no opening turn, no session, nothing further
        }
        if (IS_SCREENING && PROBLEM_PARAM_WAS_INVALID) {
          appendChatMessage(PROBLEM_PARAM_INVALID_NOTICE, 'notice');
        }
        if (!IS_SCREENING && MILESTONE_PARAM_WAS_INVALID) {
          appendChatMessage(MILESTONE_PARAM_INVALID_NOTICE, 'notice');
        }
        const hadTranscript = restored ? rehydrateChatTranscript(restored) : false;
        if (restored) rehydrateMilestone(restored);
        if (restored) rehydrateProblem(restored);
        if (restored) rehydrateEditor(restored);
        if (restored) rehydrateRunHistory(restored);
        if (restored) startProgressIndicator(restored);
        setChatBusy(false);
        if (!hadTranscript) {
          // Fresh session (or an empty one): kick off the bot's opening message.
          // An empty message is the backend's "start" trigger, so the candidate
          // sees the greeting/task without having to type first.
          sendChatMessage('', false);
        }
      })
      .catch(() => {
        setChatBusy(false);
        sendChatMessage('', false);
      });
  }

  // The identity modal only ever appears ahead of a genuinely fresh
  // session — i.e. no ?cid= was present in the URL at module load. A
  // rehydrated session (reload, or a track-switch nav carrying its own
  // cid) must never be interrupted by it.
  if (chatConversationId) {
    startBootstrap();
  } else {
    showIdentityModal().then(startBootstrap);
  }
}
