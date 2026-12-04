# refAInery MESS

Private messaging and PIM module for refAInery. The first slice is an internal,
read-only iMessage adapter. It shells out directly to `imsg` on the Mac that
owns the Messages store, without opening the Messages database itself or
requiring myMessages. There is no listener, NOC endpoint, or persistent cache.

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
or reactions work. Failures are reported without making any security changes;
macOS service-context access is not yet verified.

## Scope against the spec

The system requirements are in `refAInery-spec/requirements/mess-system.sdoc`
in the umbrella checkout. This is component-level evidence only:

| Requirement | First slice | Still needed |
| --- | --- | --- |
| RF-SYS-059/060 | Source-scoped native chat/message IDs; account hints when supplied; independent read probe statuses | Verified account mappings, multi-provider isolation, per-account/action capabilities, exact outbound routing |
| RF-SYS-061 | Unicode text and image/sticker metadata without attachment bytes or paths | Full content model (including mixed inline ordering) and write support |
| RF-SYS-064 | Bounded history reads preserve edit and unsend markers when surfaced by `imsg` | Event ingestion, transactional checkpoints, source-replacement detection, reconciliation, NOC sync |
| RF-SYS-066 | Direct, read-only `imsg` executable integration covered by synthetic fixtures | Test the installed `imsg` version from the actual macOS service; verify any future write capability separately |
| RF-SYS-070 | No client-facing interface or private data in probe output | NOC integration and PAT authorization tests before exposure |

The adapter reads one operator-identified local Messages store per instance. The
`source` label isn't an Apple ID, source-continuity proof, or security boundary.
Conversation objects are local to their reader, not public API inputs. Chat
filtering uses the reported chat service; history is not evidence of the
transport used for every individual message. Attachment IDs are opaque references,
not authorization tokens, and cannot be redeemed for bytes. The fixtures follow
the [`imsg` CLI JSON contract](https://imsg.sh/json.html); they are not copies of
live Messages records. No `imsg` version has been validated on the target yet.

Next: verify the read-only probe from the intended macOS service, then build
fixture-backed event ingestion and a bounded, durable cache (RF-SYS-064/065).
Keep that cache private until NOC's PAT-protected path exists. Reactions and
sending need exact routing and durable outbound tracking (RF-SYS-062/063)
before enabling live writes. LINE and the mail, contacts, and calendar adapters
(RF-SYS-067–069) remain separate work.
