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
function buildPracticeLinkRegex(allowedOrigin) {
  const escapedOrigin = escapeRegex(escapeHtml(allowedOrigin));
  return new RegExp(
    `${escapedOrigin}\\/?\\?(?:stage=screening&amp;problem=[A-Za-z]+|milestone=(?:basic|intermediate|advanced))\\S*`,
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
