import { require2dContext } from './canvas2d';

/** Convert PDF/TXT files into page images (data URLs) for the 'doc' shape. */

export const DOC_MAX_PAGES = 60;
const PAGE_W = 1240;
const PAGE_H = 1754;
/** Import raster scale: paper sheets render at 3x so handwriting stays crisp deep into zoom. */
const IMPORT_SCALE = 3;
const IMPORT_JPEG_QUALITY = 0.88;

export class DocImportTruncatedError extends Error {
  readonly pages: string[];
  readonly ratio: number;
  constructor(pages: string[], ratio: number) {
    super('document truncated');
    this.name = 'DocImportTruncatedError';
    this.pages = pages;
    this.ratio = ratio;
  }
}

function pageCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = PAGE_W;
  c.height = PAGE_H;
  return c;
}

async function pdfPages(file: File): Promise<{ pages: string[]; truncated: boolean; links: PdfPageLink[][]; text: PdfPageText[][] }> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  try {
    const truncated = pdf.numPages > DOC_MAX_PAGES;
    const count = Math.min(pdf.numPages, DOC_MAX_PAGES);
    const pages: string[] = [];
    const links: PdfPageLink[][] = [];
    const text: PdfPageText[][] = [];
    for (let i = 1; i <= count; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1 });
      const scale = Math.min(PAGE_W / viewport.width, PAGE_H / viewport.height) * IMPORT_SCALE;
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = require2dContext(canvas);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      pages.push(canvas.toDataURL('image/jpeg', IMPORT_JPEG_QUALITY));
      links.push(await pageLinks(page, vp));
      text.push(await pageText(page, vp));
    }
    return { pages, truncated, links, text };
  } finally {
    try {
      await pdf.destroy();
    } catch {
      /* ignore */
    }
  }
}

export interface DocPages {
  pages: string[];
  ratio: number;
  truncated?: boolean;
  /** Hyperlink regions per page, normalized 0..1 from the top-left of the page. */
  links: PdfPageLink[][];
  /** Selectable text lines per page, normalized 0..1 from the top-left. */
  text: PdfPageText[][];
}

/** Clickable region on an imported PDF page (normalized 0..1, top-left origin). */
export interface PdfPageLink {
  x: number;
  y: number;
  w: number;
  h: number;
  url: string;
}

/** Selectable text line on an imported PDF page (normalized 0..1, top-left origin). */
export interface PdfPageText {
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  text: string;
}

const MAX_LINKS_PER_PAGE = 200;

function cleanLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const url = raw.trim().slice(0, 2000);
  if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) return url;
  return null;
}

