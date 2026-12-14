# Security guarantees

Every guarantee below maps to a regression test that fails when the guarantee breaks. A row without a passing test is a claim, not a guarantee; fix the row or the test.

| Guarantee | Regression check | Owner |
|---|---|---|
| `redactText` replaces secret-shaped material in free text: API-key prefixes (AIza, sk-, npm_, gh*_), Google access/refresh tokens, authorization codes (4/0A...), client secrets (GOCSPX-...), bare JWTs, URL userinfo credentials, credential header values, bare Bearer credentials, and token-ish fields (access_token, refresh_token, id_token, client_secret, api_key, password, pwd) | `packages/pi-antigravity-bridge/tests/redact.test.ts` | `src/redact.ts` |
| Ordinary text survives `redactText` byte-for-byte, including prose that contains pattern fragments ("desk-...", "the Bearer of bad news") | `tests/redact.test.ts` (word-boundary and untouched cases) | `src/redact.ts` |
| The daily log redacts secrets embedded in string VALUES, not only known keys, and never throws on logging failures | `tests/daily-log.test.ts` | `src/daily-log.ts` |
| The bridge MCP listener answers 403 on a missing or wrong `x-bridge-token`, including wrong-length tokens (a naive compare would throw inside `timingSafeEqual`), and binds loopback only | `tests/mcp-server.test.ts` | `src/mcp-server.ts` |
| A web tool answer ships only when the run shows an observed allowed-tool step (search_web or read_url_content); an answer with no observed step, a disallowed step, or an ERROR result is refused | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| A web run past its deadline is killed and fails; orphaned temp agent dirs are swept at registration | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| Approval-gate decisions fail closed: timeout, unwired handler, and closed dialog all deny; gate mode resolves once per session and an unavailable gate refuses turns instead of silently allowing | `tests/approval-gate.test.ts`, `tests/gate-startup.test.ts`, `tests/gate-listener-failure.test.ts` | `src/approval-gate.ts` |
