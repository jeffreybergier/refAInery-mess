# refAInery MESS

Private messaging and PIM module for refAInery. The first slice is an internal,
read-only iMessage adapter. MESS can run off-Mac and invoke `imsg` via SSH on
the Mac that owns the Messages store. It doesn't open the Messages database
itself or require myMessages or a custom Mac service. That probe has no listener
or NOC endpoint and does not start a watcher or open a cache. Separately, the
read-only Matrix service connects to NOC's internal module hub.

## Run

Use Node.js 22.19 or newer.

```sh
npm ci
npm test
```

### Matrix reader

Run `node source/main.mjs` to connect MESS to NOC's private, authenticated module
hub. The hub requires a distinct `mess` module key; no inter-module route grants
are needed for NOC to read MESS. The default port is `8001`, overrideable with
`REFAINERY_NOC_MODULE_PORT`.

Under `${XDG_CONFIG_HOME:-$HOME/.config}/refainery/mess`, create a mode-0700
configuration directory with three mode-0600 files: `module.key` (the hub key),
`matrix.token` (the non-admin Matrix client token), and `matrix.json`:

```json
{"base":"http://127.0.0.1:18008","sources":[{"provider":"example","account":"primary","sender":"@examplebot:matrix.internal","protocol":"example"}]}
```

`sender` and `protocol` identify a trusted source's `m.bridge` events; do not
infer these from room names. A source may also set `invitePrefix` if its
homeserver registration authoritatively reserves that user-ID prefix for the
bridge. MESS accepts room invitations from those configured bridge identities.
For bridges that publish `m.bridge` as a puppet, set `acceptPuppetBridgeEvents`
to `true` on the source. MESS requires the event sender to be in the reserved
`invitePrefix` on the bot's homeserver, the metadata's `bridgebot` to match
`sender`, and the protocol to match. Puppet-attributed rooms are read-only by
default. MESS does not send read receipts.
Limit the reader to the intended
homeserver/account. The service stores the room index and sync cursor atomically
under `${XDG_STATE_HOME:-$HOME/.local/state}/refainery/mess`. History is fetched in
bounded pages as requested, not copied to a local archive. The home/bridge
retention policy is separate. `REFAINERY_MESS_CONFIG_DIR` and
`REFAINERY_MESS_STATE_DIR` may point at isolated test directories.

### Text sending (opt-in)

After verifying a source, set `sendUser` in `matrix.json` to the exact Matrix
user associated with `matrix.token`, and add `"sendText": true` only to the
verified source. MESS checks the token identity, current room attribution and
known Matrix send permissions. Encrypted Matrix rooms remain read-only. Without
these opt-ins nothing is sent. The NOC composer preserves Unicode plain text
up to 3,000 UTF-8 bytes and sends only after an explicit action. For a verified
bridge whose unencrypted puppet-owned rooms send status events as the room's
puppet, also set `sendPuppetText: true` on that source. Only that room's exact
puppet can advance its operation with a bridge acknowledgement.

The private `matrix-outbox.sqlite` records intent before sending. Operation IDs
have a seven-day lifetime; expired IDs are rejected and expired rows are pruned
on new sends. An ambiguous dispatch is not automatically retried. Matrix event
creation and a reliably correlated bridge acknowledgement are separate statuses;
when supported, configure the bridge to emit message status events. Neither is a
claim that the recipient read the message. For isolated end-to-end verification,
run `node --test scripts/test-mess-send.mjs` from the umbrella checkout after
bootstrapping the submodules. The fixture contacts no live provider.

From the MESS host, set `MESS_IMSG_SSH_HOST` to a trusted hostname or alias
from that host's SSH configuration. For example:

```sh
MESS_IMSG_SSH_HOST=messages-mac node source/probe-imessage.mjs
```

SSH uses noninteractive authentication and requires an already verified host
key. The Mac only needs its existing SSH access and `imsg`. Set `MESS_IMSG_BIN`
if its absolute path on the Mac differs from `/opt/homebrew/bin/imsg`. With no
SSH host configured, the probe can also run `imsg` locally on macOS.

