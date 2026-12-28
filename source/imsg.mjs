import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { bounded, docFormat, documentPage, plainDocument, preview, selectors } from './document-wire.mjs';

const exec = promisify(execFile);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const string = value => typeof value === 'string';
const nonempty = value => string(value) && value.length > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class ImsgError extends Error {
  constructor(code) {
    super(code); // Never forward the child's error, stderr, or raw stdout.
    this.name = 'ImsgError';
    this.code = code;
  }
}

function invalidOutput() {
  throw new ImsgError('invalid-output');
}

// OpenSSH hands the remote command to a shell, even with execFile locally.
// Quote each remote argument, not just the executable path.
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

async function readRows({ binary, sshHost, sshBinary }, args, limit) {
  const imsgArgs = [...args, '--limit', String(limit), '--json'];
  const argv = sshHost ? [
    '-n', '-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=5', '--', sshHost,
    [binary, ...imsgArgs].map(shellQuote).join(' '),
  ] : imsgArgs;
  let stdout;
  try {
    ({ stdout } = await exec(sshHost ? sshBinary : binary, argv, {
      encoding: 'utf8', timeout: sshHost ? 12000 : 5000,
      maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL',
    }));
  } catch (error) {
    if (error.code === 'ENOENT') throw new ImsgError(sshHost ? 'ssh-binary-not-found' : 'binary-not-found');
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new ImsgError('output-limit');
    if (error.killed) throw new ImsgError('read-timeout');
    if (sshHost && error.code === 255) throw new ImsgError('ssh-unavailable');
    if (sshHost && error.code === 127) throw new ImsgError('binary-not-found');
    if (/operation not permitted|permission denied|authorization denied/i.test(error.stderr ?? '')) {
      throw new ImsgError('access-denied');
    }
    if (/unable to open database file/i.test(error.stderr ?? '')) {
      throw new ImsgError('database-unavailable');
    }
    throw new ImsgError('read-failed');
  }

  const lines = stdout.split(/\r?\n/u).filter(line => line.trim() !== '');
  if (lines.length > limit) invalidOutput();
  return lines.map(line => {
    let row;
    try { row = JSON.parse(line); } catch { invalidOutput(); }
    if (!record(row)) invalidOutput();
    return row;
  });
}

function checkLimit(limit) {
  if (!positiveId(limit) || limit > 100) throw new ImsgError('invalid-limit');
}

// @relation(RF-SW-MESS-DOC-005, scope=line, role=Implementation)
export function imessageDocuments(records, format, stale = false) {
  if (selectors({format}).format !== docFormat) return records;
  const messages = records.map(row => row.unsentAt ? {...row, text:'[Removed message]', attachments:[],
    document:documentPage('[Removed message]')} : {...row, text:preview(row.text),
    ...(stale && {stale:true}), document:documentPage(plainDocument(row.text))});
  return bounded(messages, messages);
}

