# Browser composition contract

When the Host and a DSH declaration use the same preset ID, the workbench
uses the native composition. The preset document shown for that ID is the
Host's actual TOML source, including its current metadata. The active
Session's recorded preset comes from its [journal](session-journal.md).
Resolving a named preset probes its public ID directly, even when the Host's
full catalog exceeds its discovery limit.
Before the workbench announces a newly attached Agent, its scope retains the
recorded composition. A plugin that supplied a scope during setup keeps its
revision. Plugins can read the composition from the first `agent/created`
notification, including after a Host restart. The creation reply reports the
Session preset after these callbacks finish.
The Web server and the web-provider registry retain their distinct upstream
Cordis entry IDs. The Session's `workingDirectory` projection folds directory
changes for the Environment panel and scoped plugins. Prompt templates resolve
`model` and `provider` from the request selection, falling back to the live
Agent options. DSH preset entries resolve their question, web-provider registry and Node PTC
services from the release's base profile. The original question service uses
the Session-scoped answerer waterfall, and the HTTP fetch provider uses DSH's
destination and response limits. The preset determines which tools to register.
Selecting a different composition on a blank Agent notifies DSH
`tools/change` observers. Selecting its already recorded and bound
revision leaves the tool observers and selection log quiet.
The Host confirms blankness for a repeated selection. The workbench reuses
its current Session view when both the Host draft and its bound revision
already match.

The leased process answers `application.open` over the existing extension
channel. Every registered HTTP, fallback and upgrade handler checks the private
forwarder's key before giving the request to the original DSH server.
The native browser device issued to the local operator enters the owner
workbench. Better Sidebar follows the native Session cwd for relative files and
can open explicit Host paths as that operator. Other paired devices enter a
page for opening the original DSH Live Share link. The browser navigates to
the link directly. The Relay authenticates the reader and the original
Live Share plugin owns share membership, expiry and permissions. Pairing
confers no DSH Session grant. Operator routes and upgrades require the native
owner credential. The Host neither receives nor stores the link from the entry form.
The standard workbench omits the DSH Remote Connection entry that issues
additional owner credentials to invited browsers.
The workspace sidebar uses the shipped DSH directory picker. Its adaptive
plugin mounts a matching browser surface and Host backend. The browse picker
can enter any directory accessible to the Host account, follow directory links,
and create a child folder there. Its routes share the local operator gate.
The application profile requests Host desktop launch facts. SSH launches use
the browse surface. Its Home breadcrumb opens the Host account's directory.
The package runtime keeps its own home for caches and downloads.
At application startup the launcher publishes the release's immutable
`launchEnvironment` service. Its process layer contains the environment
admitted to the package process. Plugins in the same generation read the
same snapshot, including plugins enabled later from the market.
An upgraded socket carries its authorized Session through subsequent data
events. Its underlying TCP resource predates the HTTP request context.
The original client connection and module services own their endpoint and
manifest semantics. The profile mounts the original Connection plugin with
the private listener's defaults and its normal Cordis lifetime. Native authentication attaches
to that service whenever it is active. RSI owns browser authentication at the outer listener.
The private connection registers its forwarding credential with DSH's
`connection.authentication` together with the native owner's role. DSH
passes the admitted owner Peer to direct HTTP, resource and upgrade handlers.
In-process resource reads from Live Share retain their reader Peer.
The private HTTP carrier uses the shipped DSH Web preset's gzip policy:
level 1, with a 1024-byte threshold. The original WebServer owns negotiation,
streaming and exclusions, including SSE, ranges and already encoded content.
The native forwarder preserves those response bytes and encoding headers.
The original Typert session list reads the native visible catalog through
the active HTTP or mux request. Native pages are collected into the bounded
DSH list response. An unavailable page or an overflow rejects the read;
only a successful empty catalog is an empty list.
When the Live Share Host dispatches a reader call, the DSH Gateway retains
the reader's Peer. Session summaries, control projections and workspace
membership follow the release's per-resource `remoteAccess.allows` decisions,
including on subsequent stream frames. Workspace discovery, pins and archives
use the same reader policy as the workspace sidebar.
An admitted Live Share read uses the application's native callback for the
duration of the call or stream. Its cancellation follows the DSH reader.
The reader identity stays on the Gateway invocation when opening Session history.

The market workbench uses one application-level DSH Web shell and slot tree.
The original session statistics projection supplies whole-session turn and step
counts to the chat footer, including after a paginated history load.
The turn navigator uses DSH's whole-session outline. A reader can preview an
unloaded turn and jump directly to it. The outline is excluded from Session
list summaries.
The Web profile mounts the recorder from the released DSH workspace changes
entry. It observes top-level turns and filesystem tool intents, and serves
before/after comparisons on demand for the lifetime of the Session.

