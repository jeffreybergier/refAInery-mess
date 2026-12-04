# refAInery MESS

Private messaging and PIM module for refAInery. The first slice is an internal,
read-only iMessage adapter. It shells out directly to `imsg` on the Mac that
owns the Messages store, without opening the Messages database itself or
requiring myMessages. There is no listener or NOC endpoint. The bounded local
cache and event reconciliation are exercised with fixtures only; the deployed
probe does not start a watcher or open a cache.

## Run

Use Node.js 22.19 or newer. No npm dependencies are required.

```sh
npm test
```

On the Mac, run this **from the same launch context as the intended MESS service**
(same user, executable, and permissions). Running from a terminal or SSH alone
only verifies that context. Set `MESS_IMSG_BIN` to the operator-trusted absolute
path to the installed `imsg` if it differs from the default below:

```sh
MESS_IMSG_BIN=/opt/homebrew/bin/imsg node source/probe-imessage.mjs
```

The probe reads a bounded sample of recent chats and at most one history row from
an iMessage chat. It prints only status codes, not private records, paths, or
provider diagnostics. If no sampled chat is identified as iMessage, history
remains unverified. A successful read says nothing about whether watches, sends,
or reactions work. Failures are reported without making any security changes.

### Local probe deployment

Machine choice is deployment, not application config or chezmoi. The probe job
is installed on the Messages Mac under `~/Library/LaunchAgents/` as
`com.refainery.mess-imessage-probe.plist`, using the user's GUI `launchd` domain.
`examples/launchd/` contains the template: the deployed `__MESS_DIR__` is
`~/Library/Application Support/refAInery/mess` (expanded to an absolute path).
Only the reader and probe are installed there. The job runs once on load and
writes status codes to the private `probe-status.jsonl` in that directory.

The deployed job was exercised with `imsg` 0.17.0. Chat listing returned
`authorization-required` / `access-denied`; history, live watch and all write
actions remain unverified. No macOS security settings were changed. Rerun the
installed probe from the Messages Mac with:

```sh
launchctl kickstart "gui/$(id -u)/com.refainery.mess-imessage-probe"
```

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
| RF-SYS-066 | Synthetic fixture coverage; probe invoked `imsg` from the Mac's `launchd` job and reported denied access | Successful read from that service context; verify any future write capability separately |
| RF-SYS-070 | No client-facing interface or private data in probe output | NOC integration and PAT authorization tests before exposure |

The adapter reads one operator-identified local Messages store per instance. The
`source` label isn't an Apple ID, source-continuity proof, or security boundary.
Conversation objects are local to their reader, not public API inputs. Chat
filtering uses the reported chat service; history is not evidence of the
transport used for every individual message. Attachment IDs are opaque references,
not authorization tokens, and cannot be redeemed for bytes. The fixtures follow
the [`imsg` CLI JSON contract](https://imsg.sh/json.html); they are not copies of
live Messages records.

Next: get a successful read from the authorized Mac service context before
connecting the live stream. Keep any cache private until NOC's PAT-protected
path exists. Reactions and sending need exact routing and durable outbound
tracking (RF-SYS-062/063) before enabling live writes. LINE and the mail,
contacts, and calendar adapters (RF-SYS-067–069) remain separate work.
