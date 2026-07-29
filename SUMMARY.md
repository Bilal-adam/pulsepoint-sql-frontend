# PulsePoint SQL Frontend — Build Summary

## What was built
A standalone two-pane web page (Scrimba-style) where candidates write and run SQL
against the existing FastAPI grading service, plus a small Node/Express BFF
(backend-for-frontend) that serves the page and proxies to that service.

Built in its own folder: `~/AI_Resume_Submission_Project/pulsepoint-sql-frontend`.
The existing `pulsepoint-sql-execution-service` folder was **not touched**.

## Stack
- Plain HTML / CSS / JS — no React, no framework on the frontend.
- CodeMirror 6 (`@codemirror/lang-sql`) for the SQL editor.
- esbuild bundles `src/main.js` + CodeMirror into `public/bundle.js`.
- Express for the static server + proxy.

## Files
```
server.js          Express BFF: serves ./public, proxies /api/run and /api/grade
src/main.js        CodeMirror editor + Run/Submit logic (bundled to public/bundle.js)
public/index.html  Two-pane page (editor left, output right)
public/styles.css  Side-by-side layout + table/banner styling
mock/upstream.js   TEST-ONLY mock of the FastAPI service (not part of the deliverable)
.env.example  .gitignore  README.md
```

## Layout
- **Left pane** — CodeMirror SQL editor with **Run** and **Submit** buttons.
- **Right pane** — renders a table on success, or a plain-text message / result banner.

## BFF (Express server) behavior
- Serves the static frontend from `./public`.
- Reads `PULSEPOINT_API_KEY` and `PULSEPOINT_API_BASE_URL` from env. The key is
  **never** sent to the browser.
- `POST /api/run` — forwards `{ sql }` to `{BASE}/run` with header
  `X-API-Key: {key}`. Returns the upstream body **unchanged**:
  `{ status, columns, rows, error }`.
- `POST /api/grade` — forwards `{ milestone, sql, intermediate_sql? }` to
  `{BASE}/grade` with the same header. **Strips** the upstream response down to
  `{ overall, error }`. The full upstream response (which contains `final_report`
  / `intermediate_diagnostic` answer-key diff detail) is **logged server-side
  only** and never sent to the client.

## Frontend behavior
- **Run** → `POST /api/run`. On `status:"ok"`, renders columns/rows as a table.
  On `"blocked"` / `"query_error"`, shows a plain-text message using the
  placeholder copy `"Query did not run: " + error` (wording still TBD).
- **Submit** → `POST /api/grade`, only on an explicit button click (never
  automatic). Renders `overall` as a simple banner (pass / fail /
  pass_with_warning). No diff/table detail shown.
- **run_log** — every Run click is recorded in an in-memory array as
  `{ timestamp, sequence_number }` and included in the `/api/grade` request body.
  The BFF just logs it for now.

## Testing — all cases passed (run through the BFF exactly as the browser sends)
| Case | Endpoint | Result |
|---|---|---|
| Valid `SELECT` | `/api/run` | `status:"ok"` → table renders (incl. a NULL cell) |
| `DROP TABLE …` | `/api/run` | `status:"blocked"` → error message, no table |
| Malformed `SLECT 1;` | `/api/run` | `status:"query_error"` → error message |
| Correct query | `/api/grade` | `{"overall":"pass","error":null}` → PASS banner |
| Incorrect query | `/api/grade` | `{"overall":"fail","error":null}` → FAIL banner |

## Security — both requirements verified
1. **No answer-key leakage on Submit.** The incorrect-submit response body was
   exactly `{"overall":"fail","error":null}` — no expected/actual/diff values.
   The server log confirmed the full upstream payload (with `expected:42 /
   actual:99`, `expected_sql`, etc.) was captured server-side only and stripped
   before reaching the client.
2. **`X-API-Key` never leaves the browser.** It appears **0 times** in
   `src/main.js` and `public/bundle.js`; it is injected only in `server.js`
   (BFF → upstream). The mock proves the key is genuinely required upstream
   (401 without it, 200 with it).

## Running locally
```bash
npm install
npm run build            # bundle CodeMirror + frontend into public/bundle.js

# Terminal 1 — test-only mock upstream:
npm run mock

# Terminal 2 — the BFF (placeholder env for local testing):
PULSEPOINT_API_BASE_URL=http://localhost:4000 \
PULSEPOINT_API_KEY=test-key-123 \
npm start
```
Open http://localhost:3000.

When the real service is ready, restart the BFF with the real tunnel URL + key —
no code change needed (and skip the mock).

## Update — minimum SQL length on Submit (not Run)
Added a minimum-length requirement that applies to **Submit only**; Run is
unchanged.

- **Client (`src/main.js`)** — added `MIN_SQL_LENGTH = 20`. `handleSubmit()`
  checks `getSql().trim().length >= MIN_SQL_LENGTH` before firing the request;
  if too short it renders (via the existing `renderMessage` helper) "Your query
  is too short to submit — please write a complete query." and returns **before**
  any network request.
- **Server (`server.js`)** — defined `MIN_SQL_LENGTH = 20` once near the top. In
  `/api/grade`, after validating `sql` is a string, it also checks the trimmed
  length; if below the minimum it returns `400` with
  `{ overall: null, error: "Query is too short to submit." }` **without**
  forwarding anything upstream.

### Testing — all passed
| Test | Result |
|---|---|
| Short 5-char `sql` POSTed directly to `/api/grade` (bypassing UI) | `400` + `{"overall":null,"error":"Query is too short to submit."}` |
| Normal 28-char correct query | `200` + `{"overall":"pass","error":null}` (PASS, no regression) |
| Normal incorrect query | `200` + `{"overall":"fail","error":null}` (FAIL, still only `{overall,error}`) |
| Short `SELECT 1` via `/api/run` | `200` + table — Run unaffected by the rule |

Server log confirmed the short submit was rejected **before** `forwardToUpstream`
(`rejected: sql too short (5 < 20); not forwarding upstream`, and no
"FULL upstream response" log line for that request). The client-side
"no `/api/grade` request fires on a short Submit" is enforced by an early
`return` before `fetch` (confirm visually in the DevTools Network tab).

## Open item
- `MILESTONE` is hard-coded to `1` in `src/main.js` (it wasn't specified). Can be
  made templated/selectable if needed.
