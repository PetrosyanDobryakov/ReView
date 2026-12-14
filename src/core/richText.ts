/** Minimal rich-text helpers: HTML <-> plain, and canvas drawing of styled runs. */

export type RichStyle = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  highlight?: boolean;
  color?: string;
  /** List paragraph marker (set on the paragraph's first span). */
  list?: 'bullet' | 'ordered';
  /** Nesting depth of the list marker (0 = top level). */
  listDepth?: number;
};

export type RichSpan = RichStyle & { text: string };

const BLOCK_TAGS = new Set(['DIV', 'P', 'BR', 'LI']);

// Allowlist for rich-text markup; everything else is unwrapped or dropped.
// Blocked tags are dropped with their subtree (no text extraction) to avoid
// executing embedded content like <script>, <svg>, <img onerror=...>.
const ALLOWED_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'MARK', 'SPAN', 'BR', 'DIV', 'P', 'LI', 'UL', 'OL', 'FONT']);
const BLOCKED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'SVG',
  'MATH',
  'IMG',
  'VIDEO',
  'AUDIO',
  'CANVAS',
  'TEMPLATE',
  'LINK',
  'META',
  'BASE',
  'FORM',
  'INPUT',
  'BUTTON',
  'SELECT',
  'TEXTAREA',
  'TITLE',
  'NOSCRIPT',
]);