// Internal only: source is an operator-chosen label for one local Messages store,
// not an assertion that a particular Apple ID owns every record in it.
export function createImsgReader({ source, binary = '/opt/homebrew/bin/imsg', sshHost, sshBinary = '/usr/bin/ssh' }) {
  const absolutePath = value => string(value) && isAbsolute(value) && !value.includes('\0');
  if (!nonempty(source) || !absolutePath(binary) || (sshHost !== undefined &&
      (!string(sshHost) || !/^[a-z0-9_][a-z0-9_.-]{0,252}$/i.test(sshHost) || !absolutePath(sshBinary)))) {
    throw new ImsgError('invalid-configuration');
  }
  const connection = { binary, sshHost, sshBinary };
  const conversations = new WeakSet();

  async function listConversations({ limit = 20 } = {}) {
    checkLimit(limit);
    const rows = await readRows(connection, ['chats'], limit);
    const result = [];
    for (const row of rows) {
      if (!positiveId(row.id) || !nonempty(row.service)) invalidOutput();
      if (row.service.toLowerCase() !== 'imessage') continue;
      if (!nonempty(row.identifier)) invalidOutput();
      const conversation = Object.freeze({
        provider: 'imessage', source, nativeId: row.id,
        nativeGuid: nonempty(row.guid) ? row.guid : null,
        nativeAccountId: nonempty(row.account_id) ? row.account_id : null,
        identifier: row.identifier,
        name: nonempty(row.name) ? row.name : row.identifier,
        participants: Object.freeze(Array.isArray(row.participants) ? row.participants.filter(nonempty) : []),
      });
      conversations.add(conversation);
      result.push(conversation);
    }
    return result;
  }

  function checkConversation(conversation) {
    if (!conversations.has(conversation)) throw new ImsgError('unknown-conversation');
  }

  function normalizeMessage(conversation, row) {
    if (!record(row) || !positiveId(row.id) || !positiveId(row.chat_id) || !nonempty(row.created_at) ||
        typeof row.is_from_me !== 'boolean' || !string(row.text) || !Array.isArray(row.attachments)) {
      invalidOutput();
    }
    if (row.chat_id !== conversation.nativeId ||
        (nonempty(row.chat_guid) && conversation.nativeGuid && row.chat_guid !== conversation.nativeGuid) ||
        (nonempty(row.chat_identifier) && row.chat_identifier !== conversation.identifier) ||
        (nonempty(row.service) && row.service.toLowerCase() !== 'imessage')) {
      throw new ImsgError('conversation-mismatch');
    }
    const nativeGuid = nonempty(row.guid) ? row.guid : null;
    return {
      conversation, nativeId: row.id, nativeGuid,
      sender: nonempty(row.sender) ? row.sender : null,
      destinationCallerId: nonempty(row.destination_caller_id) ? row.destination_caller_id : null,
      fromMe: row.is_from_me, createdAt: row.created_at, text: row.text,
      replyToGuid: nonempty(row.reply_to_guid) ? row.reply_to_guid : null,
      editedAt: nonempty(row.edited_at) ? row.edited_at : null,
      unsentAt: nonempty(row.unsent_at) ? row.unsent_at : null,
      attachments: row.attachments.map((attachment, index) => {
        if (!record(attachment)) invalidOutput();
        const mimeType = nonempty(attachment.mime_type) ? attachment.mime_type : null;
        return {
          id: createHash('sha256').update(JSON.stringify([
            source, conversation.nativeId, conversation.nativeGuid, row.id, nativeGuid, index,
          ])).digest('hex'),
          kind: attachment.is_sticker === true ? 'sticker' : mimeType?.startsWith('image/') ? 'image' : 'attachment',
          mimeType,
          bytes: attachment.missing === true ? 'missing' : 'not-exposed',
        };
      }),
    };
  }

  async function readHistory(conversation, { limit = 20, format } = {}) {
    checkLimit(limit);
    checkConversation(conversation);
    selectors({format});
    const rows = await readRows(connection, ['history', '--chat-id', String(conversation.nativeId)], limit);
    return imessageDocuments(rows.map(row => normalizeMessage(conversation, row)), format);
  }

  // Decoder only: the service does not launch a watcher yet. Unknown events
  // fail closed rather than being mistaken for new rows that advance a cursor.
  function decodeWatchLine(conversation, line) {
    checkConversation(conversation);
    if (!string(line) || Buffer.byteLength(line) > 4 * 1024 * 1024) invalidOutput();
    let row;
    try { row = JSON.parse(line); } catch { invalidOutput(); }
    if (!record(row) || row.is_reaction ||
        (row.type !== undefined && row.type !== 'edited' && row.type !== 'unsent') ||
        (row.type === 'edited' && !nonempty(row.edited_at)) ||
        (row.type === 'unsent' && !nonempty(row.unsent_at))) invalidOutput();
    return { kind: row.type ?? 'insert', message: normalizeMessage(conversation, row) };
  }

  return Object.freeze({ listConversations, readHistory, decodeWatchLine });
}

export async function probeImsg({ binary, sshHost, sshBinary, platform = process.platform } = {}) {
  const capabilities = { history: 'unverified', watch: 'unverified', send: 'unverified', react: 'unverified' };
  if (sshHost === undefined && platform !== 'darwin') {
    return { ...capabilities, chats: 'unavailable', reason: 'requires-macos' };
  }
  const status = { ...capabilities, chats: 'unverified' };
  let operation = 'chats';
  try {
    const reader = createImsgReader({ source: 'probe', binary, sshHost, sshBinary });
    const [conversation] = await reader.listConversations();
    status.chats = 'available';
    if (!conversation) return { ...status, reason: 'no-imessage-chat-in-sample' };
    operation = 'history';
    await reader.readHistory(conversation, { limit: 1 });
    return { ...status, history: 'available' };
  } catch (error) {
    if (!(error instanceof ImsgError)) throw error;
    status[operation] = error.code === 'access-denied' ? 'authorization-required' : 'unavailable';
    return { ...status, reason: error.code };
  }
}
