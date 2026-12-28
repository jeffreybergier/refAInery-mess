import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const fixture = name => JSON.parse(readFileSync(new URL(`../../refAInery-spec/fixtures/document-read/${name}.json`, import.meta.url)));
const sources = fixture('sources'), wire = fixture('wire');

// @relation(RF-SW-TEST-MESS-DOC-001, scope=line, role=Test)
test('MIME selection distinguishes alternatives, empty, attachment-only and missing', async () => {
  const { selectMail } = await import('../source/mail-document.mjs');
  for (const { row, state, expectedPlainQuote } of sources.mail) {
    if (!row) continue;
    const selected = selectMail(row);
    assert.equal(selected.document.state, state ?? 'ready');
    if (expectedPlainQuote !== undefined) assert.equal(selected.quote, expectedPlainQuote);
    assert.ok(!selected.document.markdown?.includes('Do not duplicate'));
  }
  assert.equal(selectMail({html: '<script>hidden</script>'}).document.state, 'unavailable');
  assert.deepEqual(selectMail({html: '<p> </p>'}).document, wire.documents.empty);
  assert.equal(selectMail({html: '<p> </p>',text:'plain fallback'}).document.markdown,'plain fallback');
  assert.equal(selectMail(null).document.state, 'unavailable');
});

// @relation(RF-SW-TEST-MESS-DOC-003, RF-SW-TEST-DOC-004, scope=line, role=Test)
test('conversion keeps hard breaks, nested history, tables and exact fenced code', async () => {
  const { convertHtml } = await import('../source/document-html.mts');
  const { markdown, quote } = convertHtml(sources.html.newsletter.input);
  assert.match(markdown, /> Prior reply/);
  assert.match(markdown, /\|\s*Tea\s*\|\s*500\s*\|/);
  assert.match(markdown, /One(?: {2}|\\)\nTwo/);
  assert.ok(markdown.includes(sources.html.newsletter.expect.preformatted));
  assert.ok(quote.includes('Tea\t500'));
  const complex = convertHtml(sources.html.complexTable.input).quote;
  assert.match(complex, /Price[^\n]+Net[^\n]+500/);
  assert.match(complex, /Price[^\n]+Gross[^\n]+550/);
  assert.match(convertHtml(sources.html.malformed.input).quote, /Malformed & valid\nNext bold/);
});

// @relation(RF-SW-TEST-MESS-DOC-004, RF-SW-TEST-DOC-005, scope=line, role=Test)
test('parsed source policy strips active content, tracking and resource targets without I/O', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network request'));
  const { convertHtml } = await import('../source/document-html.mts');
  const { markdown } = convertHtml(sources.html.inert.input + '<a href="https://user@example.invalid/no">user</a><a href="jav&#x61;script:noop">js</a><p>https://example.invalid/bare</p>');
  for (const value of sources.html.inert.expect.orderedText) assert.ok(markdown.includes(value));
  assert.doesNotMatch(markdown, /NOT VISIBLE|background|file:|cid:|remote['"]|user@example|script:|https:\/\//);
  assert.equal(convertHtml('<div>'.repeat(200) + 'deep').state, 'unavailable');
});

// @relation(RF-SW-TEST-MESS-DOC-005, scope=line, role=Test)
test('literal punctuation, breaks and Unicode match the exact profile fixture', async () => {
  const { literal } = await import('../source/document-text.mts');
  const { documentPage } = await import('../source/document-wire.mjs');
  assert.deepEqual(documentPage(literal(sources.literal.input)), sources.literal.exactDocument);
  assert.deepEqual(documentPage(''), wire.documents.empty);
  assert.equal(literal('  a \n\n\n\tx\u0000\ud800'), '```\n  a \n\n\n\tx��\n```');
});

// @relation(RF-SW-TEST-DOC-007, scope=line, role=Test)
test('transfer fixtures reassemble exactly with scalar alignment, revision checks and size limits', async () => {
  const { documentPage, selectors } = await import('../source/document-wire.mjs');
  const [split, exact, over] = fixture('transfer').recipes;
  const expand = ({prefix='', repeatAscii, separator='', tail='', repeatTail=1}) =>
    prefix + repeatAscii.unit.repeat(repeatAscii.count) + separator + tail.repeat(repeatTail);
  const input = expand(split), first = documentPage(input);
  assert.equal(first.nextOffset, split.expect.firstNextOffset);
  assert.ok(first.bytes > split.expect.bytesGreaterThan);
  const next = selectors({format:'doc-v1', revision:first.revision, offset:String(first.nextOffset)}, ['revision','offset']);
  assert.ok(documentPage(input, next).markdown.startsWith(split.expect.firstCharacterOfSecondPage));
  assert.throws(() => documentPage(input, {...next, offset:split.expect.badOffset}), {status:split.expect.badOffsetStatus});
  assert.throws(() => documentPage(input + 'x', next), {status:409});
  assert.throws(() => selectors({format:'doc-v1', offset:'0'}, ['offset']), {status:400});
  function assemble(body, page) {
    const chunks = [];
    for (;;) {
      chunks.push(page.markdown);
      if (page.nextOffset === null) return chunks;
      page = documentPage(body,{revision:page.revision, offset:page.nextOffset});
    }
  }
  assert.equal(assemble(input,first).join(''),input);
  const capped = expand(exact);
  assert.equal(assemble(capped,documentPage(capped)).length,exact.expect.pageCount);
  assert.deepEqual(documentPage(expand(over)),wire.documents.oversized);
});

// @relation(RF-SW-TEST-MESS-DOC-006, scope=line, role=Test)
test('rich reply keeps repeated artwork in addressable slots and redaction clears them', async () => {
  const { project, mediaInfo } = await import('../source/rich-matrix.mjs');
  const event = { ...sources.chat.matrixEvent, origin_server_ts: 42 };
  const result = project(event, undefined, {format:'doc-v1'});
  const present = wire.exchanges.chat.present;
  for (const key of ['text', 'replyTo', 'document', 'parts']) assert.deepEqual(result[key], present[key]);
  assert.deepEqual(mediaInfo(event, 1).ref, mediaInfo(event, 2).ref);
  const removed = project({...event,unsigned:{redacted_because:{}}}, undefined, {format:'doc-v1'});
  assert.deepEqual(removed.document, wire.exchanges.chat.redaction.document);
  assert.deepEqual(removed.parts, []);
  const invalid = structuredClone(event);
  invalid.content['m.relates_to']['m.in_reply_to'].event_id = 'invalid';
  assert.match(project(invalid, undefined, {format:'doc-v1'}).document.markdown, /Previous/);
});