function normalizeCssColor(raw: string): string | undefined {
  const v = raw.trim();
  if (!v) return undefined;
  if (/^#[0-9a-fA-F]{3}$/.test(v)) {
    const r = v[1], g = v[2], b = v[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v.toLowerCase();
  const m = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*[\d.]+)?\s*\)$/i);
  if (!m) return undefined;
  const hex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${hex(Number(m[1]))}${hex(Number(m[2]))}${hex(Number(m[3]))}`;
}

/** True when a CSS background is a real highlight, not page chrome or a zero-alpha fill. */
export function cssBackgroundIsHighlight(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  if (!v || v === 'transparent' || v === 'none' || v === 'inherit' || v === 'initial') return false;
  const rgba = v.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/);
  if (rgba && Number(rgba[1]) === 0) return false;
  const hex = normalizeCssColor(value);
  if (hex) {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    // Word/Docs paste white or near-white cell chrome as a background.
    if (lum > 0.92) return false;
  }
  return true;
}

/** Wrap/measure flags: keyboard shortcuts update HTML without flipping EditTarget.bold. */
export function measureStyleFromSpans(
  spans: Array<{ bold?: boolean; italic?: boolean }>,
  fallback: { bold?: boolean; italic?: boolean } = {}
): { bold: boolean; italic: boolean } {
  return {
    bold: Boolean(fallback.bold || spans.some((s) => s.bold)),
    italic: Boolean(fallback.italic || spans.some((s) => s.italic)),
  };
}

/** Flatten contentEditable HTML into styled spans (newlines preserved). */
export function htmlToSpans(html: string): RichSpan[] {
  const root = document.createElement('div');
  root.innerHTML = html;
  const spans: RichSpan[] = [];
  // List context while walking: UL/OL set the marker kind, LI arms it for
  // the next text run. Depth follows nesting (capped to keep indents sane).
  const listStack: Array<'bullet' | 'ordered'> = [];
  let pendingList: 'bullet' | 'ordered' | null = null;
  let pendingDepth = 0;
  const pushText = (style: RichStyle, text: string) => {
    if (!text) return;
    const s: RichSpan = { ...style, text };
    if (pendingList) {
      s.list = pendingList;
      if (pendingDepth > 0) s.listDepth = pendingDepth;
      pendingList = null;
    }
    spans.push(s);
  };
  const walk = (node: Node, style: RichStyle) => {
    if (node.nodeType === Node.TEXT_NODE) {
      pushText(style, node.textContent ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName;
    if (BLOCKED_TAGS.has(tag)) return;
    if (!ALLOWED_TAGS.has(tag)) {
      for (const child of Array.from(el.childNodes)) walk(child, style);
      return;
    }
    if (tag === 'BR') {
      pendingList = null;
      spans.push({ ...style, text: '\n' });
      return;
    }
    const next: RichStyle = { ...style };
    if (tag === 'UL' || tag === 'OL') {
      listStack.push(tag === 'UL' ? 'bullet' : 'ordered');
      for (const child of Array.from(el.childNodes)) walk(child, next);
      listStack.pop();
      return;
    }
    if (tag === 'LI') {
      if (spans.length && !spans[spans.length - 1].text.endsWith('\n')) {
        pendingList = null;
        spans.push({ ...style, text: '\n' });
      }
      pendingList = listStack.length ? listStack[listStack.length - 1]! : 'bullet';
      pendingDepth = Math.max(0, Math.min(listStack.length - 1, 3));
      for (const child of Array.from(el.childNodes)) walk(child, next);
      if (!spans.length || !spans[spans.length - 1].text.endsWith('\n')) spans.push({ ...style, text: '\n' });
      pendingList = null;
      return;
    }
    if (tag === 'B' || tag === 'STRONG' || el.style.fontWeight === 'bold' || Number(el.style.fontWeight) >= 600) {
      next.bold = true;
    }
    if (tag === 'I' || tag === 'EM' || el.style.fontStyle === 'italic') next.italic = true;
    if (tag === 'U' || el.style.textDecoration.includes('underline')) next.underline = true;
    if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL' || el.style.textDecoration.includes('line-through')) {
      next.strike = true;
    }
    if (tag === 'MARK' || cssBackgroundIsHighlight(el.style.backgroundColor)) next.highlight = true;
    if (tag === 'FONT') {
      const c = el.getAttribute('color');
      if (c) {
        const nc = normalizeCssColor(c);
        if (nc) next.color = nc;
      }
    }
    if (el.style.color) {
      const nc = normalizeCssColor(el.style.color);
      if (nc) next.color = nc;
    }
    if (BLOCK_TAGS.has(tag) && spans.length && !spans[spans.length - 1].text.endsWith('\n')) {
      spans.push({ ...style, text: '\n' });
    }
    for (const child of Array.from(el.childNodes)) walk(child, next);
    if (tag === 'DIV' || tag === 'P' || tag === 'LI') {
      if (!spans.length || !spans[spans.length - 1].text.endsWith('\n')) spans.push({ ...style, text: '\n' });
    }
  };
  for (const child of Array.from(root.childNodes)) walk(child, {});
  // trim trailing newline from final block
  while (spans.length && spans[spans.length - 1].text === '\n') spans.pop();
  if (spans.length && spans[spans.length - 1].text.endsWith('\n')) {
    spans[spans.length - 1] = {
      ...spans[spans.length - 1],
      text: spans[spans.length - 1].text.replace(/\n$/, ''),
    };
  }
  return spans.length ? spans : [{ text: '' }];
}

export function spansToPlain(spans: RichSpan[]): string {
  return spans.map((s) => s.text).join('');
}

export function plainToSpans(text: string, base: RichStyle = {}): RichSpan[] {
  return [{ ...base, text }];
}

function runToHtml(s: RichSpan): string {
  let t = s.text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (s.bold) t = `<b>${t}</b>`;
  if (s.italic) t = `<i>${t}</i>`;
  if (s.underline) t = `<u>${t}</u>`;
  if (s.strike) t = `<s>${t}</s>`;
  if (s.highlight) t = `<mark>${t}</mark>`;
  const safeColor = s.color ? normalizeCssColor(s.color) : undefined;
  if (safeColor) t = `<span style="color:${safeColor}">${t}</span>`;
  return t;
}

/** Split spans into newline paragraphs (markers ride on the first run). */
export function splitRichParagraphs(spans: RichSpan[]): RichSpan[][] {
  const paras: RichSpan[][] = [[]];
  for (const s of spans) {
    const parts = s.text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) paras.push([]);
      if (parts[i]) paras[paras.length - 1].push({ ...s, text: parts[i] });
    }
  }
  return paras;
}

export function spansToHtml(spans: RichSpan[]): string {
  const paras = splitRichParagraphs(spans);
  let out = '';
  const stack: Array<'bullet' | 'ordered'> = [];
  const closeTo = (depth: number) => {
    while (stack.length > depth) {
      const t = stack.pop()!;
      out += t === 'bullet' ? '</ul>' : '</ol>';
    }
  };
  for (const para of paras) {
    const head = para.find((p) => p.list);
    const kind = head?.list ?? null;
    if (!kind) {
      closeTo(0);
      out += para.length ? `<div>${para.map(runToHtml).join('')}</div>` : '<div><br></div>';
      continue;
    }
    const depth = Math.max(0, Math.min(head?.listDepth ?? 0, 3));
    closeTo(depth + 1);
    while (stack.length < depth + 1) {
      out += kind === 'bullet' ? '<ul>' : '<ol>';
      stack.push(kind);
    }
    if (stack[stack.length - 1] !== kind) {
      closeTo(depth);
      out += kind === 'bullet' ? '<ul>' : '<ol>';
      stack.push(kind);
    }
    out += `<li>${para.map(runToHtml).join('') || '<br>'}</li>`;
  }
  closeTo(0);
  return out;
}

/** Sanitize arbitrary HTML to the allowlisted rich-text subset. */
export function sanitizeRichHtml(html: string): string {
  if (!html || !html.includes('<')) return html ?? '';
  try {
    const spans = htmlToSpans(html);
    // Empty or plain-only spans produce safe HTML; htmlToSpans already strips disallowed content.
    return spansToHtml(spans);
  } catch {
    return '';
  }
}

/** True when any span differs from the object-level style (needs rich path). */
export function spansAreRich(spans: RichSpan[], base: RichStyle): boolean {
  for (const s of spans) {
    if (Boolean(s.bold) !== Boolean(base.bold)) return true;
    if (Boolean(s.italic) !== Boolean(base.italic)) return true;
    if (Boolean(s.underline) !== Boolean(base.underline)) return true;
    if (Boolean(s.strike) !== Boolean(base.strike)) return true;
    if (Boolean(s.highlight) !== Boolean(base.highlight)) return true;
    if (Boolean(s.list) !== Boolean(base.list)) return true;
    if ((s.listDepth ?? 0) !== (base.listDepth ?? 0)) return true;
    if (s.color && base.color && s.color.toLowerCase() !== base.color.toLowerCase()) return true;
    if (s.color && !base.color) return true;
  }
  return spans.length > 1;
}

/** Keep inline color markup even when it matches the shape-level ink. */
export function htmlStoresRichMarkup(html: string | undefined, spans: RichSpan[], base: RichStyle): boolean {
  if (!html || !html.includes('<')) return false;
  if (spansAreRich(spans, base)) return true;
  return /style\s*=\s*["'][^"']*color|<font[\s>]/i.test(html);
}

export function parseStoredRich(text: string | undefined, html: string | undefined, base: RichStyle): RichSpan[] {
  if (html && html.includes('<')) return htmlToSpans(html);
  return plainToSpans(text ?? '', base);
}

/** Wrap rich spans to `maxWidth`. Whitespace tokens stay attached to the line they fit on. */
export function wrapRichLines(
  spans: RichSpan[],
  maxWidth: number,
  measureRun: (run: RichSpan) => number
): RichSpan[][] {
  const paragraphs: RichSpan[][] = [[]];
  for (const s of spans) {
    const parts = s.text.split('\n');
    for (let pi = 0; pi < parts.length; pi++) {
      if (pi > 0) paragraphs.push([]);
      if (parts[pi].length) paragraphs[paragraphs.length - 1].push({ ...s, text: parts[pi] });
    }
  }
  const out: RichSpan[][] = [];
  for (const para of paragraphs) {
    const lines: RichSpan[][] = [[]];
    let lineW = 0;
    for (const run of para) {
      const words = run.text.split(/(\$[^$]+\$|\s+)/);
      for (const word of words) {
        if (!word) continue;
        const piece: RichSpan = { ...run, text: word };
        const w = measureRun(piece);
        if (lineW && lineW + w > maxWidth && !/^\s+$/.test(word)) {
          lines.push([]);
          lineW = 0;
        }
        lines[lines.length - 1].push(piece);
        lineW += w;
      }
    }
    out.push(...lines);
  }
  return out;
}

export type RichLine = {
  pieces: RichSpan[];
  width: number;
  /** Left indent for list nesting (0 for plain paragraphs). */
  indent: number;
  /** Bullet/number marker drawn before the line's first run (first line only). */
  marker: string | null;
};

const LIST_INDENT_STEP = 1.4;
const LIST_MARKER_GAP = 0.5;

/**
 * Paragraph-aware layout: list paragraphs indent by depth and gain a bullet
 * or auto-number marker on their first visual line. Ordered indices count
 * within contiguous same-kind, same-depth runs (mirrors <ol> numbering).
 */
export function layoutRichLines(
  spans: RichSpan[],
  maxWidth: number,
  measureRun: (run: RichSpan) => number,
  fontSize: number
): RichLine[] {
  const paras = splitRichParagraphs(spans);
  const out: RichLine[] = [];
  let orderedRun = 0;
  let prevKey = '';
  for (const para of paras) {
    const head = para.find((p) => p.list);
    const kind = head?.list ?? null;
    const depth = kind ? Math.max(0, Math.min(head?.listDepth ?? 0, 3)) : 0;
    const key = kind ? `${kind}:${depth}` : '';
    if (kind === 'ordered' && key === prevKey) orderedRun += 1;
    else orderedRun = 1;
    prevKey = kind ? key : '';
    const marker =
      !kind || !para.length ? null : kind === 'bullet' ? '•' : `${orderedRun}.`;
    const indent = kind ? fontSize * (LIST_INDENT_STEP * depth + LIST_MARKER_GAP + 0.9) : 0;
    const lines: RichSpan[][] = [[]];
    let lineW = 0;
    for (const run of para) {
      const words = run.text.split(/(\$[^$]+\$|\s+)/);
      for (const word of words) {
        if (!word) continue;
        const piece: RichSpan = { ...run, text: word };
        const w = measureRun(piece);
        if (lineW && lineW + w > Math.max(8, maxWidth - indent) && !/^\s+$/.test(word)) {
          lines.push([]);
          lineW = 0;
        }
        lines[lines.length - 1].push(piece);
        lineW += w;
      }
    }
    lines.forEach((pieces, li) => {
      let w = 0;
      for (const p of pieces) w += measureRun(p);
      out.push({
        pieces,
        width: w,
        indent,
        marker: li === 0 ? marker : null,
      });
    });
  }
  return out;
}

/** Draw wrapped rich spans. `fontFn` builds a CSS font string for a run. */
export function drawRichBlock(
  ctx: CanvasRenderingContext2D,
  spans: RichSpan[],
  originX: number,
  originY: number,
  maxWidth: number,
  opts: {
    fontSize: number;
    color: string;
    align: 'left' | 'center' | 'right';
    lineHeight: number;
    fontFn: (size: number, style: RichStyle) => string;
    highlightFill?: string;
    maxBottom?: number;
  }
): void {
  const measureRun = (run: RichSpan) => {
    ctx.font = opts.fontFn(opts.fontSize, run);
    return ctx.measureText(run.text).width;
  };

  let y = originY;
  for (const line of layoutRichLines(spans, maxWidth, measureRun, opts.fontSize)) {
    if (opts.maxBottom !== undefined && y > opts.maxBottom) return;
    let markerW = 0;
    if (line.marker) {
      ctx.font = opts.fontFn(opts.fontSize, {});
      markerW = ctx.measureText(line.marker).width + opts.fontSize * LIST_MARKER_GAP;
    }
    const w = line.width + markerW;
    const avail = Math.max(8, maxWidth - line.indent);
    let x =
      opts.align === 'center'
        ? originX + line.indent + (avail - w) / 2
        : opts.align === 'right'
          ? originX + line.indent + avail - w
          : originX + line.indent;
    if (line.marker) {
      ctx.font = opts.fontFn(opts.fontSize, {});
      ctx.fillStyle = opts.color;
      ctx.textBaseline = 'top';
      ctx.fillText(line.marker, x, y);
      x += markerW;
    }
    for (const r of line.pieces) {
      ctx.font = opts.fontFn(opts.fontSize, r);
      const rw = ctx.measureText(r.text).width;
      if (r.highlight && opts.highlightFill) {
        ctx.fillStyle = opts.highlightFill;
        ctx.fillRect(x - 1, y - 1, rw + 2, opts.fontSize * 1.15);
      }
      const runColor = r.color ?? opts.color;
      ctx.fillStyle = runColor;
      ctx.textBaseline = 'top';
      ctx.fillText(r.text, x, y);
      if (r.underline || r.strike) {
        ctx.strokeStyle = runColor;
        ctx.lineWidth = Math.max(1, opts.fontSize / 16);
        if (r.underline) {
          const uy = y + opts.fontSize * 0.95;
          ctx.beginPath();
          ctx.moveTo(x, uy);
          ctx.lineTo(x + rw, uy);
          ctx.stroke();
        }
        if (r.strike) {
          const sy = y + opts.fontSize * 0.55;
          ctx.beginPath();
          ctx.moveTo(x, sy);
          ctx.lineTo(x + rw, sy);
          ctx.stroke();
        }
      }
      x += rw;
    }
    y += opts.lineHeight;
  }
}
