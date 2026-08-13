'use strict';

/**
 * Full-flow test for OTP single-use links + the admin roster (Section 5a +
 * 5b combined — generating a link IS the roster entry).
 *
 * Spawns two disposable server.js instances of its own (ports 3327 and
 * 3328), MOCK_CLAUDE=true, with Redis intentionally UNCONFIGURED for these
 * processes specifically: NODE_ENV=production is set so server.js's own
 * `process.loadEnvFile('.env')` at startup is skipped entirely (guarding
 * against the real local .env's Redis credentials leaking in regardless of
 * dotenv override semantics), and UPSTASH_REDIS_REST_URL/TOKEN are deleted
 * from the spawned env as defense in depth. The real .env on disk is never
 * read or modified by this test.
 *
 * Run:  node test_otp_flow.js
 */

const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.OTPFLOW_PORT || 3327);
const NO_ADMIN_PORT = Number(process.env.OTPFLOW_NOADMIN_PORT || 3328);
const BASE = `http://127.0.0.1:${PORT}`;
const NO_ADMIN_BASE = `http://127.0.0.1:${NO_ADMIN_PORT}`;

const TEST_ADMIN_SECRET = 'test-admin-secret-otp-flow-throwaway';
const WRONG_SECRET = 'not-the-right-secret';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  return cond;
}

// Base env for every spawned instance: MOCK_CLAUDE on, and Redis genuinely
// unconfigured for this process — NODE_ENV=production skips server.js's own
// .env auto-load (the only thing NODE_ENV gates in server.js), and the two
// Upstash vars are deleted outright as defense in depth.
function baseEnv(extra) {
  const env = { ...process.env, ...extra, MOCK_CLAUDE: 'true', NODE_ENV: 'production' };
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;
  return env;
}

function spawnServer(port, extraEnv) {
  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: baseEnv({ PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  server.stdout.on('data', (d) => log.push(d.toString()));
  server.stderr.on('data', (d) => log.push(d.toString()));
  return { server, log };
}

function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function poll() {
      fetch(url)
        .then(() => resolve())
        .catch(() => {
          if (Date.now() > deadline) reject(new Error(`server never came up: ${url}`));
          else setTimeout(poll, 200);
        });
    })();
  });
}

async function postJson(base, path, body, headers) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body || {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_e) {
    // no JSON body
  }
  return { status: res.status, data };
}

async function getJson(base, path, headers) {
  const res = await fetch(`${base}${path}`, { headers: headers || {} });
  let data = null;
  try {
    data = await res.json();
  } catch (_e) {
    // no JSON body
  }
  return { status: res.status, data };
}

