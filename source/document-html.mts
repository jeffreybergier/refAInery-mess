import type { Element, ElementContent, Root as HtmlRoot, RootContent } from 'hast';
import type { Root as MarkdownRoot, RootContent as MarkdownNode } from 'mdast';
import { unified } from 'unified';
import rehypeParse from 'rehype-parse';
import rehypeRemark from 'rehype-remark';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import { canonical, literal, maxDocumentBytes } from './document-text.mts';
import { element, normalizeTable } from './document-tables.mts';

const parse = unified().use(rehypeParse, {fragment:true}).freeze();
const print = unified().use(rehypeRemark, {handlers:{
  pre: (_state, node) => ({type:'code', value:rawText(node)}),
}}).use(remarkGfm, {singleTilde:false, tablePipeAlign:false})
  .use(remarkStringify, {fences:true, emphasis:'*', bullet:'-'}).freeze();
const dropped = new Set('script style svg math iframe object embed form template noscript noembed noframes audio video head meta base link input button select textarea frame frameset applet canvas'.split(' '));
const allowed = new Set('a p div section article aside main address header footer figure figcaption h1 h2 h3 h4 h5 h6 pre code b strong i em s strike del br hr blockquote ul ol li table thead tbody tfoot tr td th caption'.split(' '));
const plain = (value: string): ElementContent => ({type:'text', value});
const rawText = (n: ElementContent): string => n.type === 'text' ? n.value : n.type === 'element' ?
  n.tagName === 'br' ? '\n' : n.children.map(rawText).join('') : '';
const tiny = (value: unknown) => /^\s*(?:0|1)(?:\.0+)?(?:px)?\s*$/iu.test(String(value ?? ''));
function href(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/]/iu.test(value) || /[\x00-\x20\x7f-\x9f\\\ufffd]/u.test(value) ||
      /^https?:\/\/[^/?#]*@/iu.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
  } catch { /* Keep labels, not invalid destinations. */ }
}

function quote(n: MarkdownRoot | MarkdownNode): string {
  switch (n.type) {
    case 'text': case 'inlineCode': case 'code': return n.value;
    case 'break': return '\n';
    case 'thematicBreak': return '---';
    case 'tableRow': return n.children.map(quote).join('\t');
    case 'table': return n.children.map(quote).join('\n');
    case 'list': return n.children.map((c, i) => `${n.ordered ? `${(n.start ?? 1) + i}.` : '-'} ${quote(c)}`).join('\n');
    case 'blockquote': return n.children.map(quote).join('\n\n').split('\n').map(s => `> ${s}`).join('\n');
    default: return 'children' in n ? n.children.map(quote).join(n.type === 'root' || n.type === 'listItem' ? '\n\n' : '') : '';
  }
}

class TreeLimit extends Error {}
type Art = { emoji:string; source:unknown };
type Text = { markdown:string; quote:string; legacy:string };
type Conversion = { state:'ready'; markdown:string; quote:string; parts?: (Art | Text)[] } | { state:'unavailable'|'oversized' };

