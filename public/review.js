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

// `sub`, when provided, renders a small secondary line under the value
// (e.g. the raw millisecond count under a human-readable duration).
function createStatBlock(label, value, sub) {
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

  if (sub !== undefined && sub !== null && sub !== '') {
    const subEl = document.createElement('div');
    subEl.className = 'stat-sub';
    subEl.textContent = sub;
    block.appendChild(subEl);
  }

  return block;
}

// Human-readable duration from raw milliseconds, e.g. 1077929 -> "17m 58s".
// Falls back to an em-dash for anything non-numeric, same convention as fmt().
function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1000);
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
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
// `title`, when present, becomes a native browser tooltip on the column
// header — added after real confusion on a live call about what "Duration"
// and "Bulk Pattern" actually mean (nobody present could answer confidently).
const SUBMISSION_COLUMNS = [
  { label: 'Timestamp' },
  { label: 'Source' },
  { label: 'Milestone / Problem' },
  { label: 'Overall' },
  { label: 'Fail Reason', title: 'Column-name-only breakdown of why this submission didn\'t match — never the actual expected/answer values, just which required columns were missing or which extra columns the query produced.' },
  { label: 'Num Runs' },
  { label: 'Growth Ratio', title: 'First run\'s SQL length divided by the final submitted SQL length.' },
  { label: 'Time to First Run (s)', title: 'Seconds from page load to the candidate\'s first Run click.' },
  { label: 'Duration (s)', title: 'How long the grading call itself took to execute — not candidate time.' },
  { label: 'Bulk Pattern', title: 'Flags a submission made after only one run, with that run already matching the final answer (no iteration).' },
];

