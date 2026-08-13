'use strict';

/**
 * PulsePoint Integrity Review — read-only reviewer page.
 *
 * Plain vanilla JS, loaded directly via <script src="/review.js"> — NOT part
 * of the esbuild bundle (see review.html), no import statements, no bundler
 * involvement. Pure presentation layer over the existing, unmodified
 * GET /api/session/:conversation_id/integrity-summary endpoint: no new
 * backend logic, no new signals, no grading impact.
 *
 * All dynamic content is built with plain DOM methods (getElementById,
 * createElement, textContent) — never innerHTML with response data — since
 * stored session content (a candidate's SQL text, pushback detail, etc.) is
 * untrusted and must never be interpreted as markup.
 */

function $(id) {
  return document.getElementById(id);
}

// Null/undefined-safe formatting for table/stat cells. Numbers get a fixed
// precision so long floats (growth_ratio, time_to_first_run_seconds) stay
// readable; everything else falls back to a plain em-dash placeholder.
function fmt(value, digits) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number' && typeof digits === 'number') {
    return Number.isFinite(value) ? value.toFixed(digits) : '—';
  }
  return String(value);
}

function showLoadMessage(text, isError) {
  const el = $('load-message');
  el.textContent = text;
  el.className = isError ? 'load-message error' : 'load-message';
  el.style.display = '';
  $('review-content').style.display = 'none';
}

function showContent() {
  $('load-message').style.display = 'none';
  $('review-content').style.display = '';
}

function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function createStatBlock(label, value) {
  const block = document.createElement('div');
  block.className = 'stat-block';

  const labelEl = document.createElement('div');
  labelEl.className = 'stat-label';
  labelEl.textContent = label;

  const valueEl = document.createElement('div');
  valueEl.className = 'stat-value';
  valueEl.textContent = value;

  block.appendChild(labelEl);
  block.appendChild(valueEl);
  return block;
}

function createEmptyState(text) {
  const div = document.createElement('div');
  div.className = 'empty-state';
  div.textContent = text;
  return div;
}

// ---------------------------------------------------------------------------
// Submissions table.
// ---------------------------------------------------------------------------
const SUBMISSION_COLUMNS = [
  'Timestamp',
  'Source',
  'Milestone / Problem',
  'Overall',
  'Num Runs',
  'Growth Ratio',
  'Time to First Run (s)',
  'Bulk Pattern',
];

