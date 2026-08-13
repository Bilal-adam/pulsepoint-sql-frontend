'use strict';

/**
 * PulsePoint Admin — OTP link generation + candidate roster (Section 5a + 5b
 * combined: generating a link IS the roster entry).
 *
 * Plain vanilla JS, loaded directly via <script src="/admin.js"> — NOT part
 * of the esbuild bundle (see admin.html), no import statements, no bundler
 * involvement. Same conventions as review.js: all dynamic content is built
 * with plain DOM methods (getElementById, createElement, textContent) —
 * never innerHTML with response data — since roster content (a candidate's
 * name/email) is untrusted and must never be interpreted as markup.
 *
 * The admin secret lives ONLY in a module-level variable, resent as the
 * x-admin-secret header on every request. Never written to
 * localStorage/sessionStorage, matching the rest of this app's rule that
 * session-verifiable state stays out of client storage.
 */

function $(id) {
  return document.getElementById(id);
}

function fmt(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

// Module-level only — never persisted. Re-read from the input on every call
// so the admin can correct a typo without reloading the page.
function currentSecret() {
  return $('admin-secret-input').value || '';
}

function showMessage(text, isError) {
  const el = $('admin-message');
  el.textContent = text;
  el.className = isError ? 'load-message error' : 'load-message';
}

function clearMessage() {
  const el = $('admin-message');
  el.textContent = '';
  el.className = 'load-message';
}

function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function createEmptyState(text) {
  const div = document.createElement('div');
  div.className = 'empty-state';
  div.textContent = text;
  return div;
}

// Shared handling for the two admin-auth failure statuses every endpoint
// here can return, so both generate and refresh show the same clear message.
function messageForAuthFailure(status, body) {
  if (status === 503) return 'Admin access is not configured on this server.';
  if (status === 401) return 'Enter the admin secret.';
  return (body && body.error) || `Request failed (status ${status}).`;
}

async function adminFetch(path, options) {
  const opts = Object.assign({}, options);
  opts.headers = Object.assign({}, opts.headers, { 'x-admin-secret': currentSecret() });
  const res = await fetch(path, opts);
  let body = null;
  try {
    body = await res.json();
  } catch (_e) {
    // no JSON body — leave body null, caller falls back to a generic message
  }
  return { res, body };
}

// ---------------------------------------------------------------------------
// Generate-link form.
// ---------------------------------------------------------------------------
function updateProblemFieldVisibility() {
  const isScreening = $('stage-select').value === 'screening';
  $('problem-field').classList.toggle('hidden', !isScreening);
}

function showGeneratedLink(link) {
  $('generated-link-input').value = link;
  $('generated-link-row').classList.add('visible');
}

function hideGeneratedLink() {
  $('generated-link-row').classList.remove('visible');
  $('generated-link-input').value = '';
}

async function handleGenerate() {
  clearMessage();
  hideGeneratedLink();

  const stage = $('stage-select').value;
  const payload = {
    stage,
    candidateName: $('candidate-name-input').value,
    candidateEmail: $('candidate-email-input').value,
    createdBy: $('created-by-input').value,
  };
  if (stage === 'screening') {
    payload.problem = $('problem-select').value;
  }

  let result;
  try {
    result = await adminFetch('/api/admin/otp/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (_e) {
    showMessage('Could not reach the server — please try again.', true);
    return;
  }

  const { res, body } = result;
  if (!res.ok) {
    showMessage(messageForAuthFailure(res.status, body), true);
    return;
  }

  showGeneratedLink((body && body.link) || '');
  await refreshRoster();
}

async function handleCopyLink() {
  const value = $('generated-link-input').value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    const btn = $('copy-link-btn');
    const original = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => {
      btn.textContent = original;
    }, 1500);
  } catch (_e) {
    // Clipboard API unavailable/denied — the link is still selectable text
    // in the readonly input, so this is a soft failure, not a blocker.
  }
}

// ---------------------------------------------------------------------------
// Roster table.
// ---------------------------------------------------------------------------
const ROSTER_COLUMNS = ['Name', 'Email', 'Stage', 'Problem', 'Created At', 'Used?', 'Used At', 'Consuming IP', 'Possible Duplicate', 'Review'];

function renderRoster(roster) {
  const container = $('roster-content');
  clearChildren(container);

  if (!Array.isArray(roster) || roster.length === 0) {
    container.appendChild(createEmptyState('No links generated yet'));
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  ROSTER_COLUMNS.forEach((label) => {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  roster.forEach((entry) => {
    const tr = document.createElement('tr');

    [
      fmt(entry.candidateName),
      fmt(entry.candidateEmail),
      fmt(entry.stage),
      fmt(entry.problem),
      fmt(entry.createdAt),
    ].forEach((val) => {
      const td = document.createElement('td');
      td.textContent = val;
      tr.appendChild(td);
    });

    const usedTd = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = entry.used ? 'badge-used' : 'badge-unused';
    badge.textContent = entry.used ? 'Used' : 'Unused';
    usedTd.appendChild(badge);
    tr.appendChild(usedTd);

    const usedAtTd = document.createElement('td');
    usedAtTd.textContent = fmt(entry.usedAt);
    tr.appendChild(usedAtTd);

    const ipTd = document.createElement('td');
    ipTd.textContent = fmt(entry.consumingIp);
    tr.appendChild(ipTd);

    const dupTd = document.createElement('td');
    if (Array.isArray(entry.possibleDuplicateOf) && entry.possibleDuplicateOf.length > 0) {
      const dupBadge = document.createElement('span');
      dupBadge.className = 'badge-duplicate';
      dupBadge.textContent = `Possible match: ${entry.possibleDuplicateOf.join(', ')}`;
      dupTd.appendChild(dupBadge);
    } else {
      dupTd.textContent = '—';
    }
    tr.appendChild(dupTd);

    const reviewTd = document.createElement('td');
    if (entry.reviewUrl) {
      const a = document.createElement('a');
      a.href = entry.reviewUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = 'Review →';
      reviewTd.appendChild(a);
    } else {
      reviewTd.textContent = '—';
    }
    tr.appendChild(reviewTd);

    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
  container.appendChild(wrap);
}

async function refreshRoster() {
  let result;
  try {
    result = await adminFetch('/api/admin/otp/list', { method: 'GET' });
  } catch (_e) {
    showMessage('Could not reach the server — please try again.', true);
    return;
  }

  const { res, body } = result;
  if (!res.ok) {
    showMessage(messageForAuthFailure(res.status, body), true);
    renderRoster([]);
    return;
  }

  clearMessage();
  renderRoster(body && body.roster);
}

// ---------------------------------------------------------------------------
// Wire-up.
// ---------------------------------------------------------------------------
function main() {
  updateProblemFieldVisibility();
  $('stage-select').addEventListener('change', updateProblemFieldVisibility);
  $('generate-btn').addEventListener('click', handleGenerate);
  $('copy-link-btn').addEventListener('click', handleCopyLink);
  $('refresh-btn').addEventListener('click', refreshRoster);
}

main();
