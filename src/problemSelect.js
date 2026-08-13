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

// True only when paramValue was actually supplied but did not match any
// known problem letter (case-insensitive) — a real typo/bad link. False for
// a missing/empty param, since that's normal (gets randomly assigned, no
// candidate-facing message needed) rather than a mistake.
function isInvalidProblemParam(paramValue) {
  if (typeof paramValue !== 'string' || paramValue === '') return false;
  return !PROBLEM_LETTERS.includes(paramValue.toUpperCase());
}

const MILESTONE_LEVELS = ['basic', 'intermediate', 'advanced'];

// Same idea as isInvalidProblemParam, for the milestone param. Case-sensitive
// on purpose — milestone values are lowercase enum strings, never typed by
// hand the way a problem letter might be.
function isInvalidMilestoneParam(paramValue) {
  if (typeof paramValue !== 'string' || paramValue === '') return false;
  return !MILESTONE_LEVELS.includes(paramValue);
}

module.exports = {
  pickProblemLetter,
  PROBLEM_LETTERS,
  isInvalidProblemParam,
  isInvalidMilestoneParam,
  MILESTONE_LEVELS,
};
