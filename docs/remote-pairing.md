# Outbound remote pairing

Status: component protocol v1; synthetic proof only

Tentacles can opt into one outbound WSS connection from a user's computer to a
Sphere-authenticated Jack pair endpoint. T3 remains on `127.0.0.1`; the pairer
does not listen on a port and does not expose T3 HTTP or WebSocket transport.
Colocated Jack continues to use its loopback runtime without a pair offer.

## Trust and entitlement

The Jack endpoint owns customer authentication and must fail closed unless the
Sphere session has the existing Jack 1 entitlement:

- `product_id: agentjack-desktop`
- `ability: desktop.use`

The host bind carries the existing Sphere `machine_id`. A pair token must be
single-use, expire at its advertised time, bind at most one Tentacles host, and
be invalidated by Sphere machine or license revocation. Extra computers are
extra activations on that same product, not another product or ability.

The endpoint must return `computer.unavailable` with `data: null` whenever no
currently authorized pair is bound. Tentacles emits the same error envelope if
a bound host cannot complete a supported local operation. Neither side may
substitute synthetic computer data.

## Host command

The browser/Jack side delivers an owner-only JSON offer out of band. It is not
accepted as a command-line value:

```json
{
  "version": 1,
  "endpoint": "wss://jack.example.invalid/api/tentacles/pair",
  "pairToken": "<one-shot secret>",
  "expiresAt": "2030-01-01T00:00:00.000Z"
}
```

The file must be a current-user-owned `0600` regular file. The endpoint must use
`wss:` and cannot contain credentials, a query, or a fragment. Start the opt-in
pairer with the Sphere machine identity already used by Jack 1:

```bash
tentacles pair \
  --pair-file /private/path/pair-offer.json \
  --machine-id '<sphere-machine-id>' \
  [--allow-workspace /absolute/non-symlink/folder]
```

The bind omits the `interrupt` RPC by default for compatibility with older Sphere relays. Once the relay supports it, pass `--enable-interrupt` to advertise and accept that RPC. Repeat `--allow-workspace <dir>` (or set `TENTACLES_ALLOWED_WORKSPACES`, colon-separated on POSIX / semicolon-separated on Windows) to add owner-local non-symlink folders to the remote allowlist alongside the default Bot workspace root.

Tentacles sends the token only in the initial `pair.bind` frame. It removes the
exact file inode only after the endpoint acknowledges `pair.bound`. Expired or
rejected offers remain available for operator audit and replacement; they are
never printed. After a transient socket loss, the same process reconnects with
capped exponential backoff plus jitter and re-announces the host contract. The
one-shot credential remains memory-only after the offer file is consumed. A
relay that accepts the re-announcement restores the pair in place; a v1 relay
that rejects the consumed credential returns `pair.unpaired`. Older relays send
the same bare frame when another socket still holds the pair (a stale or
competing registration), so a bare `pair.unpaired` is retried with backoff and
becomes unrecoverable authorization only after `AMBIGUOUS_DENIAL_LIMIT` (6)
consecutive refusals without a bind; then a wrapper can mint a fresh offer.
`pair.unpaired` with `reasonCode: "authorization_denied"` is terminal at once.
`pair.conflict` (KRA-6929 relays) is always transient: no bind, no RPC authority.
`pair.expired` and `pair.revoked` are terminal authorization results too.
The advertised `expiresAt` gates only the initial bind. Once `pair.bound` consumes
the offer, Tentacles retires that local expiry timer: it does not tear down a
healthy socket, and a later reconnect may re-announce the memory-only credential
after the original offer timestamp. The relay remains authoritative and can end
that attempt with an explicit terminal `pair.expired`, `pair.revoked`, or
`pair.unpaired` result.

## Wire surface

Every frame has `version: 1`. The host begins with `pair.bind`, including only
the pair token and this non-secret host contract:

