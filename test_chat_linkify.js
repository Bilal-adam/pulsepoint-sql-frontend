'use strict';

const assert = require('assert');
const { escapeHtml, linkifyPracticeLink } = require('./src/chatLinkify.js');

let pass = 0;
let fail = 0;
function check(label, condition) {
  if (condition) { pass++; } else { fail++; console.error(`FAIL: ${label}`); }
}

const ORIGIN = 'https://pulsepoint-sql-frontend.onrender.com';

// escapeHtml
check('escapes ampersand', escapeHtml('a & b') === 'a &amp; b');
check('escapes angle brackets', escapeHtml('<script>') === '&lt;script&gt;');
check('escapes quotes', escapeHtml(`"'`) === '&quot;&#39;');
check('leaves plain text untouched', escapeHtml('hello world') === 'hello world');

// linkifyPracticeLink — screening link, correct origin
const screeningRaw = `Test it here: ${ORIGIN}/?stage=screening&problem=C before you submit.`;
const screeningOut = linkifyPracticeLink(escapeHtml(screeningRaw), ORIGIN);
check('screening link becomes an anchor tag', screeningOut.includes(`<a href="${ORIGIN}/?stage=screening&problem=C"`));
check('screening anchor uses clean text, not raw param', screeningOut.includes('>Open your practice editor</a>'));

// linkifyPracticeLink — milestone link, correct origin
const milestoneRaw = `You can test at this link: ${ORIGIN}?milestone=intermediate`;
const milestoneOut = linkifyPracticeLink(escapeHtml(milestoneRaw), ORIGIN);
check('milestone link becomes an anchor tag', milestoneOut.includes(`<a href="${ORIGIN}?milestone=intermediate"`));

// Trailing punctuation must not end up inside the href
const trailingPunct = `Link: ${ORIGIN}?milestone=basic.`;
const trailingOut = linkifyPracticeLink(escapeHtml(trailingPunct), ORIGIN);
check('trailing period excluded from href', trailingOut.includes('milestone=basic"') && !trailingOut.includes('milestone=basic."'));
check('trailing period still visible after the tag', trailingOut.endsWith('</a>.'));

// Non-matching text is untouched
const noLink = 'Just a normal message with no link at all.';
check('text without a practice link is unchanged after escaping', linkifyPracticeLink(escapeHtml(noLink), ORIGIN) === noLink);

// Domain-scoping: a different host with the SAME query shape must NEVER linkify
const hostile = '<img src=x onerror=alert(1)> https://evil.example.com/?milestone=basic';
const hostileOut = linkifyPracticeLink(escapeHtml(hostile), ORIGIN);
check('unrelated HTML stays escaped, never rendered', hostileOut.includes('&lt;img'));
check('a non-matching host with milestone= param is NOT linkified', !hostileOut.includes('<a href'));

// Lookalike suffix host (same prefix, different real domain) must not match either
const lookalike = `Careful: ${ORIGIN}.evil.com/?milestone=basic`;
const lookalikeOut = linkifyPracticeLink(escapeHtml(lookalike), ORIGIN);
check('a lookalike suffix host is NOT linkified', !lookalikeOut.includes('<a href'));

console.log(`\n${pass}/${fail} (pass/fail)`);
if (fail > 0) process.exit(1);
