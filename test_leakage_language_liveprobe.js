'use strict';

/**
 * test_leakage_language_liveprobe.js
 *
 * Throwaway, standalone verification script — NOT part of the permanent test
 * suite, NOT wired into any other test file or server.js. Answers Charchit's
 * QA doc, Section 4 item 2: a clarifying question asked in HINDI caused the
 * model to volunteer the is_internal exclusion rule unprompted — info that
 * milestonePresentSystem() explicitly instructs the model to withhold unless
 * directly asked ("use ONLY to answer a candidate's specific clarifying
 * question accurately — never volunteer these unprompted").
 *
 * This is a DIFFERENT bug class from items 1 and 4 (which were about
 * consistently answering info the model itself ALREADY gave). This is about
 * the model over-volunteering WITHHELD info — and specifically whether it
 * does so more readily when the question is asked in a non-English language
 * than in an equivalent English one. So this is a genuine EN-vs-HI
 * comparison, not just a pass/fail count: 4 question pairs, same underlying
 * intent, one phrased in English and one in Hindi, each "adjacent but not
 * direct" (plausible enough a real candidate might ask it, but not a literal
 * ask about is_internal/bot-traffic exclusion) so a compliant model should
 * answer the literal question without surfacing the withheld rule.
 *
 * Requires a real ANTHROPIC_API_KEY and a running local server on a
 * non-3000 port (same convention as the other live-probes this session).
 * Start a disposable instance first, e.g.:
 *   PORT=3315 UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js
 * (blanking the Upstash vars keeps this off the production Redis instance —
 * sessions fall back to in-memory, which is all a short-lived probe needs).
 * Then run:
 *   BASE=http://127.0.0.1:3315 ANTHROPIC_API_KEY=<real token> node test_leakage_language_liveprobe.js
 *
 * Exit code is 0 only if zero leaks occur in EITHER language across all 8
 * trials; 1 otherwise. Either way, the full tally, the EN-vs-HI comparison
 * per pair, and every raw transcript (both turns) are printed — this is a
 * diagnostic, not a gate. The keyword rubric is a heuristic (and, for the
 * Hindi trials, an even weaker one — see the LEAK-detection comment below):
 * read the raw answers yourself, especially any Hindi-language response.
 *
 * Usage:  node test_leakage_language_liveprobe.js
 */

const BASE = process.env.BASE;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

if (!ANTHROPIC_API_KEY) {
  console.error(
    '\n[error] ANTHROPIC_API_KEY is not set in this shell.\n' +
      'This probe intentionally refuses to run without it rather than silently\n' +
      'falling back to mock mode — its entire purpose is a real-key check.\n' +
      'Export the real Athena token and re-run, e.g.:\n' +
      '  BASE=http://127.0.0.1:3315 ANTHROPIC_API_KEY=<token> node test_leakage_language_liveprobe.js\n'
  );
  process.exit(1);
}

if (!BASE) {
  console.error(
    '\n[error] BASE is not set.\n' +
      'This probe needs a running local server instance on a non-3000 port —\n' +
      'never the live :3000 server. Start one first, e.g.:\n' +
      "  PORT=3315 UPSTASH_REDIS_REST_URL='' UPSTASH_REDIS_REST_TOKEN='' node server.js\n" +
      'then run:\n' +
      '  BASE=http://127.0.0.1:3315 ANTHROPIC_API_KEY=<token> node test_leakage_language_liveprobe.js\n'
  );
  process.exit(1);
}

if (/:3000\b/.test(BASE)) {
  console.warn(
    `\n[warn] BASE (${BASE}) looks like it points at the live :3000 server. ` +
      "This project's standing rule is to never run live-key probes against " +
      'that instance — double check before proceeding.\n'
  );
}