```json
{
  "machineId": "<sphere-machine-id>",
  "productId": "agentjack-desktop",
  "ability": "desktop.use",
  "runtime": "tentacles",
  "rpc": ["seats", "originate", "continue", "doctor-status", "turn-result", "thread-events", "thread-artifact", "interrupt"]
}
```

The method list is exact: Sphere rejects a bind that advertises a method it
does not know, so new methods need a Sphere release first. The connector
inventory (KRA-7369) therefore rides inside the `doctor-status` result as
`capabilityInventory` (bounded to 128 KiB, names and states only); see
[capability-awareness.md](capability-awareness.md).

After `pair.bound`, the endpoint may send bounded `rpc.request` frames for only
those advertised methods. Tentacles returns `rpc.result`, or this fail-closed envelope
without reflecting local error text:

```json
{
  "error": {
    "code": "computer.unavailable",
    "message": "Computer unavailable",
    "data": null
  }
}
```

Across reconnect generations, accepted request IDs are checked against every
pending operation and a bounded history of the 1,000 most recently accepted IDs.
The 16-operation capacity is also pairer-wide: socket loss does not release a
locally running operation, and over-cap refusals do not enter or churn the replay
window. A pending ID stays replay-protected until its local operation settles.
`originate` and `continue` always execute locally with `runtimeMode: full-access`;
any conflicting requested mode fails closed. Remote parameters are allowlisted
per method and cannot select local state or token file paths.

`tentacles doctor` reports only `paired`, `unpaired`, or `expired`. Its presence
lease contains no token, endpoint, machine identity, prompt, or RPC payload.
`pair-presence.json` is refreshed by valid relay traffic, including every
application-level `ping`, instead of by an independent local timer. Socket loss
or a missed relay heartbeat immediately writes `unpaired` with a closed
`staleReason` value before retrying; a later `pair.bound` clears that reason and
restores the lease.


## Origination ledger count alert (KRA-9690)

Hosts on the 0.4.1 line refuse every hire once the ledger reaches 1000 keys
(0.5.0-jack.3 prunes instead). `scripts/ledger-count-alert.mjs` is a no-AI,
read-only counter for those hosts: it reads only the key count of
`originations` in the bridge state file (default
`~/.local/state/t3-hermes-bridge/bridge-state.json`, or `--state-file` inside
the home directory; the default is the macOS and Linux path, so on Windows pass
`--state-file`), never takes the state lock and never prints a key or
value.

```sh
node scripts/ledger-count-alert.mjs --label mini
# LEDGER 812/1000 mini
# WAKE ledger count=812 limit=1000 host=mini
```

Exit 0 below the warn threshold or with `LEDGER missing`; exit 3 with a
`WAKE` line at 800 keys or more, ending in ` CRITICAL` at 950 or more
(`LEDGER_ALERT_WARN` / `LEDGER_ALERT_CRITICAL` override them; a WARN
above CRITICAL drops to CRITICAL); exit 1 with a
one-line reason for an unreadable file, invalid JSON or an `originations`
value that is not an object, or no `originations` key outside a version-1
state. A version-1 state with no `originations` key counts as 0. With
`LEDGER_ALERT_DIR` set to an existing directory, each wake also writes a
0600 `<epoch>-ledger.json` with only count, limit, host and time.
`docs/ledger-count-alert.plist.sample` runs it at load and daily at 09:00
(sample only; nothing installs it).

On a host without a scheduler of its own, such as the mini, read it over ssh
from a host that has one, using a checkout already on the mini:
`ssh mini 'PATH=$HOME/.local/node/bin:$PATH node <checkout>/scripts/ledger-count-alert.mjs --label mini'`.
The exit code and the two lines come back unchanged; nothing is written there
unless `LEDGER_ALERT_DIR` is set in that command.

### Manual rotation of a host at the cap

As done on dev-workers on 28 Oct 2026 (KRA-9686). Run it only when no hire or
route pass is in flight, and retry if the state lock is busy. Run it from a
Tentacles checkout of the same version line as the host:

1. Take the bridge state lock, so no originate or route pass writes meanwhile.
2. Copy the state file to a dated backup with mode 0600.
3. Keep the newest 500 originations and save through the validated writer
   (`writeBridgeState`: validation, `wx` temp file, rename, 0600).
4. Release the lock, then probe one origination and check
   `ledger-count-alert.mjs` reports about 501.

```sh
node --input-type=module -e '
import fs from "node:fs";
import { DEFAULT_BRIDGE_STATE_FILE as file } from "./src/config.mjs";
import { acquireStateLock, readBridgeState, writeBridgeState } from "./src/bridge.mjs";
const release = acquireStateLock(file);
if (!release) throw new Error("state lock busy; retry later");
try {
  const backup = `${file}.manual-${Date.now()}`;
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL); fs.chmodSync(backup, 0o600);
  const state = readBridgeState(file);
  const keys = Object.keys(state.originations);
  state.originations = Object.fromEntries(keys.slice(-500).map((key) => [key, state.originations[key]]));
  writeBridgeState(state, file);
  console.log(`kept ${Math.min(keys.length, 500)} of ${keys.length}`);
} finally { release(); }'
```

## Exact Talk turn result extension

New hosts advertise `turn-result`, `thread-events` and `thread-artifact` after
the four original RPC methods. Compatible Sphere accepts the original ordered
four plus any unique subset of these optional methods; an older Sphere may
reject an extended bind. This is a source contract, not deployment proof.

`originate` and `continue` now return the dispatched `messageId` and
`turnCommandId` with `threadId` and `projectId`. Originate's idempotency ledger
preserves those identifiers across ambiguous accepted responses and rejects a
changed model selection for a new-version ledger entry. The ledger holds at most 1000 keys: it warns from 800 and, at the cap, prunes the oldest down to 900 after saving `<state>.rotated` (KRA-9686). `turn-result` takes
exactly `{threadId,messageId,turnCommandId}` and returns those identifiers with
`turnId`, `assistantMessageId`, `instanceId`, `model`, `effort`, `state` and `outputText`. States are `pending`,
`succeeded`, `failed` and `cancelled`; only success includes actual terminal
assistant text (maximum 32 KiB UTF-8) and its exact source `assistantMessageId`.
That ID comes from the same joined assistant row as the output; it is null for
pending, failed and cancelled results. Journal consumers can link this source
message to the reply they already persisted without importing a duplicate.
Oversize/mismatched results fail closed.

Doctor adds `capabilities.talkTurnResult`, which is `"v1"` only when authenticated
T3 `GET /api/orchestration/turn-result` confirms support; otherwise it is null.
Primary Talk clients must check this before dispatch. The result query uses
`POST` on that T3 path, whose durable command/event/turn joins prove the exact
input and assistant output. There is no fallback to latest thread state or the
generated `seats.report.summary`. Read-only result retrieval does not grant
new runtime permissions and keeps existing Sphere owner/pair authority.

## Exact turn interrupt extension (turn-interrupt-v1, KRA-6245)

New hosts also advertise `interrupt`. It takes exactly
`{requestId,threadId,messageId,turnCommandId,reason:"user_stop"}`. The three
correlation identifiers must come from the persisted originate/continue
receipt; the host never infers a target from the current or latest thread.
`requestId` is the idempotency key and is independent of the per-frame RPC id,
which must stay unique for the replay window.

The host resolves the tuple through T3's exact `turn-result` query, requires
that turn to own the thread's active session, and only then dispatches
`thread.turn.interrupt` with command id `jack-stop:<requestId>`. T3 interrupts
by session, so `interrupt` and `continue` are serialized per thread: a delayed
Stop for turn A can never interrupt a newer turn B on a reused thread. After
dispatch the host waits for the exact turn to reach a terminal state.

The result is a closed envelope:

```json
{
  "contract": "turn-interrupt-v1",
  "requestId": "...", "threadId": "...", "messageId": "...", "turnCommandId": "...",
  "status": "cancelled | already_terminal | target_mismatch | unavailable",
  "outcome": "succeeded | failed | cancelled | null"
}
```

Only `cancelled` means the provider turn reached terminal interrupted state.
`already_terminal` carries the original outcome and never relabels completed
work. An unknown, forged or foreign tuple, a reused `requestId` with a different
tuple, or a session owned by another turn is `target_mismatch`. A turn that has
not started within the bound, an unsettled turn, or unreachable T3 is
`unavailable` and may be retried with the same `requestId`; final results replay
exactly. `unsupported` is reserved for the relay when the host does not
advertise `interrupt`. Malformed parameters return the generic
`computer.unavailable` error.

Doctor adds `capabilities.turnInterrupt`, which is `"turn-interrupt-v1"` only
when exact turn results are supported; otherwise null. Sphere must accept the
extended bind before this host is released, because an older Sphere rejects
unknown RPC methods.

## Slice 2: first-turn reconnect, steer and Interrupt & Send

**`originate-lookup`** (opt-in: `tentacles pair --enable-originate-lookup`,
because Sphere rejects a bind that names a method it does not know). It takes
`{idempotencyKey}` and an optional `workspace`, and reads the local originate
ledger only: no lock, no write, no T3 call. It answers
`{found:true,idempotencyKey,threadId,projectId,messageId,turnCommandId,createdAt,variant}`
or `{found:false,idempotencyKey}`. Like every other RPC it answers only for
this computer's allowed workspaces: an entry in another folder (a local CLI
originate), or one whose folder differs from a given `workspace`, is reported as
not found. The folder itself never goes over the relay. `variant` is `exact`, or
`antigravity-warmup` when an Antigravity originate with Jack tools recorded only
its warm-up thread; then `messageId`/`turnCommandId` are the real turn's ids
(derived from the key) and `warmupMessageId`/`warmupTurnCommandId` name the
warm-up. `found` proves the ids were allocated, not that T3 accepted the turn:
the ledger is written before T3 is called, and the real Antigravity turn may
never have been sent. Ask `turn-result` with a timeout, or replay `originate`
with the same key (idempotent). `createdAt` is null for entries written before
this release. Locally (shows the folder, no scope check):
`tentacles originate-lookup --idempotency-key KEY [--state-file PATH]`.

**`continue` `deliveryIntent`**: optional `auto | steer | queue`. Without it the
request and the result are unchanged. `steer` and `queue` need T3 V2; on
protocol 1 the turn is refused before T3 (`steer_unsupported` /
`queue_unsupported`). A steer T3 definitively refuses never adds the message (a
runtime-mode prerequisite sent just before it may already be set). Codes, and
with `refusalCodes: "v1"` the refusal code:

| T3's reason | Error code | Refusal code | What Jack does |
|---|---|---|---|
| the target run is completed, failed, interrupted, cancelled or rolled back | `turn_already_finished` | `talk.turn_already_finished` | send it as a new message |
| the run is preparing, starting, waiting on an approval, stopping, or has no running provider turn or session | `steer_not_ready` | `talk.steer_not_ready` | send it as a queued message |
| any other refusal (commands, `/compact`, a model switch the lab refuses) | `steer_unsupported` | `talk.steer_unsupported` | send it as a queued message |
| protocol 1 T3 | `steer_unsupported` / `queue_unsupported` | `talk.delivery_intent_unsupported` | send it as a normal message |
| Jack tools on a busy thread, any lab but Antigravity | (none) | `talk.still_answering` | hold it in Jack's own queue until the turn ends |

The last row is the existing tools rule: Jack tool tokens change every turn, so
those labs restart an idle session before the turn and never cut a running one.
Skipping that would let a turn T3 turns into a queued or new run use the
previous turn's token. Antigravity rotates tokens in Tentacles' proxy, so its
steers go through; a busy Antigravity thread gets no warm-up turn.

