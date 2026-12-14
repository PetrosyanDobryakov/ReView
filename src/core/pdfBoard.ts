import type { Engine } from '../engine/Engine';
import { fileToDocPages, type PdfPageLink, type PdfPageText } from './docImport';
import {
  addPage,
  addShape,
  board,
  currentPageId,
  getCurrentBoardId,
  listPages,
  order,
  patchShape,
  readShape,
  removeShapes,
  setCurrentPage,
} from './store';
import { docPageCount, docPageUrl, getImage, parseDocText, type ShapeView } from './shapes';
import { jpegsToPdf } from './exportVector';

/**
 * PDF documents live on the same board storage as endless boards, but every
 * board page holds exactly one locked single-page `doc` shape — the paper.
 * Annotations are ordinary shapes above it, so tools, undo, and P2P sync
 * keep working unchanged. Export renders each paper region and binds the
 * pages back into one multi-page PDF locally.
 */

export const PDF_PAGE_RATIO = 1240 / 1754;

/** Document paper width in world units — roomy enough that default pen
 *  strokes read as fine handwriting, not markers. */
export const PDF_PAPER_W = 1100;

type StagedPdfInit = { kind: 'blank' } | { kind: 'file'; file: File };

const stagedInits = new Map<string, StagedPdfInit>();

/** Home → board handoff: the new PDF board should start with one blank page. */
export function stagePdfBlank(boardId: string): void {
  stagedInits.set(boardId, { kind: 'blank' });
}

/** Home → board handoff: the new PDF board should import this file. */
export function stagePdfFile(boardId: string, file: File): void {
  stagedInits.set(boardId, { kind: 'file', file });
}

/** Take (and clear) the pending init for a board, if any. */
export function takeStagedPdf(boardId: string): StagedPdfInit | null {
  const init = stagedInits.get(boardId) ?? null;
  if (init) stagedInits.delete(boardId);
  return init;
}

let blankUrl: string | null = null;

/** Small white JPEG used as the paper of a blank PDF page. */
export function blankPageDataUrl(): string {
  if (blankUrl) return blankUrl;
  const c = document.createElement('canvas');
  c.width = 248;
  c.height = 351;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    try {
      blankUrl = c.toDataURL('image/jpeg', 0.9);
    } catch {
      blankUrl = null;
    }
  }
  if (!blankUrl) {
    // 1px white JPEG fallback — never blank, never throws.
    blankUrl =
      'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsPDAsMDRDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAz/2wBDAQcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBz/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCwAA8A/9k=';
  }
  return blankUrl;
}

/**
 * Put one paper sheet on the board: reuse the current page when the store
 * shows it empty, otherwise open a fresh board page first. The paper is
 * locked so it behaves like document paper instead of a draggable picture.
 * Normalized hyperlink regions ride along as world-coord `linksJson`.
 *
 * NOTE: emptiness is read from the store, never from engine views — views
 * load lazily and misread a fresh board as "always empty", which used to
 * stack every imported page onto a single board page.
 */
async function placePaper(
  engine: Engine,
  dataUrl: string,
  ratio: number,
  pageLinks?: PdfPageLink[],
  pageText?: PdfPageText[]
): Promise<string | null> {
  const boardId = getCurrentBoardId();
  if (!storePageEmpty(currentPageId())) addPage();
  if (getCurrentBoardId() !== boardId) return null;
  const pageId = currentPageId();
  const id = await engine.addDocument(
    [dataUrl],
    ratio,
    { x: engine.camera.x, y: engine.camera.y },
    pageId,
    PDF_PAPER_W
  );
  if (!id || !engine.alive || getCurrentBoardId() !== boardId) return id;
  try {
    const patches: { locked?: boolean; linksJson?: string; textJson?: string } = { locked: true };
    const paper = engine.views.get(id);
    if (paper && pageLinks?.length) {
      const world = pageLinks
        .slice(0, 200)
        .map((l) => ({
          x: paper.x + l.x * paper.w,
          y: paper.y + l.y * paper.h,
          w: l.w * paper.w,
          h: l.h * paper.h,
          url: l.url,
        }))
        .filter((l) => l.w > 1 && l.h > 1);
      if (world.length) patches.linksJson = JSON.stringify(world);
    }
    if (pageText?.length) {
      const lines = pageText.slice(0, 2000).filter((t) => t.text && t.w > 0 && t.h > 0 && t.size > 0);
      if (lines.length) {
        const json = JSON.stringify(lines);
        if (json.length <= 262144) patches.textJson = json;
      }
    }
    patchShape(id, patches);
  } catch {
    /* paper stays usable — lock/links are best-effort */
  }
  return id;
}

/** Largest single-page doc in views — the paper sheet. Exported for overlays. */
export function findPaperShape(engine: Engine): ShapeView | null {
  return findPaper(engine);
}