/** Selectable text lines of a page (normalized 0..1, top-left origin). Never throws. */
async function pageText(
  page: {
    getTextContent: () => Promise<{ items?: unknown[] }>;
  },
  vp: { width: number; height: number; scale: number; transform: number[] }
): Promise<PdfPageText[]> {
  const MAX_LINES = 2000;
  try {
    const content = await page.getTextContent();
    const items = Array.isArray(content?.items) ? content.items : [];
    const vt = Array.isArray(vp.transform) && vp.transform.length >= 6 ? vp.transform : null;
    if (!vt || !(vp.scale > 0)) return [];
    // Item transforms live in default user space — compose with the viewport.
    const toCss = (x: number, y: number): [number, number] => [
      vt[0]! * x + vt[2]! * y + vt[4]!,
      vt[1]! * x + vt[3]! * y + vt[5]!,
    ];
    const out: PdfPageText[] = [];
    for (const it of items) {
      if (out.length >= MAX_LINES) break;
      if (!it || typeof it !== 'object') continue;
      const rec = it as Record<string, unknown>;
      if (typeof rec.str !== 'string' || !rec.str) continue;
      const tr = rec.transform;
      if (!Array.isArray(tr) || tr.length < 6) continue;
      const nums = (tr as unknown[]).slice(0, 6).map(Number);
      if (nums.some((n) => !Number.isFinite(n))) continue;
      // Baseline start, in CSS px, top-left origin.
      const [cx, baseY] = toCss(nums[4]!, nums[5]!);
      const height = typeof rec.height === 'number' && Number.isFinite(rec.height) ? rec.height : 0;
      const cssH = (height > 0 ? height : Math.abs(nums[0]!) * 1.2) * vp.scale;
      if (!(cssH > 0.5)) continue;
      const cssSize = Math.abs(nums[0]!) * vp.scale;
      const x = cx / vp.width;
      const y = (baseY - cssH) / vp.height;
      if (!(cssSize > 0.3)) continue;
      const roughW = Math.max(1, rec.str.length * cssSize * 0.55);
      out.push({
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
        w: Math.max(0, Math.min(1 - x, roughW / vp.width)),
        h: Math.max(0, Math.min(1 - y, cssH / vp.height)),
        size: Math.max(0, Math.min(0.2, cssSize / vp.width)),
        text: rec.str.slice(0, 500),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** PDF Link annotations → normalized page rects (viewport aware, never throws). */
async function pageLinks(
  page: {
    getAnnotations: () => Promise<unknown[]>;
  },
  vp: { width: number; height: number; convertToViewportRectangle: (r: number[]) => number[] }
): Promise<PdfPageLink[]> {
  try {
    const annots = await page.getAnnotations();
    if (!Array.isArray(annots)) return [];
    const out: PdfPageLink[] = [];
    for (const a of annots) {
      if (out.length >= MAX_LINKS_PER_PAGE) break;
      if (!a || typeof a !== 'object') continue;
      const rec = a as Record<string, unknown>;
      if (rec.subtype !== 'Link') continue;
      const url = cleanLinkUrl(rec.url);
      if (!url) continue;
      const rect = rec.rect;
      if (!Array.isArray(rect) || rect.length !== 4) continue;
      const nums = (rect as unknown[]).map(Number);
      if (nums.some((n) => !Number.isFinite(n))) continue;
      let viewRect: number[];
      try {
        viewRect = vp.convertToViewportRectangle(nums as [number, number, number, number]);
      } catch {
        continue;
      }
      if (!viewRect || viewRect.length !== 4) continue;
      const [ax, ay, bx, by] = viewRect as [number, number, number, number];
      const x = Math.min(ax, bx) / vp.width;
      const y = Math.min(ay, by) / vp.height;
      const w = Math.abs(bx - ax) / vp.width;
      const h = Math.abs(by - ay) / vp.height;
      if (!(w > 0.001) || !(h > 0.001)) continue;
      out.push({
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
        w: Math.max(0, Math.min(1 - x, w)),
        h: Math.max(0, Math.min(1 - y, h)),
        url,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    if (!raw) {
      lines.push('');
      continue;
    }
    let line = '';
    for (const word of raw.split(' ')) {
      if (ctx.measureText(word).width > maxWidth) {
        if (line) {
          lines.push(line);
          line = '';
        }
        let chunk = '';
        for (const ch of word) {
          const next = chunk + ch;
          if (chunk && ctx.measureText(next).width > maxWidth) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk = next;
          }
        }
        line = chunk;
        continue;
      }
      const next = line ? line + ' ' + word : word;
      if (ctx.measureText(next).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

async function txtPages(file: File): Promise<DocPages> {
  const text = await file.text();
  const canvas = pageCanvas();
  const ctx = require2dContext(canvas);
  const margin = 96;
  const font = '28px "Space Grotesk", Onest, "Segoe UI", system-ui, sans-serif';
  ctx.font = font;
  const lineHeight = 42;
  const maxLines = Math.floor((PAGE_H - margin * 2) / lineHeight);
  const lines = wrapText(ctx, text, PAGE_W - margin * 2);
  const pages: string[] = [];
  let truncated = false;
  for (let start = 0; start < lines.length || pages.length === 0; start += maxLines) {
    if (pages.length >= DOC_MAX_PAGES) {
      truncated = start < lines.length;
      break;
    }
    const chunk = lines.slice(start, start + maxLines);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    ctx.fillStyle = '#1c1c1a';
    ctx.font = font;
    ctx.textBaseline = 'top';
    chunk.forEach((line, i) => ctx.fillText(line, margin, margin + i * lineHeight));
    pages.push(canvas.toDataURL('image/png'));
    if (start + maxLines >= lines.length) break;
  }
  return { pages, ratio: PAGE_W / PAGE_H, truncated, links: pages.map(() => []), text: pages.map(() => []) };
}

export async function fileToDocPages(file: File): Promise<DocPages> {
  const name = file.name.toLowerCase();
  const isPdf = name.endsWith('.pdf') || file.type === 'application/pdf';
  const isTxt =
    name.endsWith('.txt') || file.type === 'text/plain' || (file.type.startsWith('text/') && !isPdf);
  if (!isPdf && !isTxt) {
    throw new Error('unsupported document type');
  }
  let pages: string[];
  let ratio = PAGE_W / PAGE_H;
  let truncated = false;
  let linkPages: PdfPageLink[][] = [];
  let textPages: PdfPageText[][] = [];
  if (isPdf) {
    const result = await pdfPages(file);
    pages = result.pages;
    truncated = result.truncated;
    linkPages = result.links;
    textPages = result.text;
    ratio = await firstPageRatio(pages);
  } else {
    const txt = await txtPages(file);
    pages = txt.pages;
    ratio = txt.ratio;
    truncated = Boolean(txt.truncated);
    linkPages = txt.pages.map(() => []);
    textPages = txt.pages.map(() => []);
  }
  return { pages, ratio, truncated, links: linkPages, text: textPages };
}

async function firstPageRatio(pages: string[]): Promise<number> {
  if (!pages.length) return PAGE_W / PAGE_H;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth / img.naturalHeight || PAGE_W / PAGE_H);
    img.onerror = () => resolve(PAGE_W / PAGE_H);
    img.src = pages[0];
  });
}