T3 itself may still place a steer as a queued run (the lab cannot steer), as a
new turn (the thread is idle), or as an interrupt and restart of the active
attempt (a changed model or a lab that steers only that way). A request that
names an intent gets `delivery: {requested, accepted, deliveredAs, turnId,
activeRunId}`: `turn` and `queue` have their own run (`turnId`), `steer` joined
the active run (`turnId` = `activeRunId`, track that run, not a new one),
`pending` is accepted but not placed yet, or the ack read failed (the message
is in T3 either way). Ids that `turn-result` would refuse are null.

`turn-result` for a steered message adds `deliveredAs: "steer"` and the host
run's `turnId`. It reports the host run's final outcome only once the steer is
proven part of it: the provider read it, and the host run ended at least 15 s
earlier with no run of the message's own. T3 re-sends a steer the provider never
took as the same `messageId` in a run of its own; from then on that run is the
answer. Until then the state is `pending`; a steer that Stop dropped unread is
`cancelled`.

**`interrupt` `waitMs`**: optional, capped at 5000. It bounds the wait for the
cancellation after the Stop is dispatched (the checks before it still take up to
about 4 s plus 14 s) and adds `cancellation` to the envelope:
`confirmed_cancelled` (status `cancelled`), `already_idle` (status
`already_terminal`: the target turn has ended; queued runs behind it start at
once), or `interrupt_requested_unconfirmed` (Stop sent, not confirmed in time).
Any other result has `cancellation: null`, which can still hide a sent Stop
whose reply was lost. Only `confirmed_cancelled` and `already_idle` make an
Interrupt & Send replacement turn safe. A replay of a `requestId` answers in the
shape of the retry (with `cancellation` only when it sends `waitMs`). A Stop for
a steered message is `target_mismatch` and sends nothing: the run it joined
belongs to another receipt, which Jack stops with its own tuple.

## Full live model catalog

The existing read-only `doctor-status` RPC with empty params reads full doctor
output on each request. Its `labs[].models` contains every validated live model
ID; additive `labs[].modelCatalog` entries contain `{id, displayName, options}`.
Each option is a closed projection of T3's `capabilities.optionDescriptors`:
`{id,label,type,currentValue?,options?:[{id,label,isDefault?}]}`. Select values
and boolean values remain distinct. Descriptions, prompt-injection hints,
authentication fields and arbitrary upstream additions are excluded. A live
model's `isDefault` marker takes precedence over the legacy lab default.

On every pairing `ping`, Tentacles also starts a background full doctor refresh.
Concurrent probes share only an in-flight read; completed catalogs are never
reused as pair-time snapshots. The ordinary `pong` remains unchanged and is
sent immediately, including when a lab read fails or is slow. Jack can request
`doctor-status` on picker open and its visible Refresh without new RPC methods,
protocol messages, local runtime settings changes, or inbound listeners.

`effort` is the exact accepted command option (or null for no knob); it is not
a new claim of provider-native effort attestation. Conflicting effort options
are refused. The authenticated pair transport binds the computer identity.

A start receipt alone is not proof of a new dispatch or completion. Continuing
with an already projected message id does not launch another turn; clients must
reconcile its exact command id and compare returned model/effort with the frozen
route. A changed command id or requested model cannot turn an older response
into proof: unknown correlation or mismatched accepted selection blocks use.


## Paired Local Talk workspace isolation (KRA-6259, KRA-10939, KRA-10940)

A paired server can reach only:
- Prepared Bot workspaces under this computer's own `<home>/.jack-local-scratch/jack-talk/<tenant>/<agent>` (two 32-character lowercase hex IDs) or `<home>/.jack-local-scratch/seats/<owner-digest>/agents/<bot-id>` (64-character lowercase hex digest and UUID).
- Folders explicitly listed on this computer's owner-configured local allowlist via repeatable `tentacles pair --allow-workspace <dir>` or `TENTACLES_ALLOWED_WORKSPACES` (`allowedWorkspaces`, empty by default and never supplied by RPC parameters).

