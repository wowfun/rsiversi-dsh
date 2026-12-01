# RSIversi DSH Plugin Suite

Clean-slate companion plugin suite running unmodified third-party DeepSeek Harness
(DSH) plugins inside RSIversi over native `rsi.extension.transport` v3 (`protocol: 3`),
`rsi.plugin.host` v1, `/api/v2/mux`, `rsi-session-api` v43 (`rsi.plugin-records` v1),
and `WebModuleGraph` v4:

- **`@rsiversi/dsh-host`** (`packages/dsh-host`): Service-level out-of-process host
  implementing `RequestScopedHandle`, `BackgroundOwnerHandle`, and Live Share
  `ScopedReaderHandle` isolation; routing message ratings directly to native
  `session/change-message-feedback` and plugin events (`action-cards/decision`,
  `feedback/record`, `hook/*`, `session-log-deepseek/*`) to `rsi.plugin-records`
  (`producer = "rsiversi.dsh"`); coordinating DeepSeek request-field HTTP 2xx
  acceptance (`Chat Completions` & `Responses`); serving `/plugins-http/dsh/...`
  HTTP/Webhook/WebSocket ingress; and enforcing `--ignore-scripts` staging plus
  4-tuple `(name, version, tarballSha256, scriptsManifestSha256)` `allowBuilds`
  re-approval.
- **`@rsiversi/dsh-web`** (`packages/dsh-web`): Governed `window.__ModuleLoader__`
  (`abi: "rsi-cjs-v1"`) exposing the frozen 11-module DSH singleton table,
  bridging local UI services (`sessions`, `workspaces`, `locale`,
  `uiConversation`, `resources`, `sidebarRight`, `sidebarRightTabs`, `remote`)
  over `/api/v2/mux`, isolating multi-occurrence Turn/Block renderers, and
  invalidating stale action callbacks immediately on unmount or session switch.
- **`rsi-dsh-cordis`** (`packages/rsi-dsh-cordis`): Cohort loader, `RSITREE1`
  archive packer, explicit Node `>=22.18.0` discovery, and `rsi.extension.transport`
  v3 single-FIFO transport (`64` business + `16` dedicated `body-transfer` + `1`
  `ping` + `1` `close` slots, `246`-frame queue ceiling).

See [Runtime Contract](docs/runtime.md) and [Browser Contract](docs/browser.md) for
authoritative specifications.

## Verification

Run the zero-skip companion unit suite:

```bash
npm test
```

Run the non-skip cross-repository verification gate covering all 7 RSIversi
entrypoints (`cli`, `tui`, `headless`, `acp`, `web`, `desktop`, `serve`) and
third-party DSH renderer/webhook/field/build-policy invariants:

```bash
node scripts/verify-rsi-integration.mjs \
  --rsi-root ../rsiversi \
  --dsh-upstream ../rsiversi/.references/rsi/deepseek-harness \
  --report .local/audit/dsh-integration.json \
  --no-skip
```
