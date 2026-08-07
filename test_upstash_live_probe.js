'use strict';

/**
 * test_upstash_live_probe.js
 *
 * Throwaway, standalone verification script — NOT part of the permanent test
 * suite, NOT wired into test_session_persistence.js or server.js. Its only
 * job is to answer one question honestly: does the real Upstash Redis REST
 * API, at the credentials currently sitting in .env, actually behave the way
 * server.js's redisGet/redisSet/TTL logic assumes?
 *
 * test_session_persistence.js is intentionally self-contained and talks to a
 * local mock Redis server — it never touches the network. This script is the
 * opposite: it loads UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN from
 * .env and makes real HTTPS calls to the live Upstash instance. No mock, no
 * child process, no server.js involved — just direct REST calls, reimplementing
 * the same GET/SET/TTL/DEL shape server.js uses (server.js does not export its
 * redisGet/redisSet helpers, so they're reimplemented here rather than
 * imported).
 *
 * Cleans up after itself: the probe key is deleted at the end regardless of
 * pass/fail, so it leaves no debris in the real Upstash instance.
 *
 * Usage:  node test_upstash_live_probe.js
 */

const path = require('path');
const crypto = require('crypto');

// Load .env into process.env. Nothing here is hardcoded or overridden — if a
// var is missing from .env, it stays missing and the relevant check fails
// loudly rather than silently falling back to something fake.
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (err) {
  console.warn(`[warn] could not load .env: ${err.message} (continuing with existing process.env)`);
}

const UPSTASH_REDIS_REST_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  return cond;
}