A paired server cannot reach the owner's home directory, `/tmp`, or any other T3 project or thread outside that scope:
- Remote `originate` and `continue` refuse any out-of-scope workspace or thread before anything reaches T3, with refusal code `talk.workspace_outside_bot_root` (mapped over the relay to `computer.unavailable`, plus `data.refusal` when the caller opts into `refusalCodes: "v1"`).
- Remote `seats` omits out-of-scope threads and their active turns.
- Remote `thread-events`, `thread-artifact`, `turn-result`, and `interrupt` refuse any out-of-scope or unresolvable thread with `computer.unavailable`.
- Local CLI commands (`tentacles originate`, `tentacles act`, `tentacles observe`, etc.) are unchanged.

For Bot workspaces, the root is derived from the machine's canonical user home, never from an RPC override. The home must be current-user-owned and not group/other writable; every private level is a real current-user-owned directory opened without following links and set to 0700. Malformed scopes, another machine's scratch root, files, symlinks and foreign ownership refuse before provider dispatch. Source checkout guard components remain refused. No arbitrary workspace is created.

Web, routine and Bot-DM Local turns arrive through this same outbound-pairing RPC path; none requires an earlier desktop-originated turn or renderer IPC. T3 still receives its existing project creation flag; this bounded machine-side step makes the admitted directory exist first. Pairing/Sphere authorization, native Allow/Ask and remote parameter allowlists are unchanged.

This code requires the reviewed Tentacles pairer runtime to be released on the
paired computer. A Jack API/web release alone cannot update an old machine-side
pairer. No desktop source/build/install is required by this patch, and no live
Local reply is claimed from synthetic tests.

### Additive fresh provider context (requires a supporting T3 build)

A host may advertise `capabilities.talkFreshProviderContext: "v1"` together
with an explicit `talkFreshProviderContextProviders` list. The bridge forwards
this capability only when the authenticated T3 exact-result endpoint advertises
both it and `talkTurnResult: "v1"`. Ordinary hosts and other providers retain
their existing behavior. This source addition does not imply support in an
already installed T3 build.

For a supported provider, the closed `originate` and `continue` bodies accept
`freshProviderContext: true` with an explicit `instanceId`. The bridge checks
current support before preparing the workspace or dispatching. T3 must start a
new native provider context for that command while preserving its visible
thread. Originate additionally accepts `fixedTitle: true`, which retains the
explicit title by omitting the turn's automatic title seed. Fixed title alone
requires the same capability and explicit provider. Optional flags must be
booleans; false means omitted. Changing either effective flag under an existing
origination idempotency key is refused. Omitting the flags preserves the previous
wire behavior without adding a capability probe to dispatch.

Both legacy T3 and the Orchestrator V2 adapter carry the opted-in contract.
V2 maps the flag onto `message.dispatch` through
`orchestration.dispatchMessageWithMode`, preserving the runtime-mode prerequisite
and the original command/message IDs. The client rechecks support before sending
a fresh turn. Missing, zero, unknown-version or malformed fresh capabilities
advertise no fresh fields and refuse opt-in requests before workspace changes.
In particular, T3 `0.1.0-jack.1` advertising zero keeps the default wire unchanged;
this is a capability rule, not a live compatibility claim for that build.

Only a terminal exact-result receipt may contain `freshProviderContext: true`
and `nativeContextGeneration`, and both must be present with the generation
exactly equal to the accepted `turnCommandId`. The bridge forwards these fields
from the correlated runtime result after verifying current provider support; it
never manufactures an applied receipt from the request. Pending and legacy
results omit both fields. A consumer must
require this applied receipt before treating a fresh-context operation as
complete. Visible thread reuse and native session/context reuse are separate
contracts; preserving a visible thread does not authorize resuming old native
memory.