async function main() {
  console.log('\n=== OTP flow test ===');
  console.log(`    server :${PORT} (ADMIN_SECRET set), server :${NO_ADMIN_PORT} (ADMIN_SECRET unset)`);

  const main1 = spawnServer(PORT, { ADMIN_SECRET: TEST_ADMIN_SECRET });
  const main2 = spawnServer(NO_ADMIN_PORT, { ADMIN_SECRET: '' });

  try {
    await waitForServer(`${BASE}/`);
    await waitForServer(`${NO_ADMIN_BASE}/`);

    // -----------------------------------------------------------------------
    console.log('\nTest 1: generate with no x-admin-secret header -> 401');
    const t1 = await postJson(BASE, '/api/admin/otp/generate', { stage: 'screening', problem: 'B' });
    check('status is 401', t1.status === 401, `status=${t1.status}`);
    check('body has error', Boolean(t1.data && t1.data.error), JSON.stringify(t1.data));

    // -----------------------------------------------------------------------
    console.log('\nTest 2: generate with wrong x-admin-secret -> 401');
    const t2 = await postJson(
      BASE,
      '/api/admin/otp/generate',
      { stage: 'screening', problem: 'B' },
      { 'x-admin-secret': WRONG_SECRET }
    );
    check('status is 401', t2.status === 401, `status=${t2.status}`);

    // -----------------------------------------------------------------------
    console.log('\nTest 3: generate with correct secret -> 200, code + link shape');
    const t3 = await postJson(
      BASE,
      '/api/admin/otp/generate',
      { stage: 'screening', problem: 'B', candidateName: 'Test Candidate' },
      { 'x-admin-secret': TEST_ADMIN_SECRET }
    );
    check('status is 200', t3.status === 200, `status=${t3.status}`);
    const code = t3.data && t3.data.code;
    const link = t3.data && t3.data.link;
    check('response has a code', typeof code === 'string' && code.length > 0, code);
    check('response has a link', typeof link === 'string' && link.length > 0, link);
    check(
      'link contains /screening?otp=<code>&problem=B',
      typeof link === 'string' && link.includes(`/screening?otp=${code}&problem=B`),
      link
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 4: list roster -> entry present, used:false, cid:null');
    const t4 = await getJson(BASE, '/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    check('status is 200', t4.status === 200, `status=${t4.status}`);
    const roster4 = (t4.data && t4.data.roster) || [];
    const entry4 = roster4.find((r) => r.code === code);
    check('roster contains the generated entry', Boolean(entry4), JSON.stringify(entry4));
    check('entry.used is false', entry4 && entry4.used === false);
    check('entry.cid is null', entry4 && entry4.cid === null);

    // -----------------------------------------------------------------------
    console.log('\nTest 5: consume the code via /api/session/new -> 200, conversation_id');
    const t5 = await postJson(BASE, '/api/session/new', { stage: 'screening', otp: code });
    check('status is 200', t5.status === 200, `status=${t5.status}`);
    const cid5 = t5.data && t5.data.conversation_id;
    check('response has a conversation_id', typeof cid5 === 'string' && cid5.length > 0, cid5);

    // -----------------------------------------------------------------------
    console.log('\nTest 6: list roster again -> used:true, usedAt set, cid matches, reviewUrl matches');
    const t6 = await getJson(BASE, '/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const roster6 = (t6.data && t6.data.roster) || [];
    const entry6 = roster6.find((r) => r.code === code);
    check('roster still contains the entry', Boolean(entry6), JSON.stringify(entry6));
    check('entry.used is true', entry6 && entry6.used === true);
    check('entry.usedAt is set', entry6 && Boolean(entry6.usedAt), entry6 && entry6.usedAt);
    check('entry.cid equals the conversation_id from step 5', entry6 && entry6.cid === cid5, `${entry6 && entry6.cid} vs ${cid5}`);
    check(
      'entry.reviewUrl equals /review.html?cid=<cid>',
      entry6 && entry6.reviewUrl === `/review.html?cid=${encodeURIComponent(cid5)}`,
      entry6 && entry6.reviewUrl
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 7: reuse the SAME code -> 410 otp_used');
    const t7 = await postJson(BASE, '/api/session/new', { stage: 'screening', otp: code });
    check('status is 410', t7.status === 410, `status=${t7.status}`);
    check('error is otp_used', t7.data && t7.data.error === 'otp_used', JSON.stringify(t7.data));

    // -----------------------------------------------------------------------
    console.log('\nTest 8: made-up nonexistent code -> 410 otp_invalid');
    const t8 = await postJson(BASE, '/api/session/new', { stage: 'screening', otp: 'totally-made-up-code-xyz' });
    check('status is 410', t8.status === 410, `status=${t8.status}`);
    check('error is otp_invalid', t8.data && t8.data.error === 'otp_invalid', JSON.stringify(t8.data));

    // -----------------------------------------------------------------------
    console.log('\nTest 9: wrong-stage rejection (milestone code used for screening) -> 410 otp_invalid');
    const genMilestone = await postJson(
      BASE,
      '/api/admin/otp/generate',
      { stage: 'milestone', candidateName: 'Milestone Candidate' },
      { 'x-admin-secret': TEST_ADMIN_SECRET }
    );
    check('milestone code generated (200)', genMilestone.status === 200, `status=${genMilestone.status}`);
    const milestoneCode = genMilestone.data && genMilestone.data.code;
    const t9 = await postJson(BASE, '/api/session/new', { stage: 'screening', otp: milestoneCode });
    check('status is 410', t9.status === 410, `status=${t9.status}`);
    check(
      'error is otp_invalid (does not leak that the code exists for a different stage)',
      t9.data && t9.data.error === 'otp_invalid',
      JSON.stringify(t9.data)
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 10: regression — no otp field at all -> 200, unchanged shape');
    const t10 = await postJson(BASE, '/api/session/new', { stage: 'milestone' });
    check('status is 200', t10.status === 200, `status=${t10.status}`);
    check(
      'response shape is exactly { conversation_id, stage }',
      t10.data && JSON.stringify(Object.keys(t10.data).sort()) === JSON.stringify(['conversation_id', 'stage']),
      t10.data && JSON.stringify(Object.keys(t10.data).sort())
    );
    check('stage is milestone', t10.data && t10.data.stage === 'milestone');
    check(
      'conversation_id present and non-empty',
      t10.data && typeof t10.data.conversation_id === 'string' && t10.data.conversation_id.length > 0
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 11: ADMIN_SECRET unset entirely -> 503 admin_not_configured');
    const t11 = await postJson(
      NO_ADMIN_BASE,
      '/api/admin/otp/generate',
      { stage: 'screening', problem: 'A' },
      { 'x-admin-secret': TEST_ADMIN_SECRET }
    );
    check('status is 503', t11.status === 503, `status=${t11.status}`);
    check('error is admin_not_configured', t11.data && t11.data.error === 'admin_not_configured', JSON.stringify(t11.data));
  } finally {
    main1.server.kill();
    main2.server.kill();
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
