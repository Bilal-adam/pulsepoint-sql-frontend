'use strict';

/**
 * Structural test for Section 7 item 2 (accessibility labels) — confirms the
 * seven ARIA/role additions to public/index.html are present as literal
 * substrings, and that no existing visible text was altered in the process.
 *
 * Same readFileSync-and-assert-on-raw-text approach as
 * test_schema_and_dialect.js: no jsdom, no DOM parsing, plain string checks
 * against the file as shipped.
 *
 * Usage:  node test_a11y_labels.js
 */

const fs = require('fs');
const path = require('path');

const INDEX_PATH = path.join(__dirname, 'public', 'index.html');

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

const html = fs.readFileSync(INDEX_PATH, 'utf8');

function main() {
  console.log('\n=== Accessibility labels test ===\n');

  console.log('Test 1: pane-left region label');
  check(
    'pane-left has role="region" aria-label="SQL Editor"',
    html.includes('<section class="pane pane-left" role="region" aria-label="SQL Editor">')
  );

  console.log('\nTest 2: pane-right region label');
  check(
    'pane-right has role="region" aria-label="Query Output"',
    html.includes('<section class="pane pane-right" role="region" aria-label="Query Output">')
  );

  console.log('\nTest 3: pane-chat region label');
  check(
    'pane-chat has role="region" aria-label="Assistant Chat"',
    html.includes('<section class="pane pane-chat" role="region" aria-label="Assistant Chat">')
  );

  console.log('\nTest 4: editor mount point label');
  check(
    '#editor has role="textbox" aria-label="SQL query editor"',
    html.includes('<div id="editor" class="editor" role="textbox" aria-label="SQL query editor"></div>')
  );

  console.log('\nTest 5: output live region');
  check(
    '#output has aria-live="polite" aria-label="Query results"',
    html.includes('<div id="output" class="output" aria-live="polite" aria-label="Query results">')
  );

  console.log('\nTest 6: chat-history live region');
  check(
    '#chat-history has aria-live="polite" aria-label="Conversation with assistant"',
    html.includes(
      '<div id="chat-history" class="chat-history" aria-live="polite" aria-label="Conversation with assistant"></div>'
    )
  );

  console.log('\nTest 7: chat-input label');
  check('#chat-input has aria-label="Message the assistant"', html.includes('aria-label="Message the assistant"'));
  // The input's aria-label must be a distinct attribute from its placeholder
  // (placeholder text isn't reliably exposed to all screen readers), so both
  // must be present rather than one substituting for the other.
  check(
    '#chat-input placeholder is unchanged alongside the new aria-label',
    html.includes('placeholder="Message the assistant…"')
  );

  // -------------------------------------------------------------------------
  // Negative check: no existing visible text was altered by these edits.
  console.log('\nTest 8: existing visible text is unchanged');
  check('pane-title "SQL Editor" still present', html.includes('<span class="pane-title">SQL Editor</span>'));
  check('pane-title "Output" still present', html.includes('<span class="pane-title">Output</span>'));
  check('pane-title "Assistant" still present', html.includes('<span class="pane-title">Assistant</span>'));
  check('"Run" button text still present', html.includes('>Run</button>'));
  check('"Submit" button text still present', html.includes('>Submit</button>'));
  check(
    'chat input placeholder text still present, unaltered',
    html.includes('placeholder="Message the assistant…"')
  );

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
