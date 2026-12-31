/** The first rows of a CSV or TSV text. A quoted value may hold separators, line ends and `""`. */
export function parseRows(
  text: string,
  separator: string,
  limit: number,
): { rows: string[][]; more: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  const endRow = () => {
    rows.push([...row, value]);
    row = [];
    value = '';
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char !== '"') value += char;
      else if (text[at + 1] === '"') {
        value += '"';
        at += 1;
      } else quoted = false;
    } else if (char === '"' && value === '') quoted = true;
    else if (char === separator) {
      row.push(value);
      value = '';
    } else if (char === '\n') {
      endRow();
      if (rows.length === limit) return { rows, more: at + 1 < text.length };
    } else if (char !== '\r' || text[at + 1] !== '\n') value += char;
  }
  // A line end after the last row starts no other one.
  if (row.length > 0 || value !== '') endRow();
  return { rows, more: false };
}
