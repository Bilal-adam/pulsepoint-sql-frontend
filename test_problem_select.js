'use strict';

/**
 * Unit tests for pickProblemLetter() — the fix for screening links always
 * defaulting to Problem A instead of randomizing. Pure-logic tests, no DOM/
 * server needed, since this function has zero window/document dependency.
 */

const assert = require('assert');
const { pickProblemLetter, PROBLEM_LETTERS } = require('./src/problemSelect.js');

let pass = 0;
let fail = 0;

function check(label, condition) {
  if (condition) {
    pass++;
  } else {
    fail++;
    console.error(`FAIL: ${label}`);
  }
}

// Valid params are honored as-is, case-insensitively.
check('valid uppercase A passes through', pickProblemLetter('A') === 'A');
check('valid uppercase D passes through', pickProblemLetter('D') === 'D');
check('valid lowercase b is uppercased', pickProblemLetter('b') === 'B');

// Missing/invalid params fall back to the random branch.
check('null param never crashes and returns a valid letter', PROBLEM_LETTERS.includes(pickProblemLetter(null)));
check('undefined param never crashes and returns a valid letter', PROBLEM_LETTERS.includes(pickProblemLetter(undefined)));
check('empty string returns a valid letter', PROBLEM_LETTERS.includes(pickProblemLetter('')));
check('invalid letter Z returns a valid letter (not "Z")', PROBLEM_LETTERS.includes(pickProblemLetter('Z')) && pickProblemLetter('Z') !== 'Z');

// Injected randomFn drives deterministic coverage of all 4 branches — this is
// the core regression check that the OLD hardcoded "always A" bug is gone.
check('randomFn returning 0 picks A', pickProblemLetter(null, () => 0) === 'A');
check('randomFn returning ~0.26 picks B', pickProblemLetter(null, () => 0.26) === 'B');
check('randomFn returning ~0.51 picks C', pickProblemLetter(null, () => 0.51) === 'C');
check('randomFn returning ~0.99 picks D', pickProblemLetter(null, () => 0.99) === 'D');

// Real Math.random distribution sanity check over many trials — not asserting
// exact uniformity (no invented thresholds), just that all 4 letters actually
// appear and nothing outside A-D ever does.
const seen = new Set();
for (let i = 0; i < 400; i++) {
  const letter = pickProblemLetter(null);
  seen.add(letter);
  check(`trial ${i}: result is a valid letter`, PROBLEM_LETTERS.includes(letter));
}
check('all 4 letters appeared across 400 real-random trials', seen.size === 4);

const { isInvalidProblemParam, isInvalidMilestoneParam } = require('./src/problemSelect.js');

// isInvalidProblemParam — Section 6 item 4
check('missing problem param is NOT invalid', isInvalidProblemParam(null) === false);
check('empty-string problem param is NOT invalid', isInvalidProblemParam('') === false);
check('undefined problem param is NOT invalid', isInvalidProblemParam(undefined) === false);
check('valid uppercase problem param is NOT invalid', isInvalidProblemParam('A') === false);
check('valid lowercase problem param is NOT invalid', isInvalidProblemParam('b') === false);
check('garbage letter problem param IS invalid', isInvalidProblemParam('Z') === true);
check('multi-char garbage problem param IS invalid', isInvalidProblemParam('XX') === true);

// isInvalidMilestoneParam — Section 6 item 4
check('missing milestone param is NOT invalid', isInvalidMilestoneParam(null) === false);
check('empty-string milestone param is NOT invalid', isInvalidMilestoneParam('') === false);
check('valid milestone param is NOT invalid', isInvalidMilestoneParam('basic') === false);
check('valid "advanced" milestone param is NOT invalid', isInvalidMilestoneParam('advanced') === false);
check('garbage milestone param IS invalid', isInvalidMilestoneParam('expert') === true);
check('wrong-case valid-looking milestone param IS invalid', isInvalidMilestoneParam('Basic') === true);

console.log(`\n${pass}/${fail} (pass/fail)`);
if (fail > 0) process.exit(1);
