# PulsePoint SQL Frontend

A standalone two-pane web page where candidates write and run SQL against an
existing FastAPI grading service, plus a small Node/Express **BFF** (backend-for-
frontend) that serves the page and proxies requests to that service.

This project is independent of `pulsepoint-sql-execution-service` and does not
touch it.

## Layout

- **Left pane** — CodeMirror 6 SQL editor with **Run** and **Submit** buttons.
- **Right pane** — output area: renders a table on success, or a plain-text
  message / result banner otherwise.

## Stack

- Plain HTML / CSS / JS.
- CodeMirror 6 (`@codemirror/lang-sql`) for the editor.
- esbuild bundles `src/main.js` (+ CodeMirror) into `public/bundle.js`.
- Express for the static server + proxy. No framework on the frontend.

## Files

```
server.js          Express BFF: serves ./public, proxies /api/run and /api/grade
src/main.js        Frontend logic + CodeMirror setup (bundled to public/bundle.js)
public/index.html  Two-pane page
public/styles.css  Styling
mock/upstream.js   TEST-ONLY mock of the upstream FastAPI service
```

## Environment variables

The server reads these (never sent to the browser):

| Variable                  | Purpose                                              |
| ------------------------- | ---------------------------------------------------- |
| `PULSEPOINT_API_BASE_URL` | Upstream base URL (no trailing `/run` or `/grade`).  |
| `PULSEPOINT_API_KEY`      | Secret key sent upstream as the `X-API-Key` header.  |
| `PORT`                    | BFF listen port (optional, default `3000`).          |

Copy `.env.example` for reference. Real tunnel URL / key are supplied separately;
use the placeholders (and the mock) for local testing.

## Endpoints (BFF)

- `POST /api/run` — forwards `{ sql }` to `{BASE}/run` with `X-API-Key`.
  Returns the upstream body unchanged: `{ status, columns, rows, error }`.
- `POST /api/grade` — forwards `{ milestone, sql, intermediate_sql? }` (plus a
  logged `run_log`) to `{BASE}/grade` with `X-API-Key`. **Strips** the upstream
  response down to `{ overall, error }` — `final_report` /
  `intermediate_diagnostic` (answer-key diff detail) are logged server-side only
  and never sent to the browser.

## Run it locally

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

### Try it

- **Run** `SELECT * FROM regions;` → table renders.
- **Run** `DROP TABLE regions;` → blocked message, no table.
- **Run** `SLECT 1;` → syntax-error message.
- **Submit** a query containing the word `correct` → **PASS** banner.
- **Submit** any other query → **FAIL** banner (response body is only
  `{ overall, error }` — verify in dev tools Network tab).

## Security notes

- `X-API-Key` is attached only on BFF → upstream requests. It is never part of
  any request the browser makes. Confirm in dev tools.
- `/api/grade` never forwards answer-key diff detail to the client.