// Column-name-only breakdown of why a submission didn't match — never the
// actual expected/actual VALUES (that stays server-side; see server.js's
// fail_reason comment in POST /api/grade). Added after the 2026-08-21 SQL
// Chatbot meeting, where a reviewer had no way to tell "genuine logic bug"
// apart from "candidate just didn't alias a column to the required name."
function formatFailReason(fr) {
  if (!fr) return '—';
  const parts = [];
  if (Array.isArray(fr.missing_columns) && fr.missing_columns.length) {
    parts.push(`missing: ${fr.missing_columns.join(', ')}`);
  }
  if (Array.isArray(fr.unexpected_columns) && fr.unexpected_columns.length) {
    parts.push(`unexpected: ${fr.unexpected_columns.join(', ')}`);
  }
  if (fr.had_value_mismatches) {
    parts.push('value mismatches');
  }
  return parts.length ? parts.join('; ') : '—';
}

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
  SUBMISSION_COLUMNS.forEach((col) => {
    const th = document.createElement('th');
    th.textContent = col.label;
    if (col.title) th.title = col.title;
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
      formatFailReason(row.fail_reason),
      fmt(row.num_runs),
      fmt(row.growth_ratio, 3),
      fmt(row.time_to_first_run_seconds, 2),
      fmt(row.duration_seconds, 2),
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
// SQL Version History (run_history) — every Run/Submit attempt this session
// made, with a coarse line-level diff against the immediately preceding
// entry so a reviewer can see what changed between attempts, not just the
// final query.
// ---------------------------------------------------------------------------

// Minimal line-level diff: lines removed from `before` (not present at the
// same position going forward) render struck-through/red, lines newly
// present in `after` render green. This is intentionally coarse (whole-line,
// not word-level) — good enough to show growth/rewrite patterns without
// pulling in a diff library for a reviewer-only page.
function diffLines(before, after) {
  const beforeLines = (before || '').split('\n');
  const afterLines = (after || '').split('\n');
  const beforeSet = new Set(beforeLines);
  const afterSet = new Set(afterLines);

  const removed = beforeLines.filter((l) => !afterSet.has(l));
  const added = afterLines.filter((l) => !beforeSet.has(l));
  return { removed, added };
}

function appendDiffLine(container, text, kind) {
  const span = document.createElement('span');
  span.className = kind === 'add' ? 'diff-add' : 'diff-remove';
  span.textContent = (kind === 'add' ? '+ ' : '- ') + text;
  container.appendChild(span);
  container.appendChild(document.createElement('br'));
}

function renderVersionHistory(runHistory) {
  const container = $('version-history-content');
  clearChildren(container);

  const history = Array.isArray(runHistory) ? runHistory : [];
  if (history.length === 0) {
    container.appendChild(createEmptyState('No runs recorded yet'));
    return;
  }

  const list = document.createElement('div');
  list.className = 'version-list';

  history.forEach((entry, i) => {
    const item = document.createElement('div');
    item.className = 'version-item';

    const head = document.createElement('div');
    head.className = 'version-item-head';
    const label = entry.source === 'submit' ? 'Submit' : 'Run';
    const isFinal = entry.source === 'submit' && i === history.length - 1;
    const statusText = entry.error ? 'error' : fmt(entry.status);
    const headText = `${label} ${i + 1}${isFinal ? ' (final)' : ''} — ${fmt(entry.timestamp)} — ${statusText}`;
    head.appendChild(document.createTextNode(headText));
    if (isFinal) {
      const tag = document.createElement('span');
      tag.className = 'final-tag';
      tag.textContent = 'final';
      head.appendChild(tag);
    }
    item.appendChild(head);

    const diffEl = document.createElement('div');
    diffEl.className = 'version-diff';
    const sql = typeof entry.sql === 'string' ? entry.sql : '';
    if (i === 0) {
      // First entry: nothing to diff against, show it as all-new.
      sql.split('\n').forEach((line) => appendDiffLine(diffEl, line, 'add'));
    } else {
      const prevSql = typeof history[i - 1].sql === 'string' ? history[i - 1].sql : '';
      const { removed, added } = diffLines(prevSql, sql);
      if (removed.length === 0 && added.length === 0) {
        const unchanged = document.createElement('span');
        unchanged.textContent = '(no change from previous)';
        unchanged.style.color = 'var(--muted)';
        diffEl.appendChild(unchanged);
      } else {
        removed.forEach((line) => appendDiffLine(diffEl, line, 'remove'));
        added.forEach((line) => appendDiffLine(diffEl, line, 'add'));
      }
    }
    item.appendChild(diffEl);

    if (entry.error) {
      const errLine = document.createElement('div');
      errLine.className = 'version-diff';
      errLine.style.color = 'var(--error-text)';
      errLine.textContent = fmt(entry.error);
      item.appendChild(errLine);
    }

    list.appendChild(item);
  });

  container.appendChild(list);
}

// ---------------------------------------------------------------------------
// Chat Transcript (messages) — full chronological transcript so a reviewer
// can see how the candidate reasoned, not just what they submitted.
// ---------------------------------------------------------------------------
function formatClock(iso) {
  if (typeof iso !== 'string' || !iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toTimeString().slice(0, 8); // HH:MM:SS, local to the reviewer's browser
}

function renderChatTranscript(messages) {
  const container = $('transcript-content');
  clearChildren(container);

  const msgs = Array.isArray(messages) ? messages : [];
  if (msgs.length === 0) {
    container.appendChild(createEmptyState('No chat transcript recorded'));
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'transcript';

  msgs.forEach((m) => {
    if (!m || typeof m.content !== 'string' || m.content === '') return;
    const isAssistant = m.role === 'assistant';
    const div = document.createElement('div');
    div.className = `transcript-msg ${isAssistant ? 'assistant' : 'candidate'}`;

    const roleEl = document.createElement('div');
    roleEl.className = 'transcript-role';
    roleEl.textContent = isAssistant ? 'Assistant' : 'Candidate';
    const tsEl = document.createElement('span');
    tsEl.className = 'transcript-ts';
    tsEl.textContent = formatClock(m.timestamp);
    roleEl.appendChild(tsEl);
    div.appendChild(roleEl);

    const bodyEl = document.createElement('div');
    bodyEl.textContent = m.content;
    div.appendChild(bodyEl);

    wrap.appendChild(div);
  });

  container.appendChild(wrap);
}

// ---------------------------------------------------------------------------
// Hints — milestone-track hints the candidate explicitly requested, tiered
// and timestamped, correlated against run_history to show how long it took
// to reach a passing run after each hint.
// ---------------------------------------------------------------------------
function renderHints(hints, runHistory) {
  const container = $('hints-content');
  clearChildren(container);

  const list = Array.isArray(hints) ? hints : [];
  if (list.length === 0) {
    container.appendChild(createEmptyState('No hints requested'));
    return;
  }

  const history = Array.isArray(runHistory) ? runHistory : [];

  list.forEach((hint) => {
    const item = document.createElement('div');
    item.className = 'hint-item';

    const tierEl = document.createElement('span');
    tierEl.className = 'hint-tier';
    tierEl.textContent = `Tier ${fmt(hint.tier)}`;
    item.appendChild(tierEl);

    const body = document.createElement('div');
    const bodyEl = document.createElement('div');
    bodyEl.className = 'hint-body';
    bodyEl.textContent = fmt(hint.text);
    body.appendChild(bodyEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'hint-meta';
    let metaText = `Given at ${formatClock(hint.timestamp)}`;
    // Find the next run/submit AFTER this hint that came back without an
    // error, to show how long it took the candidate to reach a clean run.
    const hintTime = new Date(hint.timestamp).getTime();
    if (Number.isFinite(hintTime)) {
      const nextClean = history.find((h) => {
        const t = new Date(h.timestamp).getTime();
        return Number.isFinite(t) && t > hintTime && !h.error;
      });
      if (nextClean) {
        const deltaSeconds = Math.round((new Date(nextClean.timestamp).getTime() - hintTime) / 1000);
        metaText += ` — candidate ran a clean query ${deltaSeconds}s later`;
      }
    }
    metaEl.textContent = metaText;
    body.appendChild(metaEl);

    item.appendChild(body);
    container.appendChild(item);
  });
}

// ---------------------------------------------------------------------------
// Success Metrics — Section 4 of the feedback doc. Gated on the P0
// data-integrity work being in place first (run_history, hints, paste/focus
// summaries) since all 8 metrics are derived entirely from that data — no
// new backend computation, purely a presentation-layer pass over what the
// integrity-summary endpoint already returns. Formulas per the doc:
//   Time to First Meaningful SQL = t(first_meaningful_edit) - t(question_displayed)
//   Time to Correct Solution     = t(first_pass) - t(question_displayed)
//   SQL Diff Magnitude           = lines added/removed, most recent transition
//   Execution Success Rate       = successful_runs / total_runs
//   Error Recovery Time          = avg(t(next_success) - t(error_run))
//   Hint Dependency               = count + highest tier reached
//   Paste Ratio                  = pasted_chars / (pasted_chars + typed_chars)
//   Solution Evolution Pattern   = growth ratio + run count, formalized beyond
//                                   the raw Bulk Pattern flag
// "question_displayed" is approximated as session creation (created_at) —
// the platform doesn't currently timestamp when the problem text itself
// rendered client-side, only session/run/submit events.
// ---------------------------------------------------------------------------
function renderSuccessMetrics(data) {
  const container = $('success-metrics-content');
  clearChildren(container);

  const runHistory = Array.isArray(data.run_history) ? data.run_history : [];
  const hints = Array.isArray(data.hints) ? data.hints : [];
  const submissions = Array.isArray(data.submissions) ? data.submissions : [];
  const paste = data.paste_summary || {};
  const questionDisplayedMs = new Date(data.created_at).getTime();

  if (runHistory.length === 0 || !Number.isFinite(questionDisplayedMs)) {
    container.appendChild(createEmptyState('Not enough data yet to compute success metrics'));
    return;
  }

  const msSince = (iso) => {
    const t = new Date(iso).getTime();
    return Number.isFinite(t) ? t - questionDisplayedMs : null;
  };

  // Time to First Meaningful SQL — first Run/Submit attempt of any kind.
  const firstAttempt = runHistory[0];
  const timeToFirstSql = msSince(firstAttempt.timestamp);

  // Time to Correct Solution — first submit that came back without an error
  // AND whose status reflects a pass (the only run_history status a
  // reviewer should read as "correct" is 'pass'/'pass_with_warning').
  const firstPass = runHistory.find((h) => h.status === 'pass' || h.status === 'pass_with_warning');
  const timeToCorrect = firstPass ? msSince(firstPass.timestamp) : null;

  // SQL Diff Magnitude — most recent transition (last two attempts).
  let diffMagnitude = '—';
  let diffSub;
  if (runHistory.length >= 2) {
    const prev = runHistory[runHistory.length - 2];
    const last = runHistory[runHistory.length - 1];
    const { removed, added } = diffLines(prev.sql, last.sql);
    diffMagnitude = `+${added.length} / −${removed.length}`;
    diffSub = `lines, run ${runHistory.length - 1} → ${runHistory.length}`;
  }

  // Execution Success Rate — runs/submits that came back without an error.
  const successfulRuns = runHistory.filter((h) => !h.error).length;
  const successRate = runHistory.length > 0 ? successfulRuns / runHistory.length : null;

  // Error Recovery Time — average gap between an error attempt and the next
  // clean one after it (not necessarily the very next attempt).
  const recoveryDeltas = [];
  runHistory.forEach((h, i) => {
    if (!h.error) return;
    const errTime = new Date(h.timestamp).getTime();
    if (!Number.isFinite(errTime)) return;
    const next = runHistory.slice(i + 1).find((later) => !later.error);
    if (!next) return;
    const nextTime = new Date(next.timestamp).getTime();
    if (Number.isFinite(nextTime)) recoveryDeltas.push(nextTime - errTime);
  });
  const avgRecoveryMs =
    recoveryDeltas.length > 0
      ? recoveryDeltas.reduce((a, b) => a + b, 0) / recoveryDeltas.length
      : null;

  // Hint Dependency — count + highest tier reached.
  const highestTier = hints.reduce((max, h) => Math.max(max, typeof h.tier === 'number' ? h.tier : 0), 0);

  // Paste Ratio.
  const pastedChars = typeof paste.total_pasted_chars === 'number' ? paste.total_pasted_chars : 0;
  const typedChars = typeof paste.total_typed_chars === 'number' ? paste.total_typed_chars : 0;
  const pasteRatio = pastedChars + typedChars > 0 ? pastedChars / (pastedChars + typedChars) : 0;

  // Solution Evolution Pattern — formalizes the existing Bulk Pattern flag
  // using the most recent submission's growth ratio + run count.
  const latestSubmission = submissions.length > 0 ? submissions[submissions.length - 1] : null;
  let evolutionLabel = '—';
  let evolutionSub;
  if (latestSubmission) {
    evolutionLabel = latestSubmission.bulk_pattern ? 'Sudden complete answer' : 'Incremental';
    evolutionSub = `growth ratio ${fmt(latestSubmission.growth_ratio, 2)}, ${fmt(latestSubmission.num_runs)} runs`;
  }

  container.appendChild(
    createStatBlock('Time to First Meaningful SQL', timeToFirstSql !== null ? formatDuration(timeToFirstSql) : '—')
  );
  container.appendChild(
    createStatBlock('Time to Correct Solution', timeToCorrect !== null ? formatDuration(timeToCorrect) : '—')
  );
  container.appendChild(createStatBlock('SQL Diff Magnitude', diffMagnitude, diffSub));
  container.appendChild(
    createStatBlock(
      'Execution Success Rate',
      successRate !== null ? `${Math.round(successRate * 100)}%` : '—',
      successRate !== null ? `${successfulRuns} / ${runHistory.length} runs` : undefined
    )
  );
  container.appendChild(
    createStatBlock('Error Recovery Time', avgRecoveryMs !== null ? formatDuration(avgRecoveryMs) : '—')
  );
  container.appendChild(
    createStatBlock(
      'Hint Dependency',
      `${hints.length} hint${hints.length === 1 ? '' : 's'}`,
      highestTier > 0 ? `tier ${highestTier}` : undefined
    )
  );
  container.appendChild(createStatBlock('Paste Ratio', pasteRatio.toFixed(2)));
  container.appendChild(createStatBlock('Solution Evolution', evolutionLabel, evolutionSub));
}

// ---------------------------------------------------------------------------
// Behavioral totals (paste_summary + focus_summary).
// ---------------------------------------------------------------------------
function renderBehavioralTotals(pasteSummary, focusSummary, unfocusedEditSummary) {
  const container = $('behavioral-content');
  clearChildren(container);

  const paste = pasteSummary || {};
  const focus = focusSummary || {};
  const unfocused = unfocusedEditSummary || {};

  // Paste is now blocked before insertion (see src/main.js) — these counts
  // are blocked ATTEMPTS, not permitted pastes.
  container.appendChild(createStatBlock('Paste Attempts (Blocked)', fmt(paste.total_paste_events)));
  container.appendChild(createStatBlock('Pasted Chars (Blocked)', fmt(paste.total_pasted_chars)));
  container.appendChild(createStatBlock('Typed Chars', fmt(paste.total_typed_chars)));
  container.appendChild(createStatBlock('Blur Events', fmt(focus.total_blur_events)));
  container.appendChild(
    createStatBlock(
      'Blur Time',
      formatDuration(focus.total_blur_ms),
      typeof focus.total_blur_ms === 'number' ? `${focus.total_blur_ms.toLocaleString()} ms` : undefined
    )
  );
  container.appendChild(
    createStatBlock(
      'Unfocused Edits',
      fmt(unfocused.total_unfocused_edits),
      'best-effort — may include false positives'
    )
  );
}

// ---------------------------------------------------------------------------
// Screening pushback signals (screening_pushback_summary).
// ---------------------------------------------------------------------------
function renderPushbackSummary(summary) {
  const lineEl = $('pushback-summary-line');
  const detailContainer = $('pushback-detail-content');
  const rawContainer = $('pushback-raw-content');
  clearChildren(lineEl);
  clearChildren(detailContainer);
  if (rawContainer) {
    clearChildren(rawContainer);
    rawContainer.style.display = 'none';
  }

  // Milestone-track sessions never produce this signal at all (it's a
  // screening-only mechanism) — the server sends null for them. Show that
  // as "not applicable," not as a zeroed-out shape that reads identically
  // to "we checked and nothing fired."
  if (summary === null || summary === undefined) {
    lineEl.appendChild(document.createTextNode('Not applicable — this session is on the milestone track.'));
    detailContainer.appendChild(createEmptyState('Screening pushback signals only apply to screening-track sessions.'));
    return;
  }

  const s = summary;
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
  } else {
    const list = document.createElement('ul');
    list.className = 'detail-list';
    detail.forEach((entry) => {
      const li = document.createElement('li');
      li.className = 'detail-item';
      const parts = [`Trigger ${fmt(entry.trigger)}`, `verdict: ${fmt(entry.verdict)}`];
      // source distinguishes a model-emitted signal from the deterministic
      // typing-speed backstop (see detectTypingSpeedHeuristic in server.js) —
      // older entries predate this field and fall back to "model".
      parts.push(`source: ${fmt(entry.source || 'model')}`);
      if (entry.detail) {
        parts.push(fmt(entry.detail));
      }
      if (entry.timestamp !== undefined && entry.timestamp !== null) {
        parts.push(fmt(entry.timestamp));
      }
      li.textContent = parts.join(' — ');
      list.appendChild(li);
    });
    detailContainer.appendChild(list);
  }

  // Drill-down: every field the reviewer summary already fetched, rendered
  // raw — a reviewer distrusting the summarized line/list above can see
  // exactly what the server returned for this session, right down to the
  // timestamped events, instead of trusting the summary at face value.
  if (rawContainer) {
    const toggle = document.createElement('button');
    toggle.className = 'drill-link';
    toggle.type = 'button';
    toggle.textContent = 'View raw events →';
    toggle.addEventListener('click', () => {
      const showing = rawContainer.style.display !== 'none';
      if (showing) {
        rawContainer.style.display = 'none';
        toggle.textContent = 'View raw events →';
      } else {
        clearChildren(rawContainer);
        const pre = document.createElement('pre');
        pre.className = 'version-diff';
        pre.textContent = JSON.stringify(detail, null, 2);
        rawContainer.appendChild(pre);
        rawContainer.style.display = '';
        toggle.textContent = 'Hide raw events';
      }
    });
    detailContainer.appendChild(toggle);
  }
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
// Reviewer secret gate — mirrors admin.js's currentSecret()/adminFetch()
// pattern. The secret lives ONLY in this module-level variable, resent as the
// x-admin-secret header on the one fetch this page ever makes; never written
// to localStorage/sessionStorage. The integrity-summary endpoint used to have
// no auth at all, so this closes that gap using the same shared secret the
// admin roster page already relies on.
// ---------------------------------------------------------------------------
function currentSecret() {
  const el = $('review-secret-input');
  return (el && el.value) || '';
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
    res = await fetch(`/api/session/${encodeURIComponent(cid)}/integrity-summary`, {
      headers: { 'x-admin-secret': currentSecret() },
    });
  } catch (err) {
    showLoadMessage('Could not load integrity summary — please try again.', true);
    return;
  }

  if (res.status === 401) {
    showLoadMessage('Incorrect reviewer secret — check it and click Unlock again.', true);
    return;
  }

  if (res.status === 503) {
    showLoadMessage('Reviewer access is not configured on this server.', true);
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

  $('review-secret-row').style.display = 'none';
  renderHeader(cid, data);
  renderSubmissions(data.submissions);
  renderVersionHistory(data.run_history);
  renderChatTranscript(data.messages);
  renderBehavioralTotals(data.paste_summary, data.focus_summary, data.unfocused_edit_summary);
  renderHints(data.hints, data.run_history);
  renderSuccessMetrics(data);
  renderPushbackSummary(data.screening_pushback_summary);
  renderResetSummary(data.reset_summary);
  renderDeviceInfo(data.device_info);
  showContent();
}

const unlockBtn = $('review-unlock-btn');
const secretInput = $('review-secret-input');
if (unlockBtn && secretInput) {
  unlockBtn.addEventListener('click', main);
  secretInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      main();
    }
  });
  secretInput.focus();
} else {
  // Markup missing for some reason — fall back to the old unauthenticated
  // auto-load rather than leaving the page permanently blank.
  main();
}
