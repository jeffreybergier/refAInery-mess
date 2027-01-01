# refAInery MESS

Private messaging and PIM module for refAInery. The first slice is an internal,
read-only iMessage adapter. MESS can run off-Mac and invoke `imsg` via SSH on
the Mac that owns the Messages store. It doesn't open the Messages database
itself or require myMessages or a custom Mac service. That probe has no listener
or NOC endpoint and does not start a watcher or open a cache. Separately, the
Matrix service connects to NOC's internal module hub. Sending is opt-in.

## Run

Use Node.js 22.19 or newer.

```sh
npm ci
npm run check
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
{"base":"http://127.0.0.1:18008","sources":[{"provider":"example","account":"primary","protocol":"example"}]}
```

Use a dedicated account on the intended Synapse. MESS accepts every room
invitation Synapse presents to that account and lists joined rooms other than
spaces. Optional `sources` map a room's `m.bridge` protocol to a display label;
missing or ambiguous metadata yields a generic Matrix label. Labels and
metadata authors do not control joining, viewing, or plain-text sending. Joining,
opening history and syncing never send read receipts. On a verified writable
account, explicit `mess.read` posts `m.read`, `m.read.private` and `m.fully_read`
together for the selected room event. This is public; bridge forwarding depends
on the bridge. Room sync supplies `readEvent` from `m.fully_read`.

`mess.conversations` also returns `receiptRevision`, `receiptGroup` and a
`receipts` snapshot of other participants' public `m.read` positions. Each
row carries `reader`, `name`, `event` and `scope` (empty for unthreaded,
`main`, or a thread root event ID). The first sync after upgrading replaces
the old filter's cursor to establish a baseline. Receipt-only updates do not
advance `historyRevision`. Missing positions are not evidence of unread mail
or messages, and provider support varies.
Conversations expose the last observed message time as `timestamp` (Unix
milliseconds) so HELM can sort by recency. Edits, reactions, and read markers
aren't new messages. Older snapshots backfill these timestamps in bounded
history batches without losing their sync cursor.
The service stores the room index and sync cursor atomically
under `${XDG_STATE_HOME:-$HOME/.local/state}/refainery/mess`. History is fetched in
bounded pages as requested, not copied to a local archive. A bounded per-room
redaction list prevents a stale response from reviving recently withdrawn
content or artwork across a restart. The home/bridge retention policy is
separate. `REFAINERY_MESS_CONFIG_DIR` and
`REFAINERY_MESS_STATE_DIR` may point at isolated test directories.

### Sending a local still image (opt-in)

On a verified writable Matrix account (`sendUser` and `sendText: true`),
add `"sendImage": true` to the top level of the private `matrix.json` and
restart MESS when idle. It defaults to false. `sendImage` on a conversation
reflects current eligibility, not a promise that a particular bridge can
deliver attachments. No LINE packs or provider labels are required. The
room must still be joined, unencrypted and current at upload and dispatch.

Use `mess-send-image` from the sibling NOC checkout (see its README). The
client reads the file. No client-supplied path or URL is opened by MESS.
One JPEG, PNG or HEIC still up to 8 MiB is accepted per command. With the
same tools as display images below, MESS corrects orientation, strips
metadata including GPS, resizes without enlargement to a 2048-pixel long
edge and uploads JPEG or PNG, preserving PNG transparency. The output must
fit both 8 MiB and any smaller advertised Matrix limit. This is not a
byte-for-byte original file transfer. No captions or animation.

Two image operations may run concurrently, independently of other requests.
Each codec process is limited to 512 MiB pixel memory, 1.5 GiB address space,
4 CPU seconds and 5 seconds elapsed. The private `outbound-image-scratch`
directory in MESS state is disposable and cleaned on restart. Matrix config,
upload and event requests time out after 2, 15 and 4 seconds respectively;
image operation replies from Matrix are capped at 64 KiB each.

The private seven-day outbox records the original byte digest before upload
and the uploaded Matrix reference and event content before room dispatch,
not the image bytes. An interrupted upload may leave unused Matrix media but
never triggers a second upload. An interrupted event submission stays unknown
until an exact echo arrives. Do not issue a new operation to resolve uncertainty.
Only Matrix acceptance is reported. Live LINE, iMessage and MMS delivery must
be verified separately with approved recipients.

### HELM display images

`mess.media` and the media action of `mess.packs` accept the optional `rendition: "helm-v1"` for images and stickers only. Without it they return the original. The HELM queue drives preparation on first use, including unopened chats. MESS resolves and rechecks the event or pack grant on every read. Concurrent requests for one scoped source share the conversion, not the grant. A successful still is stored in private `display.sqlite` under the MESS state directory. This is a rebuildable cache, not an original archive. Stop MESS before removing it. Monitor its disk usage separately from HELM's device budgets.

