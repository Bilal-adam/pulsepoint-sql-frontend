'use strict';

/**
 * Session-persistence test: candidate sessions must survive a server restart.
 *
 * Sessions previously lived only in a module-level Map, so a Render free-tier
 * cold start (~30s wake, routine on this plan) silently dropped a candidate
 * mid-interview — their milestone reset to "basic", their behavioral signals
 * vanished, and the bot restarted the problem. State is now written through to
 * Redis, keyed by the existing server-generated conversation_id.
 *
 * SELF-CONTAINED: this suite runs its own mock of the Upstash REST API (GET
 * /get/<key>, POST /set/<key>?EX=<n>, GET /ttl/<key>) plus its own server.js
 * child process. It needs no Upstash credentials and no network.
 *
 * IMPORTANT — what this does and does not prove. It verifies that OUR code
 * sends the right requests, stores the right shape, sets the TTL, and correctly
 * rehydrates after a genuine process restart. It does NOT prove Upstash itself
 * behaves as modeled here. A real end-to-end pass against live Upstash
 * credentials is still required before this ships.
 *
 * The "cold start" is simulated by killing and respawning server.js — a real
 * process restart, emptying the in-memory cache for real, while the mock Redis
 * keeps its data. That is the actual failure mode being fixed.
 *
 * Usage:  node test_session_persistence.js
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

const REDIS_PORT = Number(process.env.MOCK_REDIS_PORT || 4200);
const BFF_PORT = Number(process.env.SESSION_BFF_PORT || 3200);
const BASE = `http://127.0.0.1:${BFF_PORT}`;
const TTL = 604800;
const TOKEN = 'mock-upstash-token';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  if (cond) passed += 1;
  else failed += 1;
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  return cond;
}

// ---------------------------------------------------------------------------
// Mock Upstash REST API. Stores { value, expiresAt } and models TTL honestly so
// the TTL assertion is a real read-back, not just "the write didn't error".
// ---------------------------------------------------------------------------
const store = new Map();
let authFailures = 0;
let setCount = 0;
let getCount = 0;

const redis = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      authFailures += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const url = new URL(req.url, `http://127.0.0.1:${REDIS_PORT}`);
    const [, op, ...rest] = url.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    const json = (v) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: v }));
    };

    if (op === 'set') {
      setCount += 1;
      const ex = Number(url.searchParams.get('EX') || 0);
      store.set(key, { value: body, expiresAt: ex ? Date.now() + ex * 1000 : null });
      return json('OK');
    }
    if (op === 'get') {
      getCount += 1;
      const entry = store.get(key);
      if (!entry) return json(null);
      if (entry.expiresAt && Date.now() > entry.expiresAt) {
        store.delete(key);
        return json(null);
      }
      return json(entry.value);
    }
    if (op === 'ttl') {
      const entry = store.get(key);
      if (!entry) return json(-2); // key does not exist
      if (!entry.expiresAt) return json(-1); // no expiry set
      return json(Math.round((entry.expiresAt - Date.now()) / 1000));
    }
    res.writeHead(404);
    res.end();
  });
});

async function redisTtl(key) {
  const r = await fetch(`http://127.0.0.1:${REDIS_PORT}/ttl/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  return (await r.json()).result;
}

// ---------------------------------------------------------------------------
// server.js child-process control, so "cold start" is a genuine restart.
// ---------------------------------------------------------------------------
let server = null;

function startServer() {
  server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(BFF_PORT),
      PULSEPOINT_API_BASE_URL: 'http://127.0.0.1:9', // unused by these tests
      PULSEPOINT_API_KEY: 'test-key-123',
      MOCK_CLAUDE: 'true',
      UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${REDIS_PORT}`,
      UPSTASH_REDIS_REST_TOKEN: TOKEN,
      SESSION_TTL_SECONDS: String(TTL),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  return waitForServer(`${BASE}/`);
}

function stopServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.once('exit', () => resolve());
    server.kill();
  });
}

function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function poll() {
      fetch(url)
        .then(() => resolve())
        .catch(() => {
          if (Date.now() > deadline) reject(new Error(`server never came up: ${url}`));
          else setTimeout(poll, 150);
        });
    })();
  });
}

const post = async (p, b) => {
  const r = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(b),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const get = async (p) => {
  const r = await fetch(`${BASE}${p}`);
  return { status: r.status, data: await r.json().catch(() => null) };
};

async function main() {
  console.log('\n=== Session persistence test (mock Upstash) ===');
  console.log(`    mock redis :${REDIS_PORT}, BFF :${BFF_PORT}, TTL ${TTL}s\n`);

  await new Promise((r) => redis.listen(REDIS_PORT, '127.0.0.1', r));
  await startServer();

  try {
    // -----------------------------------------------------------------------
    console.log('Test 1: new candidate with no session id gets one issued');
    const created = await post('/api/session/new', { stage: 'milestone' });
    const cid = created.data && created.data.conversation_id;
    console.log(`  POST /api/session/new -> ${created.status} ${JSON.stringify(created.data)}`);
    check('server issued a conversation_id', typeof cid === 'string' && cid.length > 0, cid);
    check(
      'id is a v4 UUID (server-generated, not client-supplied)',
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cid || ''),
      cid
    );

    const fetched = await get(`/api/session/${cid}`);
    console.log(`  GET /api/session/:cid -> ${JSON.stringify(fetched.data)}`);
    check('session exists', fetched.data && fetched.data.exists === true);
    check('initial currentMilestone is "basic"', fetched.data.currentMilestone === 'basic');
    check('initial failToneIndex is 0', fetched.data.failToneIndex === 0);
    check('initial behavioralSignals is empty', Array.isArray(fetched.data.behavioralSignals) && fetched.data.behavioralSignals.length === 0);
    check('initial messages is empty', Array.isArray(fetched.data.messages) && fetched.data.messages.length === 0);
    check('write reached Redis', setCount > 0, `${setCount} SET(s)`);

    // -----------------------------------------------------------------------
    console.log('\nTest 2: TTL is set on write (read back from Redis)');
    const ttl = await redisTtl(`session:${cid}`);
    console.log(`  TTL session:${cid} -> ${ttl}`);
    check('TTL is present (not -1 "no expiry" / -2 "missing")', ttl > 0, String(ttl));
    check('TTL matches SESSION_TTL_SECONDS within 5s', Math.abs(ttl - TTL) <= 5, `${ttl} vs ${TTL}`);

    // -----------------------------------------------------------------------
    console.log('\nTest 3: build up real state, then COLD START (restart server.js)');

    // Drive genuine state through the chat + track-event paths.
    const c1 = await post('/api/chat/message', { stage: 'milestone', message: 'Hello' });
    const chatCid = c1.data.conversation_id;
    await post('/api/chat/message', { stage: 'milestone', conversation_id: chatCid, message: 'Second turn' });
    await post('/api/track-event', { conversation_id: chatCid, event: { type: 'focus_loss', ms: 4200 } });

    const before = await get(`/api/session/${chatCid}`);
    console.log(`  before restart: messages=${before.data.messages.length}, signals=${before.data.behavioralSignals.length}, milestone=${before.data.currentMilestone}`);
    check('state accumulated before restart', before.data.messages.length === 4 && before.data.behavioralSignals.length === 1, `msgs=${before.data.messages.length} signals=${before.data.behavioralSignals.length}`);

    const getsBefore = getCount;
    console.log('  --- killing server.js (in-memory cache dies; mock Redis keeps data) ---');
    await stopServer();
    await startServer();
    console.log('  --- server.js restarted ---');

    const after = await get(`/api/session/${chatCid}`);
    console.log(`  after restart:  messages=${after.data.messages.length}, signals=${after.data.behavioralSignals.length}, milestone=${after.data.currentMilestone}`);
    check('session survived the restart', after.data.exists === true);
    check('conversationId unchanged', after.data.conversation_id === chatCid, chatCid);
    check('transcript rehydrated intact', after.data.messages.length === before.data.messages.length, `${after.data.messages.length} vs ${before.data.messages.length}`);
    check('behavioralSignals rehydrated', JSON.stringify(after.data.behavioralSignals) === JSON.stringify(before.data.behavioralSignals));
    check('currentMilestone rehydrated', after.data.currentMilestone === before.data.currentMilestone, after.data.currentMilestone);
    check('failToneIndex rehydrated', after.data.failToneIndex === before.data.failToneIndex);
    check('rehydration actually read from Redis', getCount > getsBefore, `${getCount - getsBefore} GET(s) after restart`);

    // The rehydrated session must be usable, not just readable.
    const resumed = await post('/api/chat/message', { stage: 'milestone', conversation_id: chatCid, message: 'After the restart' });
    check('same id still accepted for a new turn', resumed.data.conversation_id === chatCid, resumed.data.conversation_id);
    const afterResume = await get(`/api/session/${chatCid}`);
    check('new turn appended to the rehydrated transcript', afterResume.data.messages.length === before.data.messages.length + 2, `${afterResume.data.messages.length}`);

    // -----------------------------------------------------------------------
    console.log('\nTest 4: unknown / invalid session id does not crash');
    const bogus = await get('/api/session/not-a-real-session-id');
    console.log(`  GET /api/session/<bogus> -> ${bogus.status} ${JSON.stringify(bogus.data)}`);
    check('responds 200, not an error', bogus.status === 200, `status ${bogus.status}`);
    check('reports exists:false', bogus.data && bogus.data.exists === false);

    const bogusGrade = await post('/api/grade', {
      conversation_id: 'totally-unknown-id',
      milestone: 'basic',
      sql: 'SELECT user_id FROM vendor_table3_raw LIMIT 1',
    });
    console.log(`  POST /api/grade with unknown id -> ${bogusGrade.status}`);
    check('unknown id on /api/grade does not 500', bogusGrade.status !== 500, `status ${bogusGrade.status}`);
    const recovered = await get('/api/session/totally-unknown-id');
    check(
      'a fresh session was transparently created for it',
      recovered.data && recovered.data.exists === true,
      JSON.stringify(recovered.data && recovered.data.exists)
    );
    check('recovered session starts at "basic"', recovered.data.currentMilestone === 'basic');

    const bogusChat = await post('/api/chat/message', { stage: 'milestone', conversation_id: 'another-unknown', message: 'hi' });
    check('unknown id on chat mints a new session instead of failing', bogusChat.status === 200 && typeof bogusChat.data.conversation_id === 'string', `status ${bogusChat.status}`);

    // -----------------------------------------------------------------------
    console.log('\nTest 5: Redis auth + key hygiene');
    check('no unauthorized Redis calls were made', authFailures === 0, `${authFailures} auth failures`);
    const keys = [...store.keys()];
    console.log(`  stored keys: ${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ` (+${keys.length - 3})` : ''}`);
    check('all keys namespaced under "session:"', keys.length > 0 && keys.every((k) => k.startsWith('session:')), `${keys.length} keys`);
    const stored = JSON.parse(store.get(`session:${chatCid}`).value);
    check('stored value is the full session object', stored && typeof stored === 'object' && 'stage' in stored && 'messages' in stored && 'currentMilestone' in stored, Object.keys(stored).join(','));
    check('no API keys or tokens stored in the session', !JSON.stringify(stored).toLowerCase().includes('api_key') && !JSON.stringify(stored).toLowerCase().includes('bearer'));
  } finally {
    await stopServer();
    await new Promise((r) => redis.close(r));
  }

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('test_session_persistence.js crashed:', err);
  process.exit(1);
});