// ---------------------------------------------------------------------------
// Minimal REST client — same three operations server.js's redisGet/redisSet
// perform, plus ttl/del which server.js doesn't need but this probe does.
// ---------------------------------------------------------------------------
async function redisCall(op, key, { method = 'GET', body, query } = {}) {
  const qs = query ? `?${query}` : '';
  const url = `${UPSTASH_REDIS_REST_URL}/${op}/${encodeURIComponent(key)}${qs}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      ...(body !== undefined ? { 'Content-Type': 'text/plain' } : {}),
    },
    ...(body !== undefined ? { body } : {}),
  });
  const status = res.status;
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    // leave parsed as null; caller checks status
  }
  return { status, ok: res.ok, body: parsed, url };
}

const redisSet = (key, value, ttlSeconds) =>
  redisCall('set', key, {
    method: 'POST',
    body: typeof value === 'string' ? value : JSON.stringify(value),
    query: ttlSeconds ? `EX=${ttlSeconds}` : undefined,
  });

const redisGet = (key) => redisCall('get', key);
const redisTtl = (key) => redisCall('ttl', key);
const redisDel = (key) => redisCall('del', key);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log('\n=== Upstash LIVE probe (real network, real credentials) ===');

  if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) {
    console.error(
      '  [FAIL] UPSTASH_REDIS_REST_URL and/or UPSTASH_REDIS_REST_TOKEN are not set in .env — aborting.'
    );
    process.exit(1);
  }

  const host = new URL(UPSTASH_REDIS_REST_URL).host;
  console.log(`    target host: ${host}`);
  console.log(`    token: ${UPSTASH_REDIS_REST_TOKEN.slice(0, 6)}...${UPSTASH_REDIS_REST_TOKEN.slice(-4)} (redacted)\n`);

  const TEST_KEY = `live-probe:${crypto.randomUUID()}`;
  const TTL_SECONDS = 30;
  const payload = {
    stage: 'milestone',
    conversation_id: TEST_KEY,
    createdAt: new Date().toISOString(),
    currentMilestone: 'basic',
    failToneIndex: 0,
    behavioralSignals: [{ type: 'focus_loss', ms: 4200 }],
    messages: [
      { role: 'user', content: 'live upstash probe — safe to delete' },
      { role: 'assistant', content: 'ack' },
    ],
  };

  let cleanupNeeded = false;

  try {
    // -----------------------------------------------------------------------
    console.log(`Step 1: SET ${TEST_KEY} with EX=${TTL_SECONDS}`);
    const setRes = await redisSet(TEST_KEY, payload, TTL_SECONDS);
    console.log(`  POST ${setRes.url} -> ${setRes.status} ${JSON.stringify(setRes.body)}`);
    check('SET request reached Upstash and returned 2xx', setRes.ok, `status ${setRes.status}`);
    check('SET result is "OK"', setRes.body && setRes.body.result === 'OK', JSON.stringify(setRes.body));
    cleanupNeeded = true;

    // -----------------------------------------------------------------------
    console.log(`\nStep 2: GET ${TEST_KEY} back immediately, verify round-trip`);
    const getRes = await redisGet(TEST_KEY);
    console.log(`  GET ${getRes.url} -> ${getRes.status}`);
    check('GET request reached Upstash and returned 2xx', getRes.ok, `status ${getRes.status}`);
    let roundTripped = null;
    try {
      roundTripped =
        typeof getRes.body?.result === 'string' ? JSON.parse(getRes.body.result) : getRes.body?.result;
    } catch (err) {
      console.log(`  [parse error] ${err.message}`);
    }
    check(
      'payload round-trips byte-for-byte through real Upstash',
      JSON.stringify(roundTripped) === JSON.stringify(payload),
      roundTripped ? `${JSON.stringify(roundTripped).slice(0, 80)}...` : 'null'
    );

    // -----------------------------------------------------------------------
    console.log('\nStep 3: TTL reflects a real expiry (not -1/no-expiry, not -2/missing)');
    const ttlRes1 = await redisTtl(TEST_KEY);
    const ttl1 = ttlRes1.body && ttlRes1.body.result;
    console.log(`  GET ${ttlRes1.url} -> ${ttlRes1.status} result=${ttl1}`);
    check('TTL request reached Upstash and returned 2xx', ttlRes1.ok, `status ${ttlRes1.status}`);
    check('TTL is a real positive expiry, not -1 or -2', typeof ttl1 === 'number' && ttl1 > 0, String(ttl1));
    check(`TTL is within ${TTL_SECONDS}s of what was requested`, typeof ttl1 === 'number' && ttl1 <= TTL_SECONDS && ttl1 > TTL_SECONDS - 10, String(ttl1));

    // -----------------------------------------------------------------------
    console.log('\nStep 4: confirm the TTL is actually ticking down on the live server (not a static echo)');
    console.log('  sleeping 3s...');
    await sleep(3000);
    const ttlRes2 = await redisTtl(TEST_KEY);
    const ttl2 = ttlRes2.body && ttlRes2.body.result;
    console.log(`  GET ${ttlRes2.url} -> ${ttlRes2.status} result=${ttl2}`);
    check(
      'TTL decreased after waiting (real server-side countdown, not a fixed value)',
      typeof ttl2 === 'number' && ttl2 > 0 && ttl2 < ttl1,
      `${ttl1} -> ${ttl2}`
    );

    // -----------------------------------------------------------------------
    console.log('\n>>> This hit the real Upstash REST API at trusted-guinea-200397.upstash.io <<<');
  } finally {
    // -----------------------------------------------------------------------
    console.log(`\nCleanup: DELETE ${TEST_KEY}`);
    if (cleanupNeeded) {
      const delRes = await redisDel(TEST_KEY);
      console.log(`  POST ${delRes.url} -> ${delRes.status} ${JSON.stringify(delRes.body)}`);
      check('DELETE request reached Upstash and returned 2xx', delRes.ok, `status ${delRes.status}`);
      check('DELETE removed exactly the one key', delRes.body && delRes.body.result === 1, JSON.stringify(delRes.body));

      const verifyRes = await redisGet(TEST_KEY);
      const verifyVal = verifyRes.body && verifyRes.body.result;
      console.log(`  GET ${verifyRes.url} -> ${verifyRes.status} result=${verifyVal}`);
      check('key is confirmed gone after delete (GET returns null)', verifyVal === null, String(verifyVal));
    } else {
      console.log('  (skipped — SET never confirmed, nothing known to clean up)');
    }
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('test_upstash_live_probe.js crashed:', err);
  process.exit(1);
});