On Linux install ImageMagick 7 with JPEG, PNG, WebP, GIF and libheif (HEIC/AVIF) support, and util-linux `prlimit`. The renderer uses `/usr/bin/magick` via `/usr/bin/prlimit` without a shell, limits memory, CPU, files and time, and handles only the first frame of recognized raster inputs. Tests exercise the real codecs. Output is an oriented, stripped JPEG or transparent-capable PNG up to 1024×1024. Missing tools or service failures do not spend a client image attempt. Oversized sources and invalid images report 413 and 422 respectively.

### Document reads

NOC's existing mail `read`, `thread`, `sync`, and `content` reads and chat
`history`, `event`, and `relations` reads opt in with `format=doc-v1`. V1
returns `rf-md-1` Markdown documents with explicit body availability. The
UTF-8 body cap is 2 MiB, pages are at most 64 KiB at scalar boundaries, and
serialized text responses are limited to 1 MiB. Large batches can carry
revision/size descriptors instead of inline pages. Continue at `/content`
with the exact account/mailbox/message, or `/event` with the exact
conversation/event (and `part` for a text slot), using both the expected
`revision` and byte `offset`. A changed revision returns 409; start at zero.

The read pipeline in `source/document-*.mts` uses pinned npm parsers and
serializers, with separate literal, MIME and explicit Matrix HTML policies.
Conversion does not fetch links or images. Matrix rooms, including bridged
LINE and iMessage, use the same authorized reader and preserve separate
indexed artwork. The private native iMessage adapter and cache project old
literal rows on read without changing the cache schema or checkpoint; the
cache result is marked stale. There is no new direct iMessage service route.
Synthetic contract tests load the sibling `refAInery-spec/fixtures/document-read`.

### Owned LINE sticker and emoji packs

For an existing Matrix account with `sendText: true`, `sendUser` verified by
Synapse, and the LINE protocol mapped in `sources`, add this optional object to
`matrix.json` (use the actual appservice container, port and Matrix bot ID):

```json
{"linePacks":{"container":"example-line-bridge","port":12345,"bot":"@linebot:matrix.example"}}
```

The LINE appservice must listen on **pod loopback only** with authenticated
Matrix-token provisioning enabled. Do not publish its provisioning port.
MESS also uses this verified login to identify your messages from other LINE
clients. This expects the bridge's `line_{{.}}` username template and a ghost
ID derived from the LINE login ID. Only rooms with a single LINE mapping
published by the configured bot qualify. Display names never imply ownership;
send permissions and outbox reconciliation still use the Matrix account.

MESS verifies the bot and its single LINE login, then automatically provisions
owned sticker and emoji packs one at a time, independent of any client.
It refreshes the inventory every five minutes and records progress before
attempting imports so it can reconcile private Matrix state after an interrupted
response. MESS runs bounded `podman exec` calls and never passes the Matrix
token via a command-line argument. Artwork is read only from the verified
account's invite-only Space joined by that account and the bot. Local receipts
contain Matrix state references, not image bytes. Authorized HELM clients sync
one catalog per verified account. Writable rooms advertise `artworkMode`:
`line` for the verified bridge (native sticker events and inline emoji),
`image` for other eligible chats (one sticker or emoji with no `at` and
empty text). Image messages reuse the resolved MXC media as `m.image`;
there is no client upload or re-encoding. The destination bridge determines
animation and attachment delivery. A room claiming LINE without the verified
bot gets neither mode. Import and selection never send a chat message:
sending still requires an explicit **Send**.

### Mail through Himalaya

For NOC **MESS → Mail**, add an optional mode-0600 `mail.json` in the same
private MESS configuration directory:

```json
{"executable":"/absolute/path/to/himalaya","config":"/absolute/path/to/himalaya/config.toml"}
```

Use a Himalaya build with the v2 JSON CLI (`account list`, `envelope list`,
`message read`, `message compose`, `message reply`, and `pimdir thread`;
verified with v2.2.1). MESS discovers all accounts and mailboxes from that config;
there is no allowlist, and no mail is copied into Matrix or a MESS database.
It prefers `pimdir` when available and supports thread lookup and queueing on
that backend. Other accounts are discoverable and browsable via the CLI but
read-only in MESS. Missing or invalid mail configuration does not stop Matrix.

When renaming a Himalaya account, set `"accountIds":{"New name":"old-id"}` in `mail.json` and restart MESS. Keys are exact CLI names; values retain the existing wire `name` for links, drafts and cached placements. The catalog supplies the current CLI name as `displayName` when different. Never reuse an ID for another account. Ambiguous IDs fail discovery rather than choosing a target.

HELM uses the authenticated `GET /api/mess/mail/sync` projection for pimdir accounts. The optional `sync` field in `mail.json` defaults to `{"metadataMonths":null,"bodyMonths":24}`. `null` means all available mirrored history; integers 1–1200 are rolling UTC calendar months, and the body window cannot exceed the metadata window. For example, set `"sync":{"metadataMonths":24,"bodyMonths":6}` and restart MESS for the shorter policy. This never extends Neverest's coverage or triggers provider synchronization.

