# Browser Contract (`@rsiversi/dsh-web`)

## Governed Module Table (`WebModuleGraph` v4)
- Third-party DSH client bundles (`./client`) execute strictly under `WebModuleGraph` v4 (`abi: "dsh-cjs-v1"`), pinned by `PackageLease` only when explicitly enabled in `HostProfileDocument`.
- `installGovernedModuleLoader` installs `window.__ModuleLoader__` and exposes the frozen 11-module singleton table:
  - `@deepseek-ai/cordis`
  - `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`
  - `zod`
  - `@tanstack/react-virtual`
  - `@deepseek-ai/dsh-client-store`
  - `@deepseek-ai/dsh-client-ui-slots`
  - `@deepseek-ai/dsh-client-ui-primitives`
  - `@deepseek-ai/dsh-client-ui-dockkit`
- Unapproved or duplicate module registrations throw immediately. Disabling an already-executed client bundle sets `reload_required = true`, triggering a clean full-page reload.

## Multi-Occurrence Isolation & `/api/v2/mux` Services
- Local UI services (`sessions`, `workspaces`, `locale`, `uiConversation`, `resources`, `sidebarRight`, `sidebarRightTabs`) attach directly to `apps/web`'s `/api/v2/mux` binary client; `@Remote` calls forward via `plugin_host.remote_call` to `@rsiversi/dsh-host`.
- `RendererOccurrenceRegistry` assigns every mounted Turn/Block renderer occurrence an isolated `(sessionId, sessionGeneration, turnId, blockKey, instanceId)` scope. Unmounting an occurrence or switching sessions immediately aborts and invalidates prior action callbacks (`StaleRendererActionError`) before any IPC call can leave the browser.
