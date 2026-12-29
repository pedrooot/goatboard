/**
 * A small PDF writer, with no dependencies: A4 pages of text, rules, bars and tables, in the standard fonts every PDF
 * reader has (Helvetica in its regular, bold and oblique styles, and Courier), so nothing is embedded. Enough for the
 * board's reports, and nothing more.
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

export type Font = "regular" | "bold" | "italic" | "mono";
const FONTS: [Font, string, string][] = [
  ["regular", "F1", "Helvetica"],
  ["bold", "F2", "Helvetica-Bold"],
  ["italic", "F3", "Helvetica-Oblique"],
  ["mono", "F4", "Courier"],
];
const FONT_ID = Object.fromEntries(FONTS.map(([f, id]) => [f, id])) as Record<Font, string>;
const fontOf = (f: Font | boolean | undefined): Font => (f === true ? "bold" : !f ? "regular" : f);

// the letter an accented Latin-1 letter is built on, for its width
const baseOf = (b: number) => String.fromCharCode(b).normalize("NFD").charCodeAt(0);

/** The width of a string, in points, at a font size, with `tracking` points added after each character. */
export function textWidth(s: string, size: number, font: Font | boolean = false, tracking = 0) {
  const f = fontOf(font);
  const bytes = winAnsi(s);
  if (f === "mono") return (bytes.length * 600 * size) / 1000 + tracking * bytes.length;
  const w = f === "bold" ? HELV_BOLD : HELV;
  let total = 0;
  for (const b of bytes) {
    const k = b >= 32 && b <= 126 ? b : b >= 0xc0 ? baseOf(b) : 0;
    total += k >= 32 && k <= 126 ? w[k - 32] : 556;
  }
  return (total * size) / 1000 + tracking * bytes.length;
}

