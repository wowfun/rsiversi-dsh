# Runtime Contract (`@rsiversi/dsh-host` & `rsi-dsh-cordis`)

## Wire & Process Foundations
- **Node Runtime**: Requires an explicit absolute Node `>= 22.18.0` executable provided via RSIversi's `rsi.node.runtime` (`ProgramConfiguration`). Ambient `PATH`, `.cmd`/`.bat` shims, and `NODE_*` / `LD_*` / `DYLD_*` startup-injection variables are rejected.
- **Transport (`rsi.extension.transport` v3)**: Newline-delimited UTF-8 JSON frames (`<= 1 MiB`) over stdio or `MessagePort`, preserving a single per-direction FIFO queue (`246` queued frames) partitioned into `64` business slots, `16` dedicated `body-transfer` fragment-pull slots, `1` `ping` slot, and `1` `close` slot.
- **Principal Isolation (`rsi.plugin.host` v1)**:
  - `RequestScopedHandle`: Bound to the authentic incoming caller (`origin`, `deviceId`, `isOwner`, cancellation signal). Blocks owner-only configuration/credential mutations when `!isOwner`.
  - `BackgroundOwnerHandle`: Non-`Local` background handle (`origin: "device"`), forbidden from configuration/credential writes.
  - `ScopedReaderHandle`: Read/stream-only Live Share handle restricted to explicit `allowedSessions`, terminating active streams within `< 50ms` upon revocation.

## Persistence & Request Boundaries
- **Feedback & Plugin Records (`rsi-session-api` v43)**:
  - `feedback/message-put` and `feedback/message-delete` map directly to native `session/change-message-feedback` (`MessageFeedbackChange`).
  - `action-cards/decision`, `feedback/record`, `hook/*`, and `session-log-deepseek/*` append directly to `rsi.plugin-records` v1 (`producer = "rsiversi.dsh"`).
- **DeepSeek Segmented Request Fields**:
  - `deepseek.fields.prepare` returns `{ fields, receipt_id }`.
  - Session-log cursors advance **only** upon `deepseek.fields.accept` (invoked on HTTP 2xx response headers before SSE body completion across both Chat Completions and Responses APIs). Non-2xx statuses, cancellations, or disconnects invoke `deepseek.fields.abandon`.
- **HTTP, Webhook, and WebSocket Ingress**:
  - Exposed exclusively under `/plugins-http/dsh/<slug>` (`owner_only`, `authenticated_device`, or `public_webhook`).
  - `public_webhook` strips all `Cookie` headers, enforces `1 MiB` body / `16 req/min/IP` caps in Rust, and verifies HMAC-SHA256 signatures in constant time.
- **Package Staging & 4-Tuple Build Policy**:
  - All `npm` manifest inspections and staging installs execute with `--ignore-scripts`.
  - Lifecycle script approvals (`allowBuilds`) bind strictly to `(name, version, tarballSha256, scriptsManifestSha256)`. Any version, tarball, or script change invalidates prior approvals and requires explicit operator re-approval.