function renderSubmissions(submissions) {
  const container = $('submissions-content');
  clearChildren(container);

  if (!Array.isArray(submissions) || submissions.length === 0) {
    container.appendChild(createEmptyState('No submissions yet'));
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  SUBMISSION_COLUMNS.forEach((label) => {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  submissions.forEach((row) => {
    const tr = document.createElement('tr');

    const cells = [
      fmt(row.timestamp),
      fmt(row.source),
      row.milestone !== null && row.milestone !== undefined ? row.milestone : fmt(row.problem),
      fmt(row.overall),
      fmt(row.num_runs),
      fmt(row.growth_ratio, 3),
      fmt(row.time_to_first_run_seconds, 2),
    ];
    cells.forEach((val) => {
      const td = document.createElement('td');
      td.textContent = val;
      tr.appendChild(td);
    });

    // Bulk-pattern column rendered as a distinct visual flag when true.
    const bulkTd = document.createElement('td');
    if (row.bulk_pattern === true) {
      const badge = document.createElement('span');
      badge.className = 'badge-bulk';
      badge.textContent = 'BULK';
      bulkTd.appendChild(badge);
    } else {
      bulkTd.textContent = '—';
    }
    tr.appendChild(bulkTd);

    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
  container.appendChild(wrap);
}

// ---------------------------------------------------------------------------
// Behavioral totals (paste_summary + focus_summary).
// ---------------------------------------------------------------------------
function renderBehavioralTotals(pasteSummary, focusSummary) {
  const container = $('behavioral-content');
  clearChildren(container);

  const paste = pasteSummary || {};
  const focus = focusSummary || {};

  container.appendChild(createStatBlock('Paste Events', fmt(paste.total_paste_events)));
  container.appendChild(createStatBlock('Pasted Chars', fmt(paste.total_pasted_chars)));
  container.appendChild(createStatBlock('Typed Chars', fmt(paste.total_typed_chars)));
  container.appendChild(createStatBlock('Blur Events', fmt(focus.total_blur_events)));
  container.appendChild(createStatBlock('Blur Time (ms)', fmt(focus.total_blur_ms)));
}

// ---------------------------------------------------------------------------
// Screening pushback signals (screening_pushback_summary).
// ---------------------------------------------------------------------------
function renderPushbackSummary(summary) {
  const lineEl = $('pushback-summary-line');
  const detailContainer = $('pushback-detail-content');
  clearChildren(lineEl);
  clearChildren(detailContainer);

  const s = summary || {};
  const counts = s.verdict_counts || {};
  const detail = Array.isArray(s.detail) ? s.detail : [];

  // "Triggers fired: N — pending: a, genuine: b, ai_leaning: c, inconclusive: d"
  lineEl.appendChild(document.createTextNode(`Triggers fired: ${fmt(s.total_triggers_fired)} — pending: `));
  const pendingSpan = document.createElement('span');
  pendingSpan.textContent = fmt(counts.pending);
  lineEl.appendChild(pendingSpan);
  lineEl.appendChild(document.createTextNode(', genuine: '));
  const genuineSpan = document.createElement('span');
  genuineSpan.className = 'count-genuine';
  genuineSpan.textContent = fmt(counts.genuine);
  lineEl.appendChild(genuineSpan);
  lineEl.appendChild(document.createTextNode(', ai_leaning: '));
  const aiSpan = document.createElement('span');
  aiSpan.className = 'count-ai_leaning';
  aiSpan.textContent = fmt(counts.ai_leaning);
  lineEl.appendChild(aiSpan);
  lineEl.appendChild(document.createTextNode(`, inconclusive: ${fmt(counts.inconclusive)}`));

  if (detail.length === 0) {
    detailContainer.appendChild(createEmptyState('No pushback signals recorded'));
    return;
  }

  const list = document.createElement('ul');
  list.className = 'detail-list';
  detail.forEach((entry) => {
    const li = document.createElement('li');
    li.className = 'detail-item';
    const parts = [`Trigger ${fmt(entry.trigger)}`, `verdict: ${fmt(entry.verdict)}`];
    if (entry.timestamp !== undefined && entry.timestamp !== null) {
      parts.push(fmt(entry.timestamp));
    }
    li.textContent = parts.join(' — ');
    list.appendChild(li);
  });
  detailContainer.appendChild(list);
}

// ---------------------------------------------------------------------------
// Session resets (reset_summary) — silent session rebuilds (unknown/expired
// conversation_id, or Redis unreachable after a cold start). Distinguishes
// "clean signal history" (count === 0) from "signal history may be
// incomplete due to a reset" (count > 0) — see server.js's newSessionObject.
// ---------------------------------------------------------------------------
function renderResetSummary(resetSummary) {
  const container = $('reset-summary-content');
  clearChildren(container);

  const s = resetSummary || {};
  const events = Array.isArray(s.events) ? s.events : [];

  if (!s.count) {
    container.appendChild(createEmptyState('No session resets recorded'));
    return;
  }

  const line = document.createElement('div');
  line.textContent = `${fmt(s.count)} session reset(s) occurred`;
  container.appendChild(line);

  const list = document.createElement('ul');
  list.className = 'detail-list';
  events.forEach((entry) => {
    const li = document.createElement('li');
    li.className = 'detail-item';
    li.textContent = `Reset at ${fmt(entry.timestamp)}`;
    list.appendChild(li);
  });
  container.appendChild(list);
}

// ---------------------------------------------------------------------------
// Device / network (device_info) — Section 5c. Reviewer-only, never shown
// to or influenced by the candidate.
// ---------------------------------------------------------------------------
function renderDeviceInfo(deviceInfo) {
  const container = $('device-info-content');
  clearChildren(container);

  if (!deviceInfo || (!deviceInfo.ip && !deviceInfo.userAgent)) {
    container.appendChild(createEmptyState('No device info captured for this session'));
    return;
  }

  const ipLine = document.createElement('div');
  ipLine.textContent = `IP: ${fmt(deviceInfo.ip)}`;
  container.appendChild(ipLine);

  const uaLine = document.createElement('div');
  uaLine.textContent = `User-Agent: ${fmt(deviceInfo.userAgent)}`;
  container.appendChild(uaLine);

  const capturedLine = document.createElement('div');
  capturedLine.textContent = `Captured: ${fmt(deviceInfo.capturedAt)}`;
  container.appendChild(capturedLine);
}

// ---------------------------------------------------------------------------
// Header / status line.
// ---------------------------------------------------------------------------
function renderHeader(cid, data) {
  $('cid-display').textContent = cid;
  const statusEl = $('status-line');
  clearChildren(statusEl);
  const stageLine = document.createElement('div');
  stageLine.textContent = `Stage: ${fmt(data.stage)}`;
  const createdLine = document.createElement('div');
  createdLine.textContent = `Created: ${fmt(data.created_at)}`;
  statusEl.appendChild(stageLine);
  statusEl.appendChild(createdLine);

  // Candidate identity — optional, so only rendered when at least one of
  // name/email was actually captured. Uses textContent (not innerHTML):
  // this is candidate-supplied data and must never be interpreted as markup.
  if (data.candidate_name || data.candidate_email) {
    const identityLine = document.createElement('div');
    const parts = [];
    if (data.candidate_name) parts.push(data.candidate_name);
    if (data.candidate_email) parts.push(data.candidate_email);
    identityLine.textContent = `Candidate: ${parts.join(' — ')}`;
    statusEl.appendChild(identityLine);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap.
// ---------------------------------------------------------------------------
async function main() {
  const cid = new URLSearchParams(window.location.search).get('cid');

  if (!cid) {
    showLoadMessage('No conversation_id provided — append ?cid=<id> to this URL', false);
    return;
  }

  $('cid-display').textContent = cid;
  showLoadMessage('Loading…', false);

  let res;
  try {
    res = await fetch(`/api/session/${encodeURIComponent(cid)}/integrity-summary`);
  } catch (err) {
    showLoadMessage('Could not load integrity summary — please try again.', true);
    return;
  }

  if (res.status === 404) {
    showLoadMessage('No session found for that conversation_id.', false);
    return;
  }

  if (!res.ok) {
    showLoadMessage('Could not load integrity summary — please try again.', true);
    return;
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    showLoadMessage('Could not load integrity summary — please try again.', true);
    return;
  }

  renderHeader(cid, data);
  renderSubmissions(data.submissions);
  renderBehavioralTotals(data.paste_summary, data.focus_summary);
  renderPushbackSummary(data.screening_pushback_summary);
  renderResetSummary(data.reset_summary);
  renderDeviceInfo(data.device_info);
  showContent();
}

main();
