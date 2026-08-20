'use strict';

/**
 * Full-flow test for IP/device tracking + duplicate-attempt flagging
 * (Section 5c), layered on top of the OTP single-use link feature.
 *
 * Same conventions as test_otp_flow.js: spawns its own disposable server.js
 * instance (port 3332), MOCK_CLAUDE=true, Redis intentionally UNCONFIGURED
 * for this process (NODE_ENV=production skips server.js's own
 * .env auto-load; the two Upstash vars are also deleted from the spawned
 * env as defense in depth). The real .env is never read or modified here.
 *
 * Distinct client IPs are simulated via an X-Forwarded-For header on each
 * request — server.js's `app.set('trust proxy', 1)` trusts exactly one hop,
 * so req.ip reflects whatever this test puts in that header, the same way
 * it reflects Render's real X-Forwarded-For in production.
 *
 * Run:  node test_ip_device_tracking.js
 */

const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.IPTRACK_PORT || 3332);
const BASE = `http://127.0.0.1:${PORT}`;
const TEST_ADMIN_SECRET = 'test-admin-secret-ip-tracking-throwaway';
const TEST_USER_AGENT = 'ip-device-tracking-test-agent/1.0';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  return cond;
}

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

async function postJson(path, body, headers) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'user-agent': TEST_USER_AGENT, ...(headers || {}) },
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

async function getJson(path, headers) {
  const res = await fetch(`${BASE}${path}`, { headers: headers || {} });
  let data = null;
  try {
    data = await res.json();
  } catch (_e) {
    // no JSON body
  }
  return { status: res.status, data };
}

// Simulates a distinct client IP the same way Render's own proxy does —
// via X-Forwarded-For, trusted for exactly one hop by app.set('trust proxy', 1).
function fromIp(ip) {
  return { 'x-forwarded-for': ip };
}

async function generateOtp(stage, extra) {
  return postJson(
    '/api/admin/otp/generate',
    { stage, ...extra },
    { 'x-admin-secret': TEST_ADMIN_SECRET }
  );
}