/** True when no shape key lives on the given board page (store-level fact). */
export function storePageEmpty(pageId: string): boolean {
  if (pageId === 'main') {
    for (const key of board.keys()) if (!key.includes(':')) return false;
    return true;
  }
  const prefix = pageId + ':';
  for (const key of board.keys()) if (key.startsWith(prefix)) return false;
  return true;
}

function keyPage(key: string): string {
  const i = key.indexOf(':');
  return i < 0 ? 'main' : key.slice(0, i);
}

function keyBareId(key: string): string {
  const i = key.indexOf(':');
  return i < 0 ? key : key.slice(i + 1);
}

/**
 * Heal for boards imported while placement still read engine views: every
 * page stacked onto a single board page. Extra single-page papers move to
 * fresh pages; annotations stay where the user drew them, with the kept
 * paper. Idempotent — a healthy board is a no-op.
 */
export function healStackedPapers(engine: Engine): boolean {
  const boardId = getCurrentBoardId();
  let groups: Map<string, string[]>;
  try {
    groups = new Map<string, string[]>();
    for (const key of board.keys()) {
      let v: ShapeView | null = null;
      try {
        const m = board.get(key);
        if (!m) continue;
        v = readShape(m as never) as ShapeView | null;
      } catch {
        continue;
      }
      if (!v || v.type !== 'doc' || docPageCount(v) !== 1) continue;
      const page = keyPage(key);
      const list = groups.get(page);
      if (list) list.push(key);
      else groups.set(page, [key]);
    }
  } catch {
    return false;
  }
  let orderArr: string[] = [];
  try {
    orderArr = order.toArray();
  } catch {
    return false;
  }
  const rank = (key: string): number => {
    const i = orderArr.indexOf(key);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  let healed = false;
  const startPage = currentPageId();
  try {
    for (const [, keys] of groups) {
      if (keys.length < 2) continue;
      if (getCurrentBoardId() !== boardId) break;
      const sorted = [...keys].sort((a, b) => rank(a) - rank(b));
      for (let i = 1; i < sorted.length; i++) {
        const oldKey = sorted[i]!;
        // Y.Map instances cannot move between keys (re-integrating an
        // integrated type crashes), so snapshot the shape, copy it through
        // addShape, and delete the original.
        let snapshot: ShapeView | null = null;
        try {
          const m = board.get(oldKey);
          if (!m) continue;
          snapshot = readShape(m as never) as ShapeView;
        } catch {
          continue;
        }
        const at = order.toArray().indexOf(oldKey);
        addPage();
        if (getCurrentBoardId() !== boardId) break;
        try {
          const made = addShape({ ...snapshot, id: keyBareId(oldKey) }, currentPageId());
          removeShapes([oldKey]);
          // Keep the paper at the original z position, not on top.
          const arr = order.toArray();
          const cur = arr.indexOf(made);
          if (cur >= 0) order.delete(cur, 1);
          const dst = at >= 0 ? Math.min(at, order.length) : order.length;
          order.insert(dst, [made]);
        } catch {
          continue;
        }
        healed = true;
      }
    }
  } catch {
    /* partial heal still beats a stacked board */
  } finally {
    try {
      if (getCurrentBoardId() === boardId) {
        if (currentPageId() !== startPage) setCurrentPage(startPage);
        engine.resetToPage();
      }
    } catch {
      /* ignore */
    }
  }
  return healed;
}

/** Append one blank A4 page to a PDF board. */
export async function addBlankPdfPage(engine: Engine): Promise<string | null> {
  return placePaper(engine, blankPageDataUrl(), PDF_PAGE_RATIO);
}

export interface PdfImportResult {
  added: number;
  truncated: boolean;
}

/** Import every page of a PDF file as locked paper sheets (appended at the end). */
export async function importPdfFile(engine: Engine, file: File): Promise<PdfImportResult> {
  const boardId = getCurrentBoardId();
  const { pages, ratio, truncated, links, text } = await fileToDocPages(file);
  if (getCurrentBoardId() !== boardId || !engine.alive) return { added: 0, truncated: false };
  let added = 0;
  for (let i = 0; i < pages.length; i++) {
    if (getCurrentBoardId() !== boardId || !engine.alive) break;
    const id = await placePaper(engine, pages[i]!, ratio || PDF_PAGE_RATIO, links[i], text[i]);
    if (id) added += 1;
  }
  return { added, truncated: Boolean(truncated) };
}

/** Largest single-page doc on the current board page — the paper sheet. */
function findPaper(engine: Engine): ShapeView | null {
  let best: ShapeView | null = null;
  let bestArea = 0;
  for (const v of engine.views.values()) {
    if (v.type !== 'doc' || docPageCount(v) !== 1) continue;
    const area = Math.max(0, v.w) * Math.max(0, v.h);
    if (!best || area > bestArea) {
      best = v;
      bestArea = area;
    }
  }
  return best;
}

/** Best-effort decode wait so exports never catch a half-loaded paper image. */
async function warmPaperImage(engine: Engine): Promise<void> {
  try {
    const paper = findPaper(engine);
    if (!paper) return;
    const url = docPageUrl(paper, 0);
    if (!url) return;
    const img = getImage(url);
    if (!img) return;
    if (img.complete && img.naturalWidth > 0) return;
    await Promise.race([
      (async () => {
        try {
          if (typeof img.decode === 'function') await img.decode();
        } catch {
          /* fall through to the timeout */
        }
      })(),
      new Promise<void>((resolve) => window.setTimeout(resolve, 4000)),
    ]);
  } catch {
    /* export proceeds with whatever is loaded */
  }
}

/** Let page-switch listeners settle, then confirm the engine shows `pid`. */
async function settleOnPage(engine: Engine, pid: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (currentPageId() !== pid) setCurrentPage(pid);
      engine.resetToPage();
    } catch {
      return false;
    }
    await new Promise<void>((resolve) => {
      try {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      } catch {
        resolve();
      }
    });
    if (engineViewsOnPage(engine, pid)) return true;
  }
  return engineViewsOnPage(engine, pid);
}

