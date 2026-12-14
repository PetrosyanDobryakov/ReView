import type { Engine } from '../engine/Engine';
import { fileToDocPages } from './docImport';
import {
  addPage,
  currentPageId,
  getCurrentBoardId,
  listPages,
  patchShape,
  setCurrentPage,
} from './store';
import { docPageCount, docPageUrl, getImage, type ShapeBox, type ShapeView } from './shapes';
import { jpegsToPdf } from './exportVector';

/**
 * PDF documents live on the same board storage as endless boards, but every
 * board page holds exactly one locked single-page `doc` shape — the paper.
 * Annotations are ordinary shapes above it, so tools, undo, and P2P sync
 * keep working unchanged. Export renders each paper region and binds the
 * pages back into one multi-page PDF locally.
 */

export const PDF_PAGE_RATIO = 1240 / 1754;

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
 * Put one paper sheet on the board: reuse the current page when it is empty,
 * otherwise open a fresh board page first. The paper is locked so it behaves
 * like document paper instead of a draggable picture.
 */
async function placePaper(engine: Engine, dataUrl: string, ratio: number): Promise<string | null> {
  const boardId = getCurrentBoardId();
  if (engine.views.size > 0) addPage();
  if (getCurrentBoardId() !== boardId) return null;
  const pageId = currentPageId();
  const id = await engine.addDocument(
    [dataUrl],
    ratio,
    { x: engine.camera.x, y: engine.camera.y },
    pageId
  );
  if (!id || !engine.alive || getCurrentBoardId() !== boardId) return id;
  try {
    patchShape(id, { locked: true });
  } catch {
    /* paper stays movable — never fail the import over the lock */
  }
  return id;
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
  const { pages, ratio, truncated } = await fileToDocPages(file);
  if (getCurrentBoardId() !== boardId || !engine.alive) return { added: 0, truncated: false };
  let added = 0;
  for (const page of pages) {
    if (getCurrentBoardId() !== boardId || !engine.alive) break;
    const id = await placePaper(engine, page, ratio || PDF_PAGE_RATIO);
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

function paperBox(engine: Engine): ShapeBox | null {
  const paper = findPaper(engine);
  if (paper) return { x: paper.x, y: paper.y, w: paper.w, h: paper.h };
  return engine.contentBox();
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
  const rendered: Array<{ jpeg: Uint8Array; width: number; height: number }> = [];
  try {
    for (const pid of pages) {
      try {
        if (currentPageId() !== pid) setCurrentPage(pid);
        engine.resetToPage();
        await warmPaperImage(engine);
        const box = paperBox(engine);
        if (!box) continue;
        const result = await engine.exportPdf(box, {
          scale: 2,
          quality: 0.85,
          background: '#ffffff',
        });
        if (!result) continue;
        rendered.push({
          jpeg: new Uint8Array(await result.blob.arrayBuffer()),
          width: result.width,
          height: result.height,
        });
      } catch {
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
