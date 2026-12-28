export const profile = 'rf-md-1';
export const maxDocumentBytes = 2_097_152;
export const canonical = (value: string) => value.toWellFormed().replace(/\0/g, '\ufffd').replace(/\r\n?/g, '\n');

// @relation(RF-SW-MESS-DOC-005, RF-SW-DOC-002, scope=line, role=Implementation)
export function literal(value: string): string {
  const source = canonical(value);
  // CommonMark discards boundary LFs and collapses consecutive blank lines.
  // Use an exact literal block where paragraphs cannot represent the source.
  if (/^\n|\n$|\n\n\n/u.test(source)) {
    let longest = 2;
    for (const [run] of source.matchAll(/`+/g)) longest = Math.max(longest, run.length);
    const fence = '`'.repeat(longest + 1);
    return `${fence}\n${source}\n${fence}`;
  }
  const lines = source.split('\n');
  return lines.map((line, i) => line
    .replace(/[\\`*_{}\[\]()#\-+!<>&:~/|=@]/gu, '\\$&')
    .replace(/^(\d{1,9})\.|(?<=\S)\.(?=\S)/gu, match => match.replace('.', '\\.'))
    .replace(/^[ \t]+|[ \t]+$|\t| {2,}/gu, spaces => spaces.replace(/ /g, '&#32;').replace(/\t/g, '&#9;')) +
    (line && i < lines.length - 1 ? '  ' : '')).join('\n');
}
