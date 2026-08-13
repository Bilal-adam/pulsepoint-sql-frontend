'use strict';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Builds a regex that matches ONLY a practice-editor link on the exact
// allowedOrigin passed in — never any other host, even one that happens to
// carry the same query-string shape. allowedOrigin is expected to be the
// page's own origin (e.g. window.location.origin), so this stays correct
// automatically across hosts (Render today, Plume or anywhere else later)
// with zero hardcoding.
//
// Three link shapes are recognized:
//   - new screening shape: ${origin}/screening?problem=X (what
//     ensurePracticeLink() and the system prompt emit now that screening has
//     its own real path)
//   - old screening shape: ${origin}/?stage=screening&problem=X (still valid
//     for any already-in-flight sessions started before that change; the
//     server still 302-redirects these to the new path, but a session's
//     already-sent chat history keeps the old string verbatim)
//   - milestone shape: ${origin}?milestone=basic|intermediate|advanced
function buildPracticeLinkRegex(allowedOrigin) {
  const escapedOrigin = escapeRegex(escapeHtml(allowedOrigin));
  return new RegExp(
    `${escapedOrigin}(?:` +
      `\\/screening\\?problem=[A-Za-z]+` +
      `|\\/?\\?stage=screening&amp;problem=[A-Za-z]+` +
      `|\\/?\\?milestone=(?:basic|intermediate|advanced)` +
      `)\\S*`,
    'g'
  );
}

function linkifyPracticeLink(escapedText, allowedOrigin) {
  const re = buildPracticeLinkRegex(allowedOrigin);
  return escapedText.replace(re, (match) => {
    const trailingMatch = match.match(/[.,!?)]+$/);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const core = trailing ? match.slice(0, -trailing.length) : match;
    const href = core.replace(/&amp;/g, '&');
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">Open your practice editor</a>${trailing}`;
  });
}

module.exports = { escapeHtml, linkifyPracticeLink, buildPracticeLinkRegex };