A catalog request coalesces a complete Himalaya CLI envelope scan (cached in
memory for two minutes). Send one of `since` (manifest revision), `page`
(100-envelope page key), or `bodies` (up to 16 comma-separated scoped refs),
alongside the optional document format. Only a complete scan replaces the
manifest, capped at 250,000 placements. Each doc-v1 folder includes `unread`,
the number of unseen placements in the complete mirror, including pages outside
the metadata window. It is not an estimate from downloaded pages or a claim
about mail the provider has not mirrored. V1 uses separate, profile-tagged refs;
clients can keep old metadata and compare new pages without resetting state.
Refs include available envelope freshness evidence. Because a stable envelope
is not proof of a stable body, V1 manifest replies (including `unchanged`)
may include `revalidate`: a rotating batch of up to eight current body-window
refs without a provider version hint. Clients should request those refs in
body mode even when already hydrated. An exact open always re-reads the body.
Non-pimdir accounts retain manual browsing.

Mail search still uses sender, subject or (for pimdir) indexed body text,
with history bounds and incomplete coverage when available. A reading body
prefers useful converted HTML, then literal plain text; attachments are outside
the body. No mail route returns original HTML or offers remote image loading.
Inline image descriptions are inert. Explicit incoming attachments up to 25 MiB remain
available through the existing exact-message download route. Old non-document
callers may use the legacy plain projection, but must opt in for HTML-only
mail. Draft, review and queue still handle plain text, not display Markdown.

Opening an unread message in a writable pimdir account queues a separate
mark-read change; the read itself has no side effect. MESS also offers explicit
read and flag changes, same-account moves, Archive, Trash, and Restore. Archive
and Trash require a unique matching mailbox role. Restore can suggest the
original folder when known in the current page, or the user can choose one.
There is no permanent deletion. Other backends remain read-only.

Queueing mail requires a single mailbox with the Sent role, and uses its native ID in the same operation as
`--send`. The sender is the Himalaya account's configured From address, not its
login address. Review confirms From, To, Cc, Bcc, subject, the files attached
and body. A review token is valid for at most 15 minutes in the same MESS
process and can queue only once. If the outcome is unknown after a restart or
timeout, check the Himalaya queue or Sent before starting again. Neverest still
owns delivery and sync; **Refresh view** only rereads Himalaya.

The Mail page shows a read-only **Outbox** for the selected writable pimdir
account: pending, parked and unconfirmed sends with their subject, kind,
collection, attempts and error, plus per-message refusals that stand on an
applied row. After a reviewed send, MESS reports the actual queued state and,
when the unified send receipt carries no queue handle, correlates only when
exactly one matching submit row exists at or after the send. Delivery is never
claimed from this evidence. HTML composition, aliases and sender selection,
and queue cancellation are out of scope.

Drafts are resumable in the browser for the account, mailbox and compose
context: edits persist in `localStorage` across reloads, and a restored draft
never claims to have been saved to a mailbox. New mail, replies and forwards
share the same explicit review step; a forward quotes the source body and
carries its attachments through the configured send path. Outbound attachments
are bounded (three files, 2 MiB each), validated before the review step, kept in
a private temporary directory, and deleted if review fails, the review expires,
or the send completes. Attachment bytes are never sent back to the browser in
review responses: only names and sizes appear in the preview.
Non-pimdir accounts are read-only and labeled as such; sending and threading
are visibly disabled. Alias selection or additional sending backends are out
of scope until such accounts are part of the intended daily workflow.

For a systemd-managed MESS process, configure one runtime directory so staging
is also removed when the unit stops or restarts, even if MESS is interrupted:

```ini
[Service]
RuntimeDirectory=refainery-mess
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=no
```

MESS uses the systemd-provided `RUNTIME_DIRECTORY` for staging. When running
standalone without it, MESS uses the OS temporary directory; an abrupt exit can
leave staging files there.

### Text sending (opt-in)

Set `sendUser` in `matrix.json` to the exact Matrix user associated with
`matrix.token` and set the top-level `"sendText": true` to enable plain-text
sending. Old per-source send options do not enable sending. MESS submits to
exactly the selected joined room; Synapse checks permission to send to it.
Encrypted Matrix rooms remain read-only. The NOC composer preserves Unicode
plain text up to 3,000 UTF-8 bytes and sends only after an explicit action.

The private `matrix-outbox.sqlite` records intent before sending. Operation IDs
have a seven-day lifetime; expired IDs are rejected and expired rows are pruned
on new sends. An ambiguous dispatch is not automatically retried. The sender
reports Matrix acceptance, not bridge acceptance, delivery, or a read receipt.
For isolated end-to-end verification,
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
before enabling live writes. LINE remains future MESS work. For the implemented
portion of email (RF-SYS-067), see Mail through Himalaya above. Contact cards, calendars, and personal photo management belong to BUNK;
see `refAInery-spec/requirements/bunk-system.sdoc`. Images attached to email
or chat remain in MESS.