/** Splits text into lines no wider than `width`, at spaces when it can, inside a word when it must. */
export function wrap(text: string, width: number, size: number, font: Font | boolean = false): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/ +/)) {
      const cand = line ? `${line} ${word}` : word;
      if (textWidth(cand, size, font) <= width) {
        line = cand;
        continue;
      }
      if (line) lines.push(line);
      // a word wider than the line is cut
      let w = word;
      // no line holds more than this many of the narrowest glyphs (a tenth of the size): every measure below is of at
      // most a line's worth, never of the rest of a long word, so a word costs time in proportion to its length
      const most = Math.ceil(width / (size * 0.1)) + 1;
      while (w.length > 1 && (w.length > most || textWidth(w, size, font) > width)) {
        // the longest start that fits, found by halving
        let lo = 1;
        let hi = Math.min(w.length - 1, most);
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (textWidth(w.slice(0, mid), size, font) <= width) lo = mid;
          else hi = mid - 1;
        }
        let n = lo;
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

/** Colors from hex, for palettes written the way designers write them. */
export const hex = (h: string): Rgb => [0, 2, 4].map((i) => Number.parseInt(h.replace("#", "").slice(i, i + 2), 16) / 255) as Rgb;

export const INK = hex("#15171c");
export const MUTED = hex("#6b7080");
export const FAINT = hex("#e7e9ee");
export const WASH = hex("#f5f6f8");

/** A paragraph in a table cell. */
export interface Para {
  text: string;
  font?: Font;
  size?: number;
  color?: Rgb;
}
export type Cell = string | Para[];

export interface Column {
  title: string;
  /** a share of the table's width */
  width: number;
  align?: "left" | "right";
  font?: Font;
  size?: number;
  color?: Rgb;
  /** the cell as a small uppercase label, in this color */
  tag?: (cell: string) => Rgb | null;
  /** the cell as a pill: text on a colored background */
  pill?: (cell: string) => { bg: Rgb; fg: Rgb } | null;
}

export const A4 = { width: 595.28, height: 841.89 };
const MX = 50;
const TOP = 52;
const BOTTOM = 58;

/** A document being written: call its methods top to bottom, then bytes(). */
export class PdfDoc {
  private pages: string[][] = [];
  private y = 0;
  readonly width = A4.width - 2 * MX;
  private title: string;
  private header: [string, string];
  private footer: string;

  /** `header` runs along the top of every page but the first; `footer` along the bottom of every page. */
  constructor(title: string, header: [string, string], footer: string) {
    this.title = title;
    this.header = header;
    this.footer = footer;
    this.newPage();
  }

  private get ops() {
    return this.pages[this.pages.length - 1];
  }

  private newPage() {
    this.pages.push([]);
    this.y = A4.height - TOP - (this.pages.length > 1 ? 22 : 0);
  }

  /** Starts a new page unless `h` points still fit on this one. */
  ensure(h: number) {
    if (this.y - h < BOTTOM) this.newPage();
  }

  space(h: number) {
    this.y -= h;
  }

  private textAt(ops: string[], x: number, y: number, s: string, size: number, font: Font, c: Rgb, tracking = 0) {
    ops.push(`BT ${color(c)} rg /${FONT_ID[font]} ${num(size)} Tf ${num(tracking)} Tc ${num(x)} ${num(y)} Td ${literal(s)} Tj ET`);
  }

  private rect(x: number, y: number, w: number, h: number, c: Rgb) {
    this.ops.push(`${color(c)} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`);
  }

  private line(x1: number, y1: number, x2: number, y2: number, c: Rgb, w: number, ops = this.ops) {
    ops.push(`${color(c)} RG ${num(w)} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
  }

  private roundRect(x: number, y: number, w: number, h: number, r: number, c: Rgb) {
    const q = Math.min(r, h / 2, w / 2);
    const k = 0.5523 * q;
    const p = (...v: number[]) => v.map(num).join(" ");
    this.ops.push(
      `${color(c)} rg ${p(x + q, y)} m ${p(x + w - q, y)} l ${p(x + w - q + k, y, x + w, y + q - k, x + w, y + q)} c ` +
        `${p(x + w, y + h - q)} l ${p(x + w, y + h - q + k, x + w - q + k, y + h, x + w - q, y + h)} c ` +
        `${p(x + q, y + h)} l ${p(x + q - k, y + h, x, y + h - q + k, x, y + h - q)} c ` +
        `${p(x, y + q)} l ${p(x, y + q - k, x + q - k, y, x + q, y)} c f`,
    );
  }

  /** Text that may wrap, each line `lead` below the last. */
  text(s: string, o: { size?: number; font?: Font; color?: Rgb; indent?: number; lead?: number; tracking?: number } = {}) {
    const size = o.size ?? 10;
    const lead = o.lead ?? size * 1.42;
    const font = o.font ?? "regular";
    const x = MX + (o.indent ?? 0);
    for (const line of wrap(s, this.width - (o.indent ?? 0), size, font)) {
      this.ensure(lead);
      this.y -= lead;
      this.textAt(this.ops, x, this.y + (lead - size) / 2 + size * 0.22, line, size, font, o.color ?? INK, o.tracking);
    }
  }

  /** A small uppercase label with wide letter spacing. */
  label(s: string, c: Rgb = MUTED, size = 7) {
    this.text(s.toUpperCase(), { size, font: "bold", color: c, tracking: size * 0.14 });
  }

  /** One line of text in several styles, side by side. Falls back to plain wrapped text if it does not fit. */
  runs(parts: Para[], size: number) {
    const width = parts.reduce((a, p) => a + textWidth(p.text, p.size ?? size, p.font), 0);
    if (width > this.width) return this.text(parts.map((p) => p.text).join(""), { size, font: parts[0]?.font });
    const lead = size * 1.3;
    this.ensure(lead);
    this.y -= lead;
    let x = MX;
    for (const p of parts) {
      this.textAt(this.ops, x, this.y + size * 0.28, p.text, p.size ?? size, p.font ?? "regular", p.color ?? INK);
      x += textWidth(p.text, p.size ?? size, p.font);
    }
  }

  /** The first page's top line: a wordmark on the left, a label on the right, a rule under them. */
  masthead(left: string, right: string, accent: Rgb) {
    const size = 7.5;
    const t = size * 0.18;
    this.y -= size;
    this.rect(MX, this.y - 1, 7, 7, accent);
    this.textAt(this.ops, MX + 12, this.y, left.toUpperCase(), size, "bold", INK, t);
    const r = right.toUpperCase();
    this.textAt(this.ops, MX + this.width - textWidth(r, size, "bold", t) + t, this.y, r, size, "bold", MUTED, t);
    this.y -= 10;
    this.line(MX, this.y, MX + this.width, this.y, INK, 0.8);
  }

  /** A bar across the page split in proportion to the values: the shape of what is open. */
  stackedBar(segments: { value: number; color: Rgb }[], h = 8) {
    this.ensure(h + 4);
    this.y -= h;
    const total = segments.reduce((a, s) => a + s.value, 0);
    if (!total) {
      this.rect(MX, this.y, this.width, h, FAINT);
      return;
    }
    const gap = 1.5;
    const shown = segments.filter((s) => s.value > 0);
    const room = this.width - gap * (shown.length - 1);
    let x = MX;
    for (const s of shown) {
      const w = (s.value / total) * room;
      this.rect(x, this.y, w, h, s.color);
      x += w + gap;
    }
  }

  /** A row of small colored squares with their labels. */
  legend(items: { label: string; color: Rgb }[], size = 8) {
    this.ensure(size * 2);
    this.y -= size * 1.6;
    let x = MX;
    for (const it of items) {
      this.rect(x, this.y + 0.5, size * 0.8, size * 0.8, it.color);
      this.textAt(this.ops, x + size * 1.2, this.y + 0.6, it.label, size, "regular", MUTED);
      x += size * 1.2 + textWidth(it.label, size) + 14;
    }
  }

  /** Key figures side by side, each under a short rule: the number large, the label small and uppercase. */
  kpis(items: { label: string; value: string; color?: Rgb }[]) {
    const gap = 16;
    const w = (this.width - gap * (items.length - 1)) / items.length;
    this.ensure(64);
    const top = this.y;
    items.forEach((it, i) => {
      const x = MX + i * (w + gap);
      this.line(x, top, x + w, top, it.color ?? INK, 1.6);
      this.textAt(this.ops, x, top - 30, it.value, 24, "bold", it.color ?? INK);
      // greedy wrap that counts the letter spacing
      const lines: string[] = [];
      for (const word of it.label.toUpperCase().split(" ")) {
        const last = lines[lines.length - 1];
        if (last && textWidth(`${last} ${word}`, 6.5, "bold", 0.6) <= w) lines[lines.length - 1] = `${last} ${word}`;
        else lines.push(word);
      }
      lines.slice(0, 2).forEach((l, k) => {
        this.textAt(this.ops, x, top - 44 - k * 9, l, 6.5, "bold", MUTED, 0.6);
      });
    });
    this.y = top - 64;
  }

  /** A numbered section heading with a note on the right and a rule under it. */
  section(n: string, title: string, aside: string, accent: Rgb) {
    this.ensure(90);
    this.y -= 26;
    this.textAt(this.ops, MX, this.y + 1, n, 8, "bold", accent, 0.8);
    this.textAt(this.ops, MX + 22, this.y, title, 13, "bold", INK);
    if (aside) this.textAt(this.ops, MX + this.width - textWidth(aside, 8.5), this.y + 1, aside, 8.5, "regular", MUTED);
    this.y -= 9;
    this.line(MX, this.y, MX + this.width, this.y, INK, 0.8);
  }

  /** Horizontal bars, one per row: a tag on the left, the bar, its value and a note on the right. */
  bars(rows: { label: string; value: number; color: Rgb; note: string; noteColor?: Rgb }[]) {
    const max = Math.max(1, ...rows.map((r) => r.value));
    const labelW = 70;
    const noteW = 120;
    const valueW = 34;
    const trackX = MX + labelW;
    const trackW = this.width - labelW - valueW - noteW;
    for (const r of rows) {
      this.ensure(22);
      this.y -= 22;
      const mid = this.y + 7;
      this.textAt(this.ops, MX, mid - 2.5, r.label.toUpperCase(), 7, "bold", r.color, 1);
      this.roundRect(trackX, mid - 3, trackW, 6, 3, WASH);
      if (r.value) this.roundRect(trackX, mid - 3, Math.max(6, (r.value / max) * trackW), 6, 3, r.color);
      const v = String(r.value);
      this.textAt(this.ops, trackX + trackW + valueW - 6 - textWidth(v, 10, "bold"), mid - 3.5, v, 10, "bold", r.value ? INK : MUTED);
      this.textAt(this.ops, MX + this.width - textWidth(r.note, 8), mid - 3, r.note, 8, "regular", r.noteColor ?? MUTED);
      this.line(MX, this.y, MX + this.width, this.y, FAINT, 0.5);
    }
  }

  /**
   * A table: a header of small uppercase titles, then rows separated by hairlines, each with an optional colored
   * stripe on its left edge. The header repeats on each page the table runs onto. Cells wrap.
   */
  table(columns: Column[], rows: Cell[][], o: { stripe?: (i: number) => Rgb | null; empty?: string } = {}) {
    const pad = 5;
    const stripeW = o.stripe ? 3 : 0;
    const total = columns.reduce((a, c) => a + c.width, 0);
    const widths = columns.map((c) => (c.width / total) * (this.width - stripeW));
    const xs = widths.map((_, i) => MX + stripeW + widths.slice(0, i).reduce((a, b) => a + b, 0));
    const header = () => {
      this.ensure(40);
      this.y -= 16;
      columns.forEach((c, i) => {
        const t = c.title.toUpperCase();
        const tw = textWidth(t, 6.3, "bold", 0.7);
        const x = c.align === "right" ? xs[i] + widths[i] - pad - tw + 0.7 : xs[i] + pad;
        this.textAt(this.ops, x, this.y + 4, t, 6.3, "bold", MUTED, 0.7);
      });
      this.line(MX, this.y, MX + this.width, this.y, INK, 0.6);
    };
    header();
    if (!rows.length) {
      this.y -= 6;
      this.text(o.empty ?? "None.", { size: 9, color: MUTED, font: "italic", indent: pad });
      return;
    }
    rows.forEach((row, ri) => {
      // each cell as positioned lines
      const cells = columns.map((c, i) => {
        const cell = row[i] ?? "";
        const paras: Para[] = typeof cell === "string" ? [{ text: cell }] : cell;
        const out: { text: string; size: number; font: Font; color: Rgb; lead: number }[] = [];
        for (const p of paras) {
          const size = p.size ?? c.size ?? 8.6;
          const font = p.font ?? c.font ?? "regular";
          for (const l of wrap(p.text, widths[i] - 2 * pad, size, font))
            out.push({ text: l, size, font, color: p.color ?? c.color ?? INK, lead: size * 1.4 });
        }
        return out;
      });
      const h = Math.max(...cells.map((ls) => ls.reduce((a, l) => a + l.lead, 0))) + 2 * pad + 2;
      if (this.y - h < BOTTOM) {
        this.newPage();
        header();
      }
      const top = this.y;
      const stripe = o.stripe?.(ri);
      if (stripe) this.rect(MX, top - h + 2, stripeW - 1, h - 4, stripe);
      cells.forEach((ls, i) => {
        const c = columns[i];
        const text = typeof row[i] === "string" ? (row[i] as string) : "";
        const tag = c.tag?.(text);
        const pill = c.pill?.(text);
        const firstLead = ls[0]?.lead ?? 12;
        const firstSize = ls[0]?.size ?? 8.6;
        // the baseline of the cell's first line, shared by tags and pills so they line up with the text
        const base = top - pad - firstLead + (firstLead - firstSize) / 2 + firstSize * 0.22 + 1.5;
        if (tag) {
          this.textAt(this.ops, xs[i] + pad, base + 0.6, text.toUpperCase(), 6.6, "bold", tag, 0.8);
          return;
        }
        if (pill) {
          const size = 7;
          const tw = textWidth(text, size, "bold");
          const px = c.align === "right" ? xs[i] + widths[i] - pad - tw - 10 : xs[i] + pad;
          this.roundRect(px, base - 3.4, tw + 10, size + 5, (size + 5) / 2, pill.bg);
          this.textAt(this.ops, px + 5, base, text, size, "bold", pill.fg);
          return;
        }
        let y = top - pad;
        for (const l of ls) {
          y -= l.lead;
          const x = c.align === "right" ? xs[i] + widths[i] - pad - textWidth(l.text, l.size, l.font) : xs[i] + pad;
          this.textAt(this.ops, x, y + (l.lead - l.size) / 2 + l.size * 0.22 + 1.5, l.text, l.size, l.font, l.color);
        }
      });
      this.y = top - h;
      this.line(MX + stripeW, this.y, MX + this.width, this.y, FAINT, 0.5);
    });
  }

  /** The finished file. */
  bytes(created = new Date()): Buffer {
    const n = this.pages.length;
    const objs: string[] = [];
    // 1 catalog, 2 pages, 3-6 fonts, 7 info, then a page and its content for each page
    const pageIds = this.pages.map((_, i) => 8 + i * 2);
    objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${n} >>`;
    FONTS.forEach(([, , base], i) => {
      objs[3 + i] = `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`;
    });
    const d = created.toISOString().replace(/[-:T]/g, "").slice(0, 14);
    objs[7] = `<< /Title ${literal(this.title)} /Producer (GoatBoard) /Creator (GoatBoard) /CreationDate (D:${d}Z) >>`;
    const fonts = FONTS.map(([, id], i) => `/${id} ${3 + i} 0 R`).join(" ");
    this.pages.forEach((page, i) => {
      const ops = [...page];
      const t = 0.9;
      if (i > 0) {
        const y = A4.height - TOP + 4;
        const [l, r] = this.header.map((s) => s.toUpperCase());
        this.textAt(ops, MX, y, l, 6.5, "bold", INK, t);
        this.textAt(ops, MX + this.width - textWidth(r, 6.5, "bold", t) + t, y, r, 6.5, "bold", MUTED, t);
        this.line(MX, y - 7, MX + this.width, y - 7, FAINT, 0.6, ops);
      }
      this.line(MX, 40, MX + this.width, 40, FAINT, 0.6, ops);
      this.textAt(ops, MX, 28, this.footer, 7, "regular", MUTED);
      const pg = `${i + 1} / ${n}`;
      this.textAt(ops, MX + this.width - textWidth(pg, 7, "bold"), 28, pg, 7, "bold", INK);
      const body = ops.join("\n");
      objs[pageIds[i]] =
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(A4.width)} ${num(A4.height)}] /Resources << /Font << ${fonts} >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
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
    out += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}