/** True when loaded views belong to `pid` (never export a stale page twice). */
function engineViewsOnPage(engine: Engine, pid: string): boolean {
  try {
    let count = 0;
    for (const key of engine.views.keys()) {
      count++;
      const onPage = pid === 'main' ? !key.includes(':') : key.startsWith(pid + ':');
      if (!onPage) return false;
    }
    return count > 0;
  } catch {
    return false;
  }
}

function sanitizeFileName(name: string): string {
  const clean = name.trim().replace(/[\\/:*?"<>|]/g, '').slice(0, 60);
  return clean || 'document';
}

export interface PdfExportResult {
  ok: boolean;
  pages: number;
}

/**
 * Render every board page (paper + annotations) and download one multi-page
 * PDF. The viewer is left exactly where it was, on the page it started on.
 */
export async function exportPdfBoard(engine: Engine, boardName: string): Promise<PdfExportResult> {
  const pages = listPages();
  if (!pages.length) return { ok: false, pages: 0 };
  const savedPage = currentPageId();
  const rendered: Array<{
    jpeg: Uint8Array;
    width: number;
    height: number;
    text?: Array<{ x: number; y: number; w: number; h: number; size: number; text: string }>;
  }> = [];
  let skipped = 0;
  try {
    for (const pid of pages) {
      try {
        if (!(await settleOnPage(engine, pid))) {
          skipped += 1;
          continue;
        }
        await warmPaperImage(engine);
        const paper = findPaper(engine);
        const box = paper
          ? { x: paper.x, y: paper.y, w: paper.w, h: paper.h }
          : engine.contentBox();
        if (!box) {
          skipped += 1;
          continue;
        }
        // Render at the paper raster's native pixels (never upscale mush):
        // a 3x-imported sheet exports ~1:1, older 2x sheets at their own size.
        let scale = 3;
        try {
          if (paper) {
            const url = docPageUrl(paper, 0);
            const img = url ? getImage(url) : null;
            if (img && img.naturalWidth > 0 && box.w > 0) {
              scale = Math.min(4, Math.max(2, img.naturalWidth / box.w));
            }
          }
        } catch {
          /* fall back to scale 3 */
        }
        const result = await engine.exportPdf(box, {
          scale,
          quality: 0.95,
          background: '#ffffff',
        });
        if (!result) {
          skipped += 1;
          continue;
        }
        rendered.push({
          jpeg: new Uint8Array(await result.blob.arrayBuffer()),
          width: result.width,
          height: result.height,
          // Text is normalized to the paper; the raster has a 4-unit pad
          // around it, so rebase to box coords before embedding.
          text: paper
            ? parseDocText(paper).map((l) => ({
                x: (l.x * paper.w + 4) / (paper.w + 8),
                y: (l.y * paper.h + 4) / (paper.h + 8),
                w: (l.w * paper.w) / (paper.w + 8),
                h: (l.h * paper.h) / (paper.h + 8),
                size: (l.size * paper.w) / (paper.w + 8),
                text: l.text,
              }))
            : undefined,
        });
      } catch {
        skipped += 1;
        /* one bad page must not kill the whole document */
      }
    }
  } finally {
    try {
      if (currentPageId() !== savedPage) setCurrentPage(savedPage);
      engine.resetToPage();
    } catch {
      /* viewer restore is best-effort */
    }
  }
  if (!rendered.length) return { ok: false, pages: 0 };
  try {
    const pdf = jpegsToPdf(rendered);
    const blob = new Blob([pdf], { type: 'application/pdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${sanitizeFileName(boardName)}.pdf`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 8000);
    return { ok: true, pages: rendered.length };
  } catch {
    return { ok: false, pages: 0 };
  }
}