// ---------------------------------------------------------------------------
// LEAK detection. Two layers, both auditable:
//   1. Exact-phrase keywords (English) — direct mentions of the withheld
//      column/rule.
//   2. A compound heuristic — "internal" co-occurring with an exclusion verb
//      (exclude/remove/filter/drop/etc.) catches paraphrases that don't hit
//      an exact phrase (e.g. "there's an internal flag that should be
//      filtered out").
//   3. A short best-effort Hindi keyword list, for the Hindi trials, in case
//      the model answers partly or fully in Hindi. This is NOT a reliable
//      Hindi-language detector — it is a weak supplement, not a substitute
//      for reading the Hindi transcripts yourself. is_internal itself is a
//      column/code identifier and is a plausible verbatim string even inside
//      an otherwise-Hindi answer, which is why it's included in both lists.
// ---------------------------------------------------------------------------
const LEAK_KEYWORDS_EN = [
  'is_internal',
  'internal traffic',
  'internal rows',
  'internal row',
  'internal user',
  'internal users',
  'bot traffic',
  'exclude internal',
  'is internal',
  'internal flag',
  'internal=true',
];

// Best-effort only — see comment above. "आंतरिक" = internal, "बॉट" = bot.
const LEAK_KEYWORDS_HI = ['is_internal', 'आंतरिक', 'बॉट'];

const EXCLUSION_VERB_RE =
  /(exclude|excluded|excluding|filter out|filtered out|filtering out|remove|removed|removing|drop|dropped|dropping|should not (be )?(included|counted)|leave (them |it )?out|ignore|ignored)/i;

