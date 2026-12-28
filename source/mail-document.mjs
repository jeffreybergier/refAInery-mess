import { convertHtml } from './document-html.mts';
import { canonical, literal, maxDocumentBytes } from './document-text.mts';
import { documentPage, nonReady } from './document-wire.mjs';

// Himalaya's structured read distinguishes MIME body alternatives from leaf
// attachment metadata. Never read part contents here, even for text files.
// @relation(RF-SW-MESS-DOC-001, scope=line, role=Implementation)
export function selectMail(row, options) {
  const result = (value, quote = '') => ({document:documentPage(value, options), quote});
  if (!row) return result(nonReady('unavailable'));
  if (row.pending === true) return result(nonReady('pending'));
  const text = typeof row.text === 'string' ? canonical(row.text) : undefined;
  const html = typeof row.html === 'string' ? row.html : undefined;
  const rich = html?.trim() && convertHtml(html);
  if (rich?.state === 'ready' && rich.markdown.trim()) return result(rich.markdown, rich.quote);
  if (rich?.state === 'oversized') return result(nonReady('oversized'));
  if (text) return result(Buffer.byteLength(text) > maxDocumentBytes ? nonReady('oversized') : literal(text), text);
  if (Array.isArray(row.parts) && row.parts.some(part => ['attachment', 'inline'].includes(part?.role))) return result(nonReady('attachment-only'));
  if (text === '' || html?.trim() === '' || rich?.state === 'ready') return result('');
  return result(nonReady('unavailable'));
}

export function missingBody(error, options) {
  if (error.status === 409) return documentPage(nonReady('pending'), options);
  if (error.status === 413) return documentPage(nonReady('oversized'), options);
  throw error;
}

export const needsHtmlQuote = row => !(typeof row?.text === 'string' && row.text.length) && typeof row?.html === 'string' && !!row.html;

// @relation(RF-SW-MESS-DOC-007, scope=line, role=Implementation)
export function htmlQuote(row) {
  if (!needsHtmlQuote(row)) return null;
  const rich = convertHtml(row.html);
  if (rich.state !== 'ready' || !rich.quote) return '';
  return rich.quote.split('\n').map(line => `> ${line}`).join('\n');
}