Enabled bundles may register providers with the original DSH skill registry.
The Web profile loads the Office skill provider from the release's Web bundle
with its configured Python environment. The provider owns its packaged instructions.
An Agent and a cold reader of the same shipped Web preset inherit its packaged
skill directories from the same standing DSH scope. Native workspace and
personal discovery stay with the Host. Leased package directories are immutable
for the lifetime of the application and require no filesystem watcher.
The Session-addressed skill catalog supplies slash suggestions from those
providers. Tool-enabled applications expose the original skill loader to the
Agent. Provider registration and withdrawal follow the bundle's Cordis fiber.
RSI and original-brand entry documents share the shell, the application's
Cordis tool registry and a native Session ingress for authorized sidebar
requests. Session-scoped resources hang from that root; they
do not create additional market or sidebar instances. Client modules resolve
the primary brand from the RSI artwork. At `/document/?brand=original` the
same module delegates to the release's original brand factory and slots.
Publishing the same brand again preserves the installed client file and its
timestamps. DSH uses its size and timestamps to version the startup script
that contains the brand module.
The two variants use the same plugin profile. Other modules resolve
from the selected runtime graph and the enabled packages' public client exports.
Use the plugin's own routes for lazy resources; an install-only action does not
mount those routes. `build-market-document.mjs` packages the matching Host's
static admission launcher (`index.html`, `launcher.css` and `app.js`), preserving
same-origin bootstrap cookies, `#rsi-launch` fragment removal, `?brand=original`
forwarding, expired-ticket recovery and configured `Serve` device-receipt sign-in.
The fixed-cohort workbench described below is a separate historical React SDK
reference document for Hosts that supply `apps/web/src/workbench-root.tsx`;
current zero-WASM Hosts mount `/document/` directly.

The workbench composes the release's message-feedback Host service with its
published note-size policy alongside the original rating controls. Ratings use
the shared application Session journal and the original service's version
semantics; loading or changing a rating does not require a model request.
The same original UI opens the Session feedback dialog for bare `/feedback`;
`/feedback <text>` runs the original command handler. The workbench composes
their Host service and command together. Their acceptance and persistence
semantics belong to the [Session journal](session-journal.md).

The optional DSH application shares RSI's React object and workbench. Each
document has one pinned cohort containing react, react/jsx-runtime, react-dom,
react-dom/client, @deepseek-ai/cordis, zod, @tanstack/react-virtual,
@deepseek-ai/dsh-client-store, @deepseek-ai/dsh-client-ui-slots,
@deepseek-ai/dsh-client-ui-primitives and @deepseek-ai/dsh-client-ui-dockkit.
Original UI bundles resolve their synchronous host modules from this table.
Their module metadata supplies the document styles. The renderer mounts the
original stylesheet producers in package order before displaying the components
and removes its styles when the document bridge is disposed.

The bridge supplies the sessions, remote, remote.commands, remote.session,
locale, uiConversation, resources, sidebarRight and sidebarRightTabs contracts
actually consumed by Todo and Plan. The browser fixture reads the Markdown
toolbar dictionary from the installed conversation package in the same cohort
as the component bundles. Package injection metadata does not substitute
for checking these service contracts. RSI's older vendored visual helpers are
not the original runtime.

Composer accessories, transcript renderers and turn tails are generic React
contributions. A renderer definition can have many occurrences; each occurrence
owns its Session, Turn, block, generation and action binding. It is not a root
mount slot and does not consume the existing 16 document-slot budget. Unmount,
Session change and connection retirement invalidate actions.

The selected trusted extension document allows inline style elements and style
attributes, including Shiki output in the original Plan preview. It retains
external script and same-origin resource rules. This is document-wide trust,
not isolation of plugins. A sandboxed iframe cannot share this React context.
Changing the module cohort or policy requires an application restart. The
default RSI document keeps its existing CSP and Rust Markdown ownership; only
the optional original Plan preview uses the upstream JavaScript Markdown path.

Each workbench Session occurrence owns a Cordis scope, a real upstream conversation
assembler and its current resource read. The browser reads canonical journal heads
and content-addressed segments through the ordinary finite Session resource port.
The initial window is bounded to 16 segments (4 MiB); older plan reads page backwards
against their captured head. A missing packed tail rejects the read and requires
refreshing the head, rather than silently mixing histories. Closing the occurrence
retires subscriptions and fences commands and late reads. No browser action writes
the journal or reconstructs a Tool result from display text.

Inspecting a pending native Plan question mounts the original review opener with
the exact question Markdown and a scope-local upstream store. It opens a temporary
preview while the Tool transaction is pending. After settlement, the turn card
opens the recorded call through the original history resource provider. Opening
or dismissing a preview never answers the review.

The browser package ships generated ESM entries for the original conversation
assembler, Chat node registration, English dictionaries and theme presenter.
Run `node scripts/build-browser-support.mjs <dsh-source>` from the plugin repository
to rebuild these entries directly from the selected DSH source.
Shared imports use the document's existing host modules. Each generated entry
identifies its source revision when available and ships with the upstream license.
The package and document receipts identify the shipped bytes. Todo, Plan and
Theme client scripts retain their original packed bytes.