// @relation(RF-SW-MESS-DOC-003, RF-SW-MESS-DOC-004, RF-SW-MESS-DOC-006, RF-SW-DOC-004, scope=line, role=Implementation)
export function convertHtml(value: string, { chat = false, omitReply = false } = {}): Conversion {
  if (Buffer.byteLength(value) > 4 * maxDocumentBytes) return {state:'oversized'};
  let tags = 0;
  for (let i = value.indexOf('<'); i !== -1; i = value.indexOf('<', i+1)) if (++tags > 40_000) return {state:'unavailable'};
  let count = 0, expanded = 0, filtered = false;
  const artwork = new Map<Element, Art>();
  const charge = (label: string) => {
    if ((expanded += Buffer.byteLength(label) + 4) > maxDocumentBytes) throw new TreeLimit();
  };
  // @relation(RF-SW-DOC-005, scope=range_start, role=Implementation)
  function clean(n: RootContent, depth = 0, inCode = false): ElementContent[] {
    if (++count > 45_000 || depth > 48) throw new TreeLimit();
    if (n.type === 'text') return [plain(n.value)];
    if (n.type !== 'element') return [];
    const tag = n.tagName, p = n.properties, style = String(p.style ?? '');
    if (dropped.has(tag) || Object.hasOwn(p, 'hidden') || String(p.ariaHidden).toLowerCase() === 'true' ||
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu.test(style)) { filtered = true; return []; }
    if (tag === 'img') {
      const alt = canonical(String(p.alt ?? '')).replace(/\s+/gu, ' ').trim().slice(0, 180).toWellFormed();
      if (chat && !inCode && Object.hasOwn(p, 'dataMxEmoticon')) {
        const node = element('span', []);
        if (artwork.size >= 63) throw new TreeLimit();
        artwork.set(node, {emoji:alt || '[Emoji]', source:p.src});
        return [node];
      }
      if (!alt || tiny(p.width) || tiny(p.height) || /(?:^|;)\s*(?:width|height)\s*:\s*(?:0|1)px\b/iu.test(style)) {
        filtered = true;
        return [];
      }
      return [plain(` [${alt}] `)];
    }
    const children = n.children.flatMap(c => clean(c, depth+1, inCode || tag === 'pre' || tag === 'code'));
    if (tag === 'a') {
      const url = !inCode && href(p.href);
      return url ? [element(tag, children, {href:url})] : children;
    }
    // @relation(RF-SW-DOC-005, scope=range_end)
    if (!allowed.has(tag)) return [element(tag === 'mx-reply' ? 'div' : 'span', children)];
    if (tag === 'table') return normalizeTable(element(tag, children, {role:p.role}), charge);
    const properties: Element['properties'] = {};
    if (tag === 'ol' && Number.isInteger(p.start) && Number(p.start) >= 0 && Number(p.start) <= 999_900_000) properties.start = p.start;
    if (tag === 'td' || tag === 'th') for (const k of ['rowSpan','colSpan','scope','id','headers']) properties[k] = p[k];
    return [element(tag, children, properties)];
  }
  function render(children: ElementContent[]): Text {
    const ast = print.runSync({type:'root', children} satisfies HtmlRoot) as unknown as MarkdownRoot;
    const output = canonical(print.stringify(ast).replace(/\n$/u, ''));
    return { markdown:output, quote:quote(ast), legacy:children.every(n => n.type === 'text' || (n.type === 'element' && n.tagName === 'br')) ?
      children.map(rawText).join('') : quote(ast) };
  }
  // Split on actual parsed emoji nodes, cloning wrappers around text on each
  // side. The same slot sequence is also used by the existing media route.
  type Segment = ElementContent[] | Art;
  function split(children: ElementContent[]): Segment[] {
    const result: Segment[] = [], pending: ElementContent[] = [];
    function append(segment: Segment) {
      if (Array.isArray(segment)) pending.push(...segment);
      else { if (pending.length) result.push(pending.splice(0)); result.push(segment); }
    }
    for (const node of children) {
      if (node.type !== 'element') { pending.push(node); continue; }
      const art = artwork.get(node);
      if (art) append(art);
      else {
        const inside = split(node.children);
        if (inside.every(Array.isArray)) pending.push(node);
        else for (const segment of inside) append(Array.isArray(segment) ? [{...node, children:segment}] : segment);
      }
    }
    if (pending.length) result.push(pending);
    return result;
  }

  try {
    const tree = parse.parse(canonical(value));
    const first = tree.children.findIndex(n => n.type === 'element' || n.type === 'text' && n.value.trim());
    const node = tree.children[first];
    if (omitReply && node?.type === 'element' && node.tagName === 'mx-reply') tree.children.splice(first,1);
    const cleanTree = tree.children.flatMap(n => clean(n));
    const full = render(cleanTree);
    const parts = artwork.size ? split(cleanTree).flatMap<(Text | Art)>(segment => {
      if (!Array.isArray(segment)) return [segment];
      const part = render(segment);
      if (part.markdown) return [part];
      return part.legacy ? [{...part, markdown:literal(part.legacy)}] : [];
    }) : undefined;
    if (parts && parts.length > 64) return {state:'unavailable'};
    if (Buffer.byteLength(full.markdown) > maxDocumentBytes) return {state:'oversized'};
    if (!full.markdown.trim() && !parts?.length && filtered) return {state:'unavailable'};
    return {state:'ready', markdown:full.markdown, quote:full.quote, ...(parts && {parts})};
  } catch (error) {
    if (error instanceof TreeLimit || error instanceof RangeError) return {state:'unavailable'};
    throw error;
  }
}
