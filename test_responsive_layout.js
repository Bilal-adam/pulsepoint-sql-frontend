'use strict';

/**
 * Structural test for Section 7 item 1 (responsive layout) — confirms the
 * new @media (max-width: 768px) block in public/styles.css stacks the panes
 * and caps their heights, without touching the existing desktop rules.
 *
 * Same readFileSync-and-assert-on-raw-text approach as
 * test_schema_and_dialect.js / test_a11y_labels.js: no CSS parser, plain
 * string/regex checks against the file as shipped.
 *
 * Usage:  node test_responsive_layout.js
 */

const fs = require('fs');
const path = require('path');

const STYLES_PATH = path.join(__dirname, 'public', 'styles.css');

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

const css = fs.readFileSync(STYLES_PATH, 'utf8');

// Isolate the mobile media-query block so the rule-level checks below only
// look inside it, not at any same-named desktop rule elsewhere in the file.
const mediaMatch = css.match(/@media \(max-width: 768px\) \{([\s\S]*)\}\s*$/);
const mediaBlock = mediaMatch ? mediaMatch[1] : '';

function main() {
  console.log('\n=== Responsive layout test ===\n');

  console.log('Test 1: mobile media query exists');
  check('@media (max-width: 768px) block present', /@media \(max-width: 768px\)\s*\{/.test(css));
  check('media block is non-empty', mediaBlock.trim().length > 0);

  console.log('\nTest 2: .panes stacks to a column inside the media query');
  check('.panes has flex-direction: column', /\.panes\s*\{[^}]*flex-direction:\s*column/.test(mediaBlock));

  console.log('\nTest 3: .pane drops its flex sizing inside the media query');
  check('.pane has flex: none', /\.pane\s*\{[^}]*flex:\s*none/.test(mediaBlock));

  console.log('\nTest 4: stacked sections each have a capped height');
  check(
    '.editor has both min-height and max-height in the media query',
    /\.editor\s*\{[^}]*min-height:[^}]*\}/.test(mediaBlock) && /\.editor\s*\{[^}]*max-height:[^}]*\}/.test(mediaBlock)
  );
  check(
    '.output has both min-height and max-height in the media query',
    /\.output\s*\{[^}]*min-height:[^}]*\}/.test(mediaBlock) && /\.output\s*\{[^}]*max-height:[^}]*\}/.test(mediaBlock)
  );
  check(
    '.chat-history has both min-height and max-height in the media query',
    /\.chat-history\s*\{[^}]*min-height:[^}]*\}/.test(mediaBlock) &&
      /\.chat-history\s*\{[^}]*max-height:[^}]*\}/.test(mediaBlock)
  );

  console.log('\nTest 5: desktop .panes rule is untouched outside the media query');
  const desktopCss = css.slice(0, mediaMatch ? mediaMatch.index : css.length);
  check(
    'outer .panes { display: flex; ... } rule still present unchanged',
    /\.panes\s*\{\s*flex:\s*1;\s*display:\s*flex;\s*min-height:\s*0;\s*\}/.test(desktopCss)
  );

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
