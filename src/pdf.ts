/**
 * A small PDF writer, with no dependencies: A4 pages of text, headings, rules and tables, in the standard Helvetica
 * fonts every PDF reader has (so nothing is embedded). Enough for the board's reports, and nothing more.
 *
 * Text is encoded as WinAnsi (Latin-1 plus curly quotes, dashes, the euro sign…): Spanish and most Western European
 * text comes out as written; anything else becomes "?". Every string goes into the file escaped, so the file is plain
 * ASCII and its byte offsets are its character offsets.
 */

export type Rgb = [number, number, number];

// Helvetica and Helvetica-Bold advance widths (1/1000 em) for ASCII 32-126, from Adobe's AFM files
const HELV = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584,
  584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667,
  611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500,
  722, 500, 500, 500, 334, 260, 334, 584,
];
const HELV_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584,
  584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667,
  611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556,
  778, 556, 556, 500, 389, 280, 389, 584,
];

// WinAnsi's 0x80-0x9F, where it differs from Latin-1
const WIN_ANSI: Record<string, number> = {
  "€": 0x80,
  "‚": 0x82,
  ƒ: 0x83,
  "„": 0x84,
  "…": 0x85,
  "†": 0x86,
  "‡": 0x87,
  ˆ: 0x88,
  "‰": 0x89,
  Š: 0x8a,
  "‹": 0x8b,
  Œ: 0x8c,
  Ž: 0x8e,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
  "—": 0x97,
  "˜": 0x98,
  "™": 0x99,
  š: 0x9a,
  "›": 0x9b,
  œ: 0x9c,
  ž: 0x9e,
  Ÿ: 0x9f,
};
// characters WinAnsi lacks, with a stand-in that reads the same
const STAND_IN: Record<string, string> = { "→": "->", "←": "<-", "≥": ">=", "≤": "<=", "✓": "v", "✗": "x" };

/** The WinAnsi bytes of a string: what the PDF will show. */
export function winAnsi(s: string): number[] {
  const out: number[] = [];
  for (const ch of s.normalize("NFC")) {
    const sub = STAND_IN[ch];
    if (sub && sub !== ch) {
      out.push(...winAnsi(sub));
      continue;
    }
    const c = ch.codePointAt(0) as number;
    if (c === 9 || c === 10 || c === 13) out.push(32);
    else if (c < 32 || c === 127) continue;
    else if (c < 127) out.push(c);
    else if (WIN_ANSI[ch]) out.push(WIN_ANSI[ch]);
    else if (c >= 0xa0 && c <= 0xff) out.push(c);
    else out.push(63);
  }
  return out;
}

// the letter an accented Latin-1 letter is built on, for its width
const baseOf = (b: number) => String.fromCharCode(b).normalize("NFD").charCodeAt(0);

/** The width of a string, in points, at a font size. */
export function textWidth(s: string, size: number, bold = false) {
  const w = bold ? HELV_BOLD : HELV;
  let total = 0;
  for (const b of winAnsi(s)) {
    const k = b >= 32 && b <= 126 ? b : b >= 0xc0 ? baseOf(b) : 0;
    total += k >= 32 && k <= 126 ? w[k - 32] : 556;
  }
  return (total * size) / 1000;
}

/** Splits text into lines no wider than `width`, at spaces when it can, inside a word when it must. */
export function wrap(text: string, width: number, size: number, bold = false): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/ +/)) {
      const cand = line ? `${line} ${word}` : word;
      if (textWidth(cand, size, bold) <= width) {
        line = cand;
        continue;
      }
      if (line) lines.push(line);
      // a word wider than the line is cut
      let w = word;
      while (textWidth(w, size, bold) > width && w.length > 1) {
        let n = w.length - 1;
        while (n > 1 && textWidth(w.slice(0, n), size, bold) > width) n--;
        // a path or a URL reads better cut after a / (or : . -) than in the middle of a name
        const soft = Math.max(...[..."/:.-"].map((c) => w.lastIndexOf(c, n - 1)));
        if (soft >= n / 2) n = soft + 1;
        lines.push(w.slice(0, n));
        w = w.slice(n);
      }
      line = w;
    }
    lines.push(line);
  }
  return lines;
}

