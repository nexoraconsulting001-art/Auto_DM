// A PDF made by PDFKit as a reader sees it: its text rows top to bottom, each row's pieces left to right. Enough to check every
// figure and label of Bhava's own documents without a PDF library. Pieces in bold are marked "*"; each piece keeps its colour.
import zlib from 'node:zlib';

const hex = (parts) => `#${parts.map((v) => Math.round(Number(v) * 255).toString(16).padStart(2, '0')).join('').toUpperCase()}`;

/** { rows: ['label | value', ...], pieces: [{ page, y, x, text, bold, color }], meta: [info strings], pages, strokes: [colours] } */
export function pdfRows(buffer) {
  const raw = Buffer.from(buffer).toString('latin1');
  const fonts = new Map([...raw.matchAll(/\/(F\d+) (\d+) 0 R/g)].map((m) => [m[1], m[2]]));
  const boldObj = (raw.match(/\n(\d+) 0 obj\n<<[^>]*\/BaseFont \/Helvetica-Bold/) ?? [])[1];
  const rows = [];
  const pieces = [];
  const strokes = new Set();
  let page = 0;
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = m.index + m[0].length;
    let text;
    try {
      text = zlib.inflateSync(Buffer.from(raw.slice(start, raw.indexOf('endstream', start)), 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    page += 1;
    let color = '#000000';
    for (const op of text.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) (scn|SCN)|BT([\s\S]*?)ET/g)) {
      if (op[4] === 'scn') {
        color = hex([op[1], op[2], op[3]]);
        continue;
      }
      if (op[4] === 'SCN') {
        strokes.add(hex([op[1], op[2], op[3]]));
        continue;
      }
      const bt = op[5];
      const [, x, y] = /1 0 0 1 ([\d.]+) ([\d.]+) Tm/.exec(bt);
      const font = /\/(F\d+) [\d.]+ Tf/.exec(bt)[1];
      const words = [...bt.matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join('');
      const bold = fonts.get(font) === boldObj;
      const piece = { page, y: Number(y), x: Number(x), text: words, bold, color };
      pieces.push(piece);
      const key = `${page}:${piece.y.toFixed(1)}`;
      let row = rows.find((r) => r.key === key);
      if (!row) rows.push((row = { key, pieces: [] }));
      row.pieces.push(piece);
    }
  }
  const meta = [...raw.matchAll(/\n\d+ 0 obj\n\(([^)]*)\)\nendobj/g)].map((m) => m[1]);
  return {
    rows: rows.map((r) => r.pieces.sort((a, b) => a.x - b.x).map((p) => `${p.bold ? '*' : ''}${p.text}`).join(' | ')),
    pieces, meta, pages: page, strokes: [...strokes],
  };
}
