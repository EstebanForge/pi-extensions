# Security guarantees

Every guarantee below maps to a regression test that fails when the guarantee breaks. A row without a passing test is a claim, not a guarantee; fix the row or the test.

| Guarantee | Regression check | Owner |
|---|---|---|
| `redactText` replaces secret-shaped material in free text: API-key prefixes (AIza, sk-, npm_, gh*_), Google access/refresh tokens, authorization codes (4/0A...), client secrets (GOCSPX-...), bare JWTs, URL userinfo credentials, credential header lines (whole value incl. Basic credentials and every cookie pair), bare Bearer credentials, and token-ish fields (access_token, refresh_token, id_token, client_secret, api_key, password, authorization). Deliberate bounds: Bearer values must carry a digit or run 24+ chars, JWT header segments cap at 256 chars (payload length is uncapped) | `packages/pi-antigravity-bridge/tests/redact.test.ts` | `src/redact.ts` |
| Ordinary text survives `redactText` byte-for-byte: prose with pattern fragments ("desk-...", "Bearer authentication failed", "the Bearer of bad news"), PWD= env paths, and URLs with @ only in the path | `tests/redact.test.ts` (word-boundary, bearer, password, and userinfo cases) | `src/redact.ts` |
| The daily log redacts secrets embedded in string VALUES, not only known keys, and never throws on logging failures | `tests/daily-log.test.ts` | `src/daily-log.ts` |
| The bridge MCP listener answers 403 on a missing or wrong `x-bridge-token`, including wrong-length tokens (a naive compare would throw inside `timingSafeEqual`) and same-length wrong tokens (the constant-time path) | `tests/mcp-server.test.ts` | `src/mcp-server.ts` |
| A web tool answer ships only when the run shows an observed allowed-tool step (search_web or read_url_content); an answer with no observed step, a disallowed step, or an ERROR result is refused | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| A web run past its deadline is killed and fails (the error reports the child exit, so a spawn failure cannot pass for a deadline kill) | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| `sweepStaleWebAgents` removes dead-pid and stale marker-less agent dirs; live-pid, fresh marker-less, and foreign dirs survive | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| Approval-gate decisions fail closed for policy throws, aborts, forged tickets, and stale tickets | `tests/approval-gate.test.ts` | `src/approval-gate.ts` |
| ACP parked permission requests fail closed: a park timeout denies with a timed-out reason, an unwired gate denies directly, and `close()` settles pending parks as deny | `tests/approval-park.test.ts` | `src/acp/connection.ts` |
| Gate startup stages the hooks, and a wanted gate whose listener fails refuses provider turns instead of silently allowing | `tests/gate-startup.test.ts`, `tests/gate-listener-failure.test.ts` | `src/approval-gate.ts` |