/** A string as a PDF literal: ASCII only, with ( ) \ escaped and everything else as octal. */
function literal(s: string) {
  let out = "(";
  for (const b of winAnsi(s)) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += `\\${String.fromCharCode(b)}`;
    else if (b >= 32 && b <= 126) out += String.fromCharCode(b);
    else out += `\\${b.toString(8).padStart(3, "0")}`;
  }
  return `${out})`;
}

const num = (n: number) => (Math.round(n * 100) / 100).toString();
const color = (c: Rgb) => c.map((v) => num(v)).join(" ");

export interface Column {
  title: string;
  /** a share of the table's width */
  width: number;
  align?: "left" | "right";
  /** cells drawn as a colored pill with white text */
  pill?: (cell: string) => Rgb | null;
  /** a smaller, gray font */
  muted?: boolean;
}

export const A4 = { width: 595.28, height: 841.89 };
const MARGIN = 48;
const INK: Rgb = [0.11, 0.11, 0.13];
const MUTED: Rgb = [0.42, 0.43, 0.47];
const LINE: Rgb = [0.86, 0.87, 0.89];
const HEAD_BG: Rgb = [0.95, 0.95, 0.96];

/** A document being written: call its methods top to bottom, then bytes(). */
export class PdfDoc {
  private pages: string[][] = [];
  private y = 0;
  readonly width = A4.width - 2 * MARGIN;

  private title: string;
  private footer: string;

  constructor(title: string, footer: string) {
    this.title = title;
    this.footer = footer;
    this.newPage();
  }

  private get ops() {
    return this.pages[this.pages.length - 1];
  }

  private newPage() {
    this.pages.push([]);
    this.y = A4.height - MARGIN;
  }

  /** Starts a new page unless `h` points still fit on this one. */
  ensure(h: number) {
    if (this.y - h < MARGIN + 18) this.newPage();
  }

  private textAt(x: number, y: number, s: string, size: number, bold: boolean, c: Rgb) {
    this.ops.push(`BT ${color(c)} rg /${bold ? "F2" : "F1"} ${num(size)} Tf ${num(x)} ${num(y)} Td ${literal(s)} Tj ET`);
  }

  private rect(x: number, y: number, w: number, h: number, c: Rgb) {
    this.ops.push(`${color(c)} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`);
  }

  /** A horizontal rule across the page. */
  rule(c: Rgb = LINE) {
    this.ensure(8);
    this.ops.push(`${color(c)} RG 0.6 w ${num(MARGIN)} ${num(this.y)} m ${num(MARGIN + this.width)} ${num(this.y)} l S`);
    this.y -= 8;
  }

  space(h: number) {
    this.y -= h;
  }

  /** A paragraph, wrapped to the page. */
  text(s: string, opts: { size?: number; bold?: boolean; color?: Rgb; indent?: number } = {}) {
    const size = opts.size ?? 10;
    const lead = size * 1.4;
    const x = MARGIN + (opts.indent ?? 0);
    for (const line of wrap(s, this.width - (opts.indent ?? 0), size, opts.bold)) {
      this.ensure(lead);
      this.y -= lead;
      this.textAt(x, this.y + size * 0.3, line, size, !!opts.bold, opts.color ?? INK);
    }
  }

  heading(s: string, size = 14) {
    this.ensure(size * 3);
    this.space(size * 0.6);
    this.text(s, { size, bold: true });
    this.space(4);
  }

  /** Label and value pairs, in a grid of `cols` columns: the summary figures. */
  figures(items: { label: string; value: string; color?: Rgb }[], cols = 4) {
    const cw = this.width / cols;
    for (let i = 0; i < items.length; i += cols) {
      this.ensure(40);
      const top = this.y;
      items.slice(i, i + cols).forEach((it, j) => {
        const x = MARGIN + j * cw;
        this.textAt(x, top - 18, it.value, 18, true, it.color ?? INK);
        this.textAt(x, top - 32, it.label, 8.5, false, MUTED);
      });
      this.y = top - 44;
    }
  }

