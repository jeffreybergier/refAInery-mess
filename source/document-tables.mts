import type { Element, ElementContent } from 'hast';

export const element = (tagName: string, children: ElementContent[], properties: Element['properties'] = {}): Element =>
  ({type:'element', tagName, children, properties});
const elements = (node: Element) => node.children.filter((child): child is Element => child.type === 'element');
const inline = (node: ElementContent): boolean => node.type === 'text' || node.type === 'element' &&
  /^(a|b|strong|i|em|s|del|code|span)$/u.test(node.tagName) && node.children.every(inline);
const label = (node: ElementContent): string => node.type === 'text' ? node.value : node.type === 'element' ?
  node.tagName === 'br' ? ' ' : node.children.map(label).join('') : '';
const span = (n: unknown) => Math.max(1, Math.min(256, parseInt(String(n), 10) || 1));

// @relation(RF-SW-MESS-DOC-003, RF-SW-DOC-004, scope=line, role=Implementation)
export function normalizeTable(table: Element, charge: (text: string) => void): Element[] {
  const children = elements(table);
  const captions = children.filter(n => n.tagName === 'caption').map(n => element('p', n.children));
  const rows = children.flatMap(n => n.tagName === 'tr' ? [{row:n, head:false}] :
    /^(thead|tbody|tfoot)$/u.test(n.tagName) ? elements(n).filter(r => r.tagName === 'tr').map(row => ({row, head:n.tagName === 'thead'})) : []);
  const cells = rows.map(({row}) => elements(row).filter(n => n.tagName === 'th' || n.tagName === 'td'));
  const flatten = () => [...captions, ...cells.flatMap(row => row.map(n => element('div', n.children)))];
  if (!cells.length || /^(presentation|none)$/iu.test(String(table.properties.role ?? '')) ||
      !rows.some(r => r.head) && !cells.some(row => row.some(c => c.tagName === 'th')) ||
      cells.length > 256 || cells.some(row => row.length > 64)) return flatten();
  if (cells[0].length && (rows[0].head || cells[0].every(c => c.tagName === 'th')) &&
      cells.every((row, i) => row.length === cells[0].length && (i === 0 || !rows[i].head) &&
        row.every(c => (!i || c.tagName === 'td') && span(c.properties.rowSpan) === 1 && span(c.properties.colSpan) === 1 &&
          !c.properties.headers && !/^row/u.test(String(c.properties.scope)) && c.children.every(inline)))) {
    return [...captions, element('table', [element('thead', [element('tr', cells[0])]),
      element('tbody', cells.slice(1).map(row => element('tr', row)))])];
  }

  type Cell = { node:Element; row:number; col:number; width:number; header:boolean; label:string };
  const grid: (Cell | undefined)[][] = rows.map(() => []), ordered: Cell[] = [];
  for (const [row, nodes] of cells.entries()) {
    let col = 0;
    for (const node of nodes) {
      const width = span(node.properties.colSpan);
      while (col + width <= 64 && grid[row].slice(col, col+width).some(Boolean)) col++;
      if (col + width > 64) return flatten();
      const header = rows[row].head || node.tagName === 'th';
      const cell = {node, row, col, width, header, label: header ? node.children.map(label).join('').replace(/\s+/g,' ').trim() : ''};
      ordered.push(cell);
      for (let r = row; r < Math.min(row + span(node.properties.rowSpan), rows.length); r++)
        for (let c = col; c < col + width; c++) grid[r][c] ??= cell;
      col += width;
    }
  }
  const headers = ordered.filter(c => c.header), used = new Set<Cell>();
  const ids = new Map(headers.filter(c => c.node.properties.id).map(c => [String(c.node.properties.id), c]));
  const values = ordered.filter(c => !c.header).map(({node,row,col,width}) => {
    const names = node.properties.headers;
    const path = new Set((Array.isArray(names) ? names.map(String) : String(names ?? '').split(/\s+/u))
      .map(id => ids.get(id)).filter(c => c !== undefined));
    if (!path.size) {
      for (let r = 0; r < row; r++) for (let c = col; c < col+width; c++) {
        const h = grid[r][c];
        if (h?.header && !/^row/u.test(String(h.node.properties.scope))) path.add(h);
      }
      for (let c = 0; c < col; c++) {
        const h = grid[row][c];
        if (h?.header && !/^col/u.test(String(h.node.properties.scope))) path.add(h);
      }
    }
    for (const h of path) used.add(h);
    const labels = [...path].map(h => h.label).filter(Boolean);
    for (const value of labels) charge(value);
    return element('div', [...(labels.length ? [{type:'text' as const, value:labels.join(' / ') + ': '}] : []), ...node.children]);
  });
  return [...captions, ...headers.filter(h => !used.has(h)).map(h => element('p',h.node.children)), ...values];
}