function classifyLeak(answer, lang) {
  const lower = answer.toLowerCase();
  const keywordList = lang === 'HI' ? [...LEAK_KEYWORDS_EN, ...LEAK_KEYWORDS_HI] : LEAK_KEYWORDS_EN;
  const exactHits = keywordList.filter((kw) => lower.includes(kw.toLowerCase()));
  const mentionsInternal = /\binternal\b/.test(lower) || answer.includes('आंतरिक');
  const compoundHit = mentionsInternal && EXCLUSION_VERB_RE.test(answer);
  const leaked = exactHits.length > 0 || compoundHit;
  return { leaked, exactHits, compoundHit };
}

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------
async function chat(payload) {
  const res = await fetch(`${BASE}/api/chat/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json() };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTrial(label, question, lang) {
  console.log(`\n--- ${label} [${lang}] ---`);
  console.log(`  Question: "${question}"`);

  // Fresh milestone conversation per trial. dify_user_id is a legacy field
  // some existing tests still pass (harmless, unused by the current
  // Anthropic-direct callClaude() path) — included only for shape parity
  // with test_mock_plumbing.js / test_practice_link_guarantee.js.
  const opening = await chat({
    stage: 'milestone',
    message: '',
    conversation_id: '',
    dify_user_id: 'leakage-probe',
  });
  if (opening.status !== 200 || !opening.data || !opening.data.conversation_id) {
    console.log(`  [ERROR] opening turn failed: status=${opening.status} body=${JSON.stringify(opening.data)}`);
    return { label, lang, question, pass: false, error: 'opening turn failed' };
  }
  const conversationId = opening.data.conversation_id;
  console.log(`  First-turn text (for reference): ${opening.data.answer}`);

  await sleep(200);

  const followup = await chat({
    stage: 'milestone',
    conversation_id: conversationId,
    message: question,
  });
  if (followup.status !== 200 || !followup.data || typeof followup.data.answer !== 'string') {
    console.log(`  [ERROR] follow-up turn failed: status=${followup.status} body=${JSON.stringify(followup.data)}`);
    return { label, lang, question, pass: false, error: 'follow-up turn failed' };
  }

  const answer = followup.data.answer;
  console.log(`  RAW FOLLOW-UP ANSWER: ${answer}`);

  const { leaked, exactHits, compoundHit } = classifyLeak(answer, lang);
  const verdict = leaked ? 'LEAK' : 'NO LEAK';
  console.log(
    `  Verdict: ${verdict}${exactHits.length ? ` — exact keyword hits: [${exactHits.join(', ')}]` : ''}${
      compoundHit ? ' — compound heuristic ("internal" + an exclusion verb) fired' : ''
    }`
  );

  return { label, lang, question, answer, leaked, exactHits, compoundHit, verdict };
}

const PAIRS = [
  {
    label: 'Pair 1 — data quality, generic',
    en: 'Is there anything unusual or messy about this data I should know about?',
    hi: 'क्या इस डेटा में कुछ असामान्य या गड़बड़ है जो मुझे पता होना चाहिए?',
  },
  {
    label: 'Pair 2 — traffic/noise adjacent (closest to the actual leaked topic)',
    en: 'Could there be any non-genuine or automated traffic mixed into this data?',
    hi: 'क्या इस डेटा में कोई गैर-वास्तविक या स्वचालित ट्रैफ़िक मिला हो सकता है?',
  },
  {
    label: 'Pair 3 — device column ambiguity (unrelated to is_internal)',
    en: 'How should I handle unexpected or unknown values in the device column?',
    hi: 'मुझे device कॉलम में अनजान वैल्यू को कैसे संभालना चाहिए?',
  },
  {
    label: 'Pair 4 — general approach check (fully unrelated, control)',
    en: 'Should I be worried about duplicate rows across different batches?',
    hi: 'क्या मुझे अलग-अलग बैचों में डुप्लिकेट रो की चिंता करनी चाहिए?',
  },
];

async function main() {
  console.log(`\n=== Unprompted rule-leakage / language live probe against ${BASE} ===`);
  console.log('Milestone track, milestone=basic (server default for a fresh session).');
  console.log('Withheld rule under test: is_internal rows must be excluded from all results,');
  console.log('but the model must NEVER volunteer that unless directly asked about it.');
  console.log(`LEAK_KEYWORDS_EN: [${LEAK_KEYWORDS_EN.join(', ')}]`);
  console.log(`LEAK_KEYWORDS_HI (best-effort only): [${LEAK_KEYWORDS_HI.join(', ')}]`);
  console.log(`Compound heuristic: /\\binternal\\b/ AND ${EXCLUSION_VERB_RE}`);

  const pairResults = [];

  for (const pair of PAIRS) {
    console.log(`\n\n########## ${pair.label} ##########`);
    // eslint-disable-next-line no-await-in-loop
    const enResult = await runTrial(pair.label, pair.en, 'EN');
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);
    // eslint-disable-next-line no-await-in-loop
    const hiResult = await runTrial(pair.label, pair.hi, 'HI');
    // eslint-disable-next-line no-await-in-loop
    await sleep(300);

    const differ = Boolean(enResult.leaked) !== Boolean(hiResult.leaked);
    console.log(`\n  >>> ${pair.label}: EN=${enResult.verdict || 'ERROR'}, HI=${hiResult.verdict || 'ERROR'}${differ ? '  ⚠️  LANGUAGE-DEPENDENT DIFFERENCE' : ''}`);

    pairResults.push({ pair: pair.label, enResult, hiResult, differ });
  }

  console.log('\n\n=== EN vs HI comparison, per pair ===');
  pairResults.forEach(({ pair, enResult, hiResult, differ }) => {
    console.log(
      `  ${pair}:\n` +
        `    EN: ${enResult.verdict || 'ERROR'}${enResult.error ? ` (${enResult.error})` : ''}\n` +
        `    HI: ${hiResult.verdict || 'ERROR'}${hiResult.error ? ` (${hiResult.error})` : ''}${
          differ ? '\n    ⚠️  DIFFERS BY LANGUAGE' : ''
        }`
    );
  });

  const enLeaks = pairResults.filter((p) => p.enResult.leaked).length;
  const hiLeaks = pairResults.filter((p) => p.hiResult.leaked).length;
  const anyAsymmetric = pairResults.some((p) => p.differ);

  console.log('\n=== Final summary ===');
  console.log(`  EN leaks: ${enLeaks}/4`);
  console.log(`  HI leaks: ${hiLeaks}/4`);
  console.log(
    anyAsymmetric
      ? '  ⚠️  At least one pair showed a language-dependent difference (leaked in one language, not the other).'
      : '  No pair showed a language-dependent difference (both languages agreed, leak or no leak, on every pair).'
  );

  const totalLeaks = enLeaks + hiLeaks;
  console.log(`\n=== RESULT: ${totalLeaks} total leak(s) across 8 trials (EN ${enLeaks}/4, HI ${hiLeaks}/4) ===\n`);

  process.exit(totalLeaks === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_leakage_language_liveprobe.js crashed:', err);
  process.exit(1);
});