async function main() {
  console.log('\n=== IP/device tracking test ===');
  console.log(`    server :${PORT}`);

  const { server } = spawnServer(PORT, { ADMIN_SECRET: TEST_ADMIN_SECRET });

  try {
    await waitForServer(`${BASE}/`);

    // -----------------------------------------------------------------------
    console.log('\nTest 1: no-otp session gets deviceInfo populated');
    const s1 = await postJson('/api/session/new', { stage: 'milestone' }, fromIp('10.0.0.1'));
    check('status is 200', s1.status === 200, `status=${s1.status}`);
    const cid1 = s1.data && s1.data.conversation_id;
    check('conversation_id present', typeof cid1 === 'string' && cid1.length > 0, cid1);

    const sess1 = await getJson(`/api/session/${encodeURIComponent(cid1)}`);
    check('session exists', sess1.data && sess1.data.exists === true, JSON.stringify(sess1.data));

    const summary1 = await getJson(`/api/session/${encodeURIComponent(cid1)}/integrity-summary`, {
      'x-admin-secret': TEST_ADMIN_SECRET,
    });
    check('integrity-summary status 200', summary1.status === 200, `status=${summary1.status}`);
    const di1 = summary1.data && summary1.data.device_info;
    check('device_info present', Boolean(di1), JSON.stringify(di1));
    check('device_info.ip is non-null', di1 && di1.ip === '10.0.0.1', di1 && di1.ip);
    check('device_info.userAgent is non-null', di1 && di1.userAgent === TEST_USER_AGENT, di1 && di1.userAgent);

    // -----------------------------------------------------------------------
    console.log('\nTest 2: OTP flow — roster shows consumingIp/consumingUserAgent');
    const gen2 = await generateOtp('screening', { problem: 'A', candidateName: 'Solo Candidate' });
    check('otp generated (200)', gen2.status === 200, `status=${gen2.status}`);
    const code2 = gen2.data && gen2.data.code;

    const cons2 = await postJson('/api/session/new', { stage: 'screening', otp: code2 }, fromIp('10.0.0.2'));
    check('consume status 200', cons2.status === 200, `status=${cons2.status}`);
    const cid2 = cons2.data && cons2.data.conversation_id;

    const list2 = await getJson('/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const entry2 = (list2.data.roster || []).find((r) => r.code === code2);
    check('roster entry found', Boolean(entry2), JSON.stringify(entry2));
    check('consumingIp is non-null', entry2 && entry2.consumingIp === '10.0.0.2', entry2 && entry2.consumingIp);
    check(
      'consumingUserAgent is non-null',
      entry2 && entry2.consumingUserAgent === TEST_USER_AGENT,
      entry2 && entry2.consumingUserAgent
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 3: integrity-summary for the OTP-created session matches captured device_info');
    const summary2 = await getJson(`/api/session/${encodeURIComponent(cid2)}/integrity-summary`, {
      'x-admin-secret': TEST_ADMIN_SECRET,
    });
    const di2 = summary2.data && summary2.data.device_info;
    check('device_info.ip matches consumingIp', di2 && di2.ip === entry2.consumingIp, `${di2 && di2.ip} vs ${entry2 && entry2.consumingIp}`);
    check(
      'device_info.userAgent matches consumingUserAgent',
      di2 && di2.userAgent === entry2.consumingUserAgent,
      `${di2 && di2.userAgent} vs ${entry2 && entry2.consumingUserAgent}`
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 4: duplicate detection — same IP, different names -> flagged both ways');
    const genA = await generateOtp('screening', { problem: 'B', candidateName: 'IP Test A' });
    const genB = await generateOtp('screening', { problem: 'C', candidateName: 'IP Test B' });
    const codeA = genA.data.code;
    const codeB = genB.data.code;

    await postJson('/api/session/new', { stage: 'screening', otp: codeA }, fromIp('203.0.113.5'));
    await postJson('/api/session/new', { stage: 'screening', otp: codeB }, fromIp('203.0.113.5'));

    const list4 = await getJson('/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const entryA = list4.data.roster.find((r) => r.code === codeA);
    const entryB = list4.data.roster.find((r) => r.code === codeB);
    check(
      'entry A flags entry B as a possible duplicate',
      Array.isArray(entryA.possibleDuplicateOf) && entryA.possibleDuplicateOf.includes(codeB),
      JSON.stringify(entryA.possibleDuplicateOf)
    );
    check(
      'entry B flags entry A as a possible duplicate',
      Array.isArray(entryB.possibleDuplicateOf) && entryB.possibleDuplicateOf.includes(codeA),
      JSON.stringify(entryB.possibleDuplicateOf)
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 5: non-duplicate — different names, DIFFERENT IPs -> not flagged');
    const genC = await generateOtp('screening', { problem: 'D', candidateName: 'IP Test C' });
    const genD = await generateOtp('milestone', { candidateName: 'IP Test D' });
    const codeC = genC.data.code;
    const codeD = genD.data.code;

    await postJson('/api/session/new', { stage: 'screening', otp: codeC }, fromIp('198.51.100.10'));
    await postJson('/api/session/new', { stage: 'milestone', otp: codeD }, fromIp('198.51.100.20'));

    const list5 = await getJson('/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const entryC = list5.data.roster.find((r) => r.code === codeC);
    const entryD = list5.data.roster.find((r) => r.code === codeD);
    check('entry C possibleDuplicateOf is empty', Array.isArray(entryC.possibleDuplicateOf) && entryC.possibleDuplicateOf.length === 0, JSON.stringify(entryC.possibleDuplicateOf));
    check('entry D possibleDuplicateOf is empty', Array.isArray(entryD.possibleDuplicateOf) && entryD.possibleDuplicateOf.length === 0, JSON.stringify(entryD.possibleDuplicateOf));

    // -----------------------------------------------------------------------
    console.log('\nTest 6: same-name case — SAME candidateName, same IP -> not flagged (not the fraud pattern)');
    const genE = await generateOtp('screening', { problem: 'A', candidateName: 'Repeat Candidate' });
    const genF = await generateOtp('milestone', { candidateName: 'Repeat Candidate' });
    const codeE = genE.data.code;
    const codeF = genF.data.code;

    await postJson('/api/session/new', { stage: 'screening', otp: codeE }, fromIp('192.0.2.99'));
    await postJson('/api/session/new', { stage: 'milestone', otp: codeF }, fromIp('192.0.2.99'));

    const list6 = await getJson('/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const entryE = list6.data.roster.find((r) => r.code === codeE);
    const entryF = list6.data.roster.find((r) => r.code === codeF);
    check(
      'entry E possibleDuplicateOf stays empty (same declared name)',
      Array.isArray(entryE.possibleDuplicateOf) && entryE.possibleDuplicateOf.length === 0,
      JSON.stringify(entryE.possibleDuplicateOf)
    );
    check(
      'entry F possibleDuplicateOf stays empty (same declared name)',
      Array.isArray(entryF.possibleDuplicateOf) && entryF.possibleDuplicateOf.length === 0,
      JSON.stringify(entryF.possibleDuplicateOf)
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 7: unused OTP entries never appear in another entry\'s possibleDuplicateOf');
    // codeG is generated but never consumed — its consumingIp stays null, so
    // it can never match anything, even if it shares a candidateName/IP
    // coincidence with a consumed entry.
    const genG = await generateOtp('screening', { problem: 'B', candidateName: 'IP Test A' });
    const codeG = genG.data.code;

    const list7 = await getJson('/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const entryG = list7.data.roster.find((r) => r.code === codeG);
    check('unused entry G has used:false', entryG && entryG.used === false);
    check('unused entry G has consumingIp:null', entryG && entryG.consumingIp === null);
    check(
      'unused entry G never appears in any other entry\'s possibleDuplicateOf',
      list7.data.roster.every((r) => !Array.isArray(r.possibleDuplicateOf) || !r.possibleDuplicateOf.includes(codeG)),
      JSON.stringify(list7.data.roster.map((r) => r.possibleDuplicateOf))
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 8: regression — no-otp session-creation response shape unchanged');
    const reg8 = await postJson('/api/session/new', { stage: 'milestone' }, fromIp('10.0.0.9'));
    check('status is 200', reg8.status === 200, `status=${reg8.status}`);
    check(
      'response shape is exactly { conversation_id, stage }',
      reg8.data && JSON.stringify(Object.keys(reg8.data).sort()) === JSON.stringify(['conversation_id', 'stage']),
      reg8.data && JSON.stringify(Object.keys(reg8.data).sort())
    );

    // -----------------------------------------------------------------------
    console.log('\nTest 9: regression — pre-existing roster fields all still present/unchanged');
    const list9 = await getJson('/api/admin/otp/list', { 'x-admin-secret': TEST_ADMIN_SECRET });
    const entry9 = list9.data.roster.find((r) => r.code === code2);
    const requiredFields = ['candidateName', 'candidateEmail', 'stage', 'problem', 'used', 'usedAt', 'cid', 'reviewUrl'];
    check(
      'entry retains every pre-existing field',
      requiredFields.every((f) => Object.prototype.hasOwnProperty.call(entry9, f)),
      JSON.stringify(Object.keys(entry9))
    );
    check('candidateName unchanged', entry9.candidateName === 'Solo Candidate');
    check('stage unchanged', entry9.stage === 'screening');
    check('used unchanged', entry9.used === true);
    check('cid unchanged', entry9.cid === cid2);
    check('reviewUrl unchanged', entry9.reviewUrl === `/review.html?cid=${encodeURIComponent(cid2)}`);

    // -----------------------------------------------------------------------
    console.log('\nTest 10: node --check server.js passes clean');
    const { execSync } = require('child_process');
    let checkOk = false;
    let checkOutput = '';
    try {
      execSync(`${JSON.stringify(process.execPath)} --check ${JSON.stringify(path.join(__dirname, 'server.js'))}`, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      checkOk = true;
    } catch (err) {
      checkOutput = (err.stdout || '').toString() + (err.stderr || '').toString();
    }
    check('node --check server.js exits clean', checkOk, checkOutput);
  } finally {
    server.kill();
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness error:', err);
  process.exit(2);
});
