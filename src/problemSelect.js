'use strict';

// Pure, DOM-free problem-letter selection logic — kept in its own module so
// it's unit-testable in plain Node without stubbing window/document.
const PROBLEM_LETTERS = ['A', 'B', 'C', 'D'];

// paramValue: the raw ?problem= query value (string or null/undefined).
// randomFn: injectable for deterministic tests; defaults to Math.random.
function pickProblemLetter(paramValue, randomFn = Math.random) {
  const p = (typeof paramValue === 'string' ? paramValue : '').toUpperCase();
  if (PROBLEM_LETTERS.includes(p)) return p;
  return PROBLEM_LETTERS[Math.floor(randomFn() * PROBLEM_LETTERS.length)];
}

module.exports = { pickProblemLetter, PROBLEM_LETTERS };