  /** A table with a header row, repeated on each page it runs onto. Cells wrap. */
  table(columns: Column[], rows: string[][], opts: { size?: number; empty?: string } = {}) {
    const size = opts.size ?? 8.5;
    const lead = size * 1.35;
    const pad = 4;
    const total = columns.reduce((a, c) => a + c.width, 0);
    const widths = columns.map((c) => (c.width / total) * this.width);
    const header = () => {
      const lines = columns.map((c, i) => wrap(c.title, widths[i] - 2 * pad, size, true));
      const h = Math.max(...lines.map((l) => l.length)) * lead + 2 * pad;
      this.ensure(h + lead + 2 * pad);
      this.rect(MARGIN, this.y - h, this.width, h, HEAD_BG);
      let x = MARGIN;
      lines.forEach((ls, i) => {
        ls.forEach((l, k) => {
          this.textAt(
            this.alignX(x, widths[i], l, size, true, columns[i].align, pad),
            this.y - pad - (k + 1) * lead + size * 0.3,
            l,
            size,
            true,
            MUTED,
          );
        });
        x += widths[i];
      });
      this.y -= h;
    };
    header();
    if (!rows.length) {
      this.text(opts.empty ?? "None.", { size, color: MUTED, indent: pad });
      this.space(6);
      return;
    }
    for (const row of rows) {
      const cells = columns.map((c, i) => wrap(row[i] ?? "", widths[i] - 2 * pad - (c.pill ? 6 : 0), c.muted ? size - 0.5 : size, false));
      const h = Math.max(...cells.map((l) => l.length)) * lead + 2 * pad;
      if (this.y - h < MARGIN + 18) {
        this.newPage();
        header();
      }
      let x = MARGIN;
      cells.forEach((ls, i) => {
        const c = columns[i];
        const pill = c.pill?.(row[i] ?? "");
        if (pill) {
          const w = textWidth(row[i], size - 0.5, true) + 10;
          this.rect(x + pad, this.y - pad - lead - 1, w, lead + 1, pill);
          this.textAt(x + pad + 5, this.y - pad - lead + size * 0.3, row[i], size - 0.5, true, [1, 1, 1]);
        } else
          ls.forEach((l, k) => {
            const sz = c.muted ? size - 0.5 : size;
            this.textAt(
              this.alignX(x, widths[i], l, sz, false, c.align, pad),
              this.y - pad - (k + 1) * lead + size * 0.3,
              l,
              sz,
              false,
              c.muted ? MUTED : INK,
            );
          });
        x += widths[i];
      });
      this.y -= h;
      this.ops.push(`${color(LINE)} RG 0.4 w ${num(MARGIN)} ${num(this.y)} m ${num(MARGIN + this.width)} ${num(this.y)} l S`);
    }
    this.space(10);
  }

  private alignX(x: number, w: number, s: string, size: number, bold: boolean, align: Column["align"], pad: number) {
    return align === "right" ? x + w - pad - textWidth(s, size, bold) : x + pad;
  }

  /** The finished file. */
  bytes(created = new Date()): Buffer {
    const n = this.pages.length;
    const objs: string[] = [];
    // 1 catalog, 2 pages, 3-4 fonts, 5 info, then a page and its content for each page
    const pageIds = this.pages.map((_, i) => 6 + i * 2);
    objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${n} >>`;
    objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
    objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
    const d = created.toISOString().replace(/[-:T]/g, "").slice(0, 14);
    objs[5] = `<< /Title ${literal(this.title)} /Producer (GoatBoard) /Creator (GoatBoard) /CreationDate (D:${d}Z) >>`;
    this.pages.forEach((ops, i) => {
      const foot = `${this.footer} · ${i + 1} / ${n}`;
      const body = [...ops, `BT ${color(MUTED)} rg /F1 7.5 Tf ${num(MARGIN)} ${num(MARGIN - 14)} Td ${literal(foot)} Tj ET`].join("\n");
      objs[pageIds[i]] =
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(A4.width)} ${num(A4.height)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
      objs[pageIds[i] + 1] = `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
    });
    let out = "%PDF-1.4\n%âãÏÓ\n";
    const offsets: number[] = [];
    for (let id = 1; id < objs.length; id++) {
      offsets[id] = Buffer.byteLength(out, "latin1");
      out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
    }
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
    for (let id = 1; id < objs.length; id++) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}