The probe reads a bounded sample of recent chats and at most one history row from
an iMessage chat. It prints only status codes, not private records, paths, or
provider diagnostics. If no sampled chat is identified as iMessage, history
remains unverified. A successful read says nothing about whether watches, sends,
or reactions work. Failures are reported without making any security changes.

### SSH probe verification

The SSH probe verified chat and history reads with `imsg` 0.17.0. That verifies
only the account and launch context used for the test; rerun the probe as the
actual MESS service user before enabling live ingestion. There is no persisted
MESS service configuration yet; the SSH alias is supplied by the operator, not
hardcoded or selected by chezmoi.

An earlier local `launchd` probe returned `access-denied` on the same Mac. Its
example and installation (`~/Library/LaunchAgents/com.refainery.mess-imessage-probe.plist`)
are prior evidence, not dependencies of the SSH path. No macOS security settings
were changed.

### Fixture-backed cache and reconciliation

`source/cache.mjs` stores one Messages source per SQLite file, in an
operator-owned private directory. It retains the newest 1,000 rows by message
creation time by default (hard cap 2,000; maximum 64 KiB normalized payload per
row). Retraction markers count towards that limit and carry no text or attachment
metadata. No attachment originals are cached. The internal list and literal
text search work without the provider; a miss only means there was no match in
the retained window. Last history and event import times are reported separately
from coverage; they are not live provider health checks.

Event batches commit together with the provider's new-row cursor. The caller
must supply an ordered, contiguous stream prefix and stop on decode failure.
History imports leave that cursor alone. Overlap updates retained rows, and a
message missing from a limited history result is not treated as deleted. After
a disconnect, refresh history windows to recover edits and retractions: the
new-row cursor alone can't replay them. Reactions are not decoded in this slice.
If continuity after a Messages database replacement or restore is uncertain,
start with a new cache directory and source generation. The cache rejects a
changed generation and collisions with retained GUIDs, but cannot automatically
prove database continuity.

## Scope against the spec

The system requirements are in `refAInery-spec/requirements/mess-system.sdoc`
in the umbrella checkout. This is component-level evidence only:

| Requirement | First slice | Still needed |
| --- | --- | --- |
| RF-SYS-059/060 | Source-scoped native chat/message IDs; account hints when supplied; independent read probe statuses | Verified account mappings, multi-provider isolation, per-account/action capabilities, exact outbound routing |
| RF-SYS-061 | Unicode text and image/sticker metadata without attachment bytes or paths | Full content model (including mixed inline ordering) and write support |
| RF-SYS-064 | Fixture-backed history reconciliation, atomic event/checkpoint commits, generation and retained GUID guards | Live stream and reconnect orchestration, source-continuity proof, reactions, NOC sync |
| RF-SYS-065 | Bounded SQLite cache with offline browse and search | Live population and on-demand older records or authorized attachment reads |
| RF-SYS-066 | Synthetic fixtures and successful chat/history probe via SSH directly to the Mac running `imsg`; earlier local `launchd` probe reported denial | Verify the deployed MESS service’s SSH context and any future write capability separately |
| RF-SYS-070 | No client-facing interface or private data in probe output | NOC integration and PAT authorization tests before exposure |

The adapter reads one operator-identified Messages store per instance. The
`source` label isn't an Apple ID, source-continuity proof, or security boundary.
Conversation objects are local to their reader, not public API inputs. Chat
filtering uses the reported chat service; history is not evidence of the
transport used for every individual message. Attachment IDs are opaque references,
not authorization tokens, and cannot be redeemed for bytes. The fixtures follow
the [`imsg` CLI JSON contract](https://imsg.sh/json.html); they are not copies of
live Messages records.

Next: verify SSH reads from the deployed MESS service and connect the live
stream. Keep any cache private until NOC's PAT-protected path exists. Reactions
and sending need exact routing and durable outbound tracking (RF-SYS-062/063)
before enabling live writes. LINE and email (RF-SYS-067) remain future MESS
work. Contact cards, calendars, and personal photo management belong to BUNK;
see `refAInery-spec/requirements/bunk-system.sdoc`. Images attached to email
or chat remain in MESS.
