import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { COLORS, defaultFontSizeFor, docPageIndex, shapeHasTextField, relativeLuminance, tableGrid, themeFor } from '../core/shapes';
import type { ShapeView, ShapeType } from '../core/shapes';
import { bumpBoardUpdated, flushBoardUpdated, getBoard, isBoardPersistedLocally } from '../core/boards';
import { loadUser } from './user';
import { readPrefs, writePrefs, readBoardPaper, writeBoardPaper, readBoardGrid, writeBoardGrid } from '../core/prefs';
import { attachSync, detachSync, fetchBlobFromPeers, hasDistinctRemoteCollaborators, hasRemoteCollaborators, isAwarenessLeader, onPeerLinkOpen, publishBoardView, publishDraft, publishErasePreview, publishSelection, setBlobSource } from '../net';
import { attachDesktopMirror } from './desktopBoards';
import { flushIndexedDbPersistence, withIdbTimeout } from './idbFlush';
import { attachDocBlobs, attachImageBlobs, clearBlobMisses, collectBlobHashes, collectLegacyMedia, mediaBlobStore, prefetchBlobs, setRemoteBlobFetcher } from './mediaBlobs';
import { canControlMedia, parseRoles, type MediaRole } from './mediaRoles';
export type { MediaRole } from './mediaRoles';
import {
  boardHadRemoteCollaborators,
  compactSavesEnough,
  hasOtherLocalReplicas,
  lastRemotePeerAt,
  noteDistinctRemote,
  remotePeerRecentlySeen,
  startReplicaHeartbeat,
  stopReplicaHeartbeat,
} from './compactGuard';
import { netLog } from '../net/log';
import { sanitizeRichHtml } from './richText';
import {
  POINTS_SPACE_LOCAL,
  POINTS_SPACE_META,
  toLocalPoints,
  toWorldPoints,
} from './pointsSpace';
import {
  beginWriteGesture,
  configureWriteGate,
  endWriteGesture,
  enqueuePatch,
  enqueuePatches,
  flushNow as flushWriteGate,
  closeWriteGate,
  isWriteGestureActive,
  type PatchBatch,
} from './writeGate';

export const LOCAL_ORIGIN = 'local';
/** Geometry follow-up (remeasure after undo) — not captured on the undo stack. */
export const LAYOUT_ORIGIN = 'layout';
const LEGACY_MIGRATION_KEY = 'review-v1-migrated';

// --- per-board state ---
let currentBoardId: string | null = null;
export let doc = new Y.Doc({ gc: false } as unknown as Record<string, unknown>);
export let board = doc.getMap<Y.Map<unknown>>('shapes');
export let meta = doc.getMap('meta');
export let order = doc.getArray<string>('order');
export let pages = doc.getArray<string>('pages');
/** Synced page display names (pageId → custom name). Untouched by undo. */
export let pageNames = doc.getMap<string>('pageNames');
let pagesObserved = false;
const pageListeners = new Set<() => void>();
const pageListListeners = new Set<() => void>();
const activePageListeners = new Set<() => void>();
export let undoManager = new Y.UndoManager([board, order, pages], {
  trackedOrigins: new Set([LOCAL_ORIGIN]),
  captureTimeout: 200,
});
/**
 * Undo depth. This Yjs build has no undoStackSize option, and an unbounded
 * stack pins every version of huge point arrays in memory. Trimmed oldest
 * first at each gesture end; dropping old items never affects newer undo.
 */
export const UNDO_DEPTH = 100;

function capUndoStack(): void {
  try {
    const um = undoManager as unknown as { undoStack?: unknown[]; redoStack?: unknown[] };
    if (Array.isArray(um.undoStack) && um.undoStack.length > UNDO_DEPTH) {
      um.undoStack.splice(0, um.undoStack.length - UNDO_DEPTH);
    }
    if (Array.isArray(um.redoStack) && um.redoStack.length > UNDO_DEPTH) {
      um.redoStack.splice(0, um.redoStack.length - UNDO_DEPTH);
    }
  } catch {
    /* best effort */
  }
}
export let persistence: IndexeddbPersistence | null = null;

let lastDocLog = 0;
/**
 * Running doc-byte estimate: every applied update adds its wire size.
 * Replaces a full Y.encodeStateAsUpdate on the hot path (the auto-compact
 * check used to encode the whole doc on every IndexedDB sync). Conservative
 * (deletes never shrink it); compactBoard recalibrates with exact numbers.
 */
let estDocBytes = 0;

/** Approximate live doc bytes without encoding. */
export function docByteEstimate(): number {
  return estDocBytes;
}
function logDocUpdate(size: number, origin: unknown, tr?: unknown): void {
  if (typeof size === 'number' && size > 0) estDocBytes += size;
  boardMediaRefs = null;
  // A peer's edit may reference media this device does not hold yet.
  if (origin !== LOCAL_ORIGIN && !(origin instanceof IndexeddbPersistence)) scheduleMediaPrefetch();
  const now = Date.now();
  if (now - lastDocLog < 1000) return;
  lastDocLog = now;
  try {
    const changed =
      tr && typeof (tr as { changedParentTypes?: Map<unknown, unknown> }).changedParentTypes !== 'undefined'
        ? Array.from((tr as { changedParentTypes: Map<unknown, unknown> }).changedParentTypes.values()).map((v) => String((v as { constructor?: { name?: string } })?.constructor?.name ?? v))
        : [];
    netLog.debug('yjs doc update (throttled)', () => ({
      size,
      origin: String(origin ?? 'remote'),
      boardId: currentBoardId,
      shapes: board.size,
      orderLen: order.length,
      pagesLen: pages.length,
      metaKeys: Array.from(meta.keys()).join(','),
      changed: changed.join(','),
    }));
  } catch {}
}
function attachDocLog(): void {
  doc.on('update', (u: Uint8Array, o: unknown, _d: unknown, tr: unknown) => logDocUpdate(u.length, o, tr));
}
attachDocLog();

function boardPersistenceKey(id: string): string {
  return `review-v1-${id}`;
}

function pageKey(id: string | null): string {
  return id ? `review-page-${id}` : 'review-page';
}

export function getCurrentBoardId(): string | null {
  return currentBoardId;
}

function shouldPersist(boardId: string): boolean {
  return isBoardPersistedLocally(getBoard(boardId));
}

/** Desktop app: stops the board-file mirror (flushes the last edit first). */
let stopDesktopMirror: () => void = () => {};

function attachPersistence(boardId: string): void {
  persistence = new IndexeddbPersistence(boardPersistenceKey(boardId), doc);
  stopDesktopMirror();
  // The mirror worker is exact only from an empty doc (or a seed): a board
  // attached with content and no seed takes one sync encode at first save.
  const hasContent = board.size > 0 || order.length > 0 || meta.size > 0;
  stopDesktopMirror = attachDesktopMirror(doc, boardId, { hasContent });
  const onSynced = () => {
    ensurePages();
    syncActivePageFromStorage();
    ensureOrder();
    migratePaper();
    migratePointsSpace();
    emitBoardReady();
    // ponytail: auto-compact huge tombstone-bloated boards (gc:false never frees deletes)
    // e.g. bmtag6hutf6x9 was 372MB with 8 shapes after mass delete
    void maybeAutoCompact();
    // Stage 2: move legacy dataURL bytes into the blob store (background, best-effort).
    maybeMigrateBoardMedia();
    scheduleMediaPrefetch();
  };
  if ((persistence as unknown as { synced: boolean }).synced) {
    onSynced();
  }
  persistence.on('synced', onSynced);
}

let compactInFlight = false;

function compactHasLiveReplica(): boolean {
  if (!currentBoardId) return false;
  if (hasDistinctRemoteCollaborators()) {
    noteDistinctRemote(currentBoardId);
    return true;
  }
  // Other tabs of this user: live awareness blocks compact, but must not latch history.
  if (hasRemoteCollaborators()) return true;
  if (hasOtherLocalReplicas(currentBoardId)) return true;
  if (remotePeerRecentlySeen(currentBoardId)) return true;
  return false;
}

/** Heuristic: trigger compaction when Y.Doc is bloated vs live content. */
async function maybeAutoCompact(): Promise<void> {
  if (!currentBoardId || !persistence || compactInFlight) return;
  try {
    // The sticky latch (boards that ever saw a distinct remote) is honored
    // only when the auto-compact setting is off. With the setting on
    // (default), solo boards compact anyway: the rewrite mints fresh item
    // IDs, so a stale peer that rejoins asks for (and sends) a full diff.
    // That catch-up converges through the bulk lanes (live traffic jumps
    // ahead; duplicate bulk replies are skipped while the backlog drains),
    // and same-shape edits on both sides resolve per key. Live replicas
    // always block — compacting under them would fork every live stroke.
    if (boardHadRemoteCollaborators(currentBoardId) && !readPrefs().autoCompact) {
      netLog.info('autoCompact skipped (board had remote collaborators)', () => ({ boardId: currentBoardId }));
      return;
    }
    if (compactHasLiveReplica()) {
      netLog.info('autoCompact skipped (replicas present)', () => ({ boardId: currentBoardId }));
      return;
    }
    // Never rebuild mid-gesture: the before/after encodes block the pointer.
    if (isWriteGestureActive()) return;
    const before = estDocBytes;
    const liveShapes = board.size;
    // thresholds: compact if >4MB total, or empty board with >1MB tombstones
    const should = before > 4 * 1024 * 1024 || (liveShapes === 0 && before > 1 * 1024 * 1024) || (liveShapes < 20 && before > 8 * 1024 * 1024);
    if (!should) return;
    netLog.info('autoCompact check', () => ({ boardId: currentBoardId, before, liveShapes }));
    const res = await compactBoard();
    if (res.didCompact) netLog.info('autoCompact done', () => res);
  } catch (e) {
    netLog.warn('autoCompact failed', () => ({ err: String(e) }));
  }
}

// --- Media over P2P: serve our blobs to peers, fetch what we lack ---
/** Wait for edits to settle before scanning the board for missing media. */
const MEDIA_PREFETCH_DELAY_MS = 2_000;
let mediaPrefetchTimer: ReturnType<typeof setTimeout> | null = null;
let mediaPrefetchBusy = false;
let mediaPrefetchAgain = false;
/** Hashes confirmed in the local store (the store is shared by all boards). */
const mediaHave = new Set<string>();

/** Hashes the open board references (rebuilt after any doc change). */
let boardMediaRefs: { boardId: string | null; hashes: Set<string> } | null = null;

// Peers get only media this board uses: the store is shared by every board,
// and a peer must not learn what else this device holds.
setBlobSource(async (hash) => {
  if (!boardMediaRefs || boardMediaRefs.boardId !== currentBoardId) {
    boardMediaRefs = { boardId: currentBoardId, hashes: new Set(collectBlobHashes(board.entries())) };
  }
  return boardMediaRefs.hashes.has(hash) ? mediaBlobStore().get(hash) : null;
});
setRemoteBlobFetcher((hash) => fetchBlobFromPeers(hash));
onPeerLinkOpen(() => {
  clearBlobMisses();
  scheduleMediaPrefetch();
});

/** Keep a full local copy of the board's media (debounced, one run at a time). */
function scheduleMediaPrefetch(delay = MEDIA_PREFETCH_DELAY_MS): void {
  if (!currentBoardId || mediaPrefetchTimer) return;
  mediaPrefetchTimer = setTimeout(() => {
    mediaPrefetchTimer = null;
    void runMediaPrefetch();
  }, delay);
}

function hashStringsOf(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  const toArray = (value as { toArray?: unknown }).toArray;
  if (typeof toArray !== 'function') return [];
  try {
    const arr = (toArray as () => unknown).call(value);
    if (Array.isArray(arr)) return arr.filter((s): s is string => typeof s === 'string' && !!s);
  } catch {
    /* unreadable shape */
  }
  return [];
}

/**
 * Board hashes, active page first: after a join or page switch the visible
 * media arrives before the rest (durability still wants the full copy, but
 * the user should not wait behind off-screen gigabytes).
 */
function orderedBoardHashes(): string[] {
  const active: string[] = [];
  const rest: string[] = [];
  const seen = new Set<string>();
  for (const [key, m] of board.entries()) {
    const list = isOnActivePage(key) ? active : rest;
    try {
      for (const field of ['blob', 'thumb', 'pageBlobs', 'pageThumbs'] as const) {
        for (const h of hashStringsOf(m.get(field))) {
          if (!seen.has(h)) {
            seen.add(h);
            list.push(h);
          }
        }
      }
    } catch {
      /* skip shape */
    }
  }
  return [...active, ...rest];
}

async function runMediaPrefetch(): Promise<void> {
  const boardId = currentBoardId;
  if (!boardId) return;
  if (mediaPrefetchBusy) {
    mediaPrefetchAgain = true;
    return;
  }
  mediaPrefetchBusy = true;
  try {
    const hashes = orderedBoardHashes().filter((h) => !mediaHave.has(h));
    if (!hashes.length) return;
    const got = await prefetchBlobs(hashes, { isCurrent: () => currentBoardId === boardId, have: mediaHave });
    if (got) netLog.info('media prefetched from peers', () => ({ boardId, got, wanted: hashes.length }));
  } catch {
    /* best effort */
  } finally {
    mediaPrefetchBusy = false;
    if (mediaPrefetchAgain) {
      mediaPrefetchAgain = false;
      scheduleMediaPrefetch();
    }
  }
}

// --- Stage 2 media migration (legacy dataURL bytes → blob store, phase A) ---
const BLOB_MIGRATION_META = 'blobV';
/** Cap shapes migrated per board open (huge boards resume on the next open). */
const BLOB_MIGRATE_PER_RUN = 100;
/** Let the initial sync settle before scanning the merged doc. */
const BLOB_MIGRATE_SETTLE_MS = 4000;
let blobMigrationFlightFor: string | null = null;
let blobMigrationDoneFor: string | null = null;

/** Kick a background migration once per board open. Never throws. */
export function maybeMigrateBoardMedia(): void {
  try {
    const boardId = currentBoardId;
    if (!boardId) return;
    if (blobMigrationDoneFor === boardId || blobMigrationFlightFor === boardId) return;
    if (meta.get(BLOB_MIGRATION_META) === 1) {
      blobMigrationDoneFor = boardId;
      return;
    }
    blobMigrationFlightFor = boardId;
    void runBlobMigration(boardId).finally(() => {
      if (blobMigrationFlightFor === boardId) blobMigrationFlightFor = null;
    });
  } catch {
    /* migration is best-effort */
  }
}

async function waitForVisibleBoard(boardId: string): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    if (currentBoardId !== boardId) return false;
    if (typeof document === 'undefined' || !document.hidden) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return currentBoardId === boardId;
}

async function runBlobMigration(boardId: string): Promise<void> {
  await new Promise((r) => setTimeout(r, BLOB_MIGRATE_SETTLE_MS));
  if (currentBoardId !== boardId) return;
  try {
    if (meta.get(BLOB_MIGRATION_META) === 1) {
      blobMigrationDoneFor = boardId;
      return;
    }
  } catch {
    return;
  }
  // Leader-or-alone: never migrate under a live peer setup we don't lead.
  try {
    if (hasRemoteCollaborators() && !isAwarenessLeader()) return;
  } catch {
    /* sync unavailable — solo board, proceed */
  }
  let items;
  try {
    items = collectLegacyMedia(board.entries());
  } catch {
    return;
  }
  if (!items.length) {
    markBlobMigrated(boardId);
    return;
  }
  const batch = items.slice(0, BLOB_MIGRATE_PER_RUN);
  const deps = {
    isCurrent: () => currentBoardId === boardId,
    patch: (id: string, p: Record<string, unknown>) =>
      patchShapesUntracked([[id, p as Partial<ShapeView>]]),
  };
  for (const item of batch) {
    if (currentBoardId !== boardId) return;
    if (!(await waitForVisibleBoard(boardId))) return;
    try {
      if (item.kind === 'doc') await attachDocBlobs(item.id, item.srcs, deps);
      else await attachImageBlobs(item.id, item.srcs[0], deps);
    } catch {
      /* per-item best effort */
    }
    // Yield so a huge board never freezes the tab.
    await new Promise((r) => setTimeout(r, 60));
  }
  if (currentBoardId !== boardId) return;
  // Capped runs leave `blobV` unset so the rest resumes on the next open.
  if (batch.length >= items.length) markBlobMigrated(boardId);
}

function markBlobMigrated(boardId: string): void {
  if (currentBoardId !== boardId) return;
  try {
    transact(() => {
      meta.set(BLOB_MIGRATION_META, 1);
    });
  } catch {
    return;
  }
  blobMigrationDoneFor = boardId;
}

const boardReadyListeners = new Set<() => void>();

function emitBoardReady(): void {
  for (const l of [...boardReadyListeners]) {
    try {
      l();
    } catch {
      /* listener error */
    }
  }
}

/** Fired when IndexedDB (or a fresh ephemeral board) has shapes ready to paint. */
export function onBoardReady(cb: () => void): () => void {
  boardReadyListeners.add(cb);
  return () => {
    boardReadyListeners.delete(cb);
  };
}

function legacyMigrationDone(): boolean {
  try {
    return localStorage.getItem(LEGACY_MIGRATION_KEY) === '1';
  } catch {
    return false;
  }
}

function markLegacyMigrationDone(): void {
  try {
    localStorage.setItem(LEGACY_MIGRATION_KEY, '1');
  } catch {
    /* ignore */
  }
}

async function migrateLegacyBoard(targetPersistence: IndexeddbPersistence): Promise<void> {
  if (legacyMigrationDone()) return;
  const targetDoc = doc;
  const targetBoard = board;
  const targetOrder = order;
  const targetBoardId = currentBoardId;

  try {
    await targetPersistence.whenSynced;
  } catch {
    return;
  }
  if (doc !== targetDoc || currentBoardId !== targetBoardId || legacyMigrationDone()) return;
  if (targetBoard.size > 0 || targetOrder.length > 0) return;

  const oldDoc = new Y.Doc();
  const oldPersist = new IndexeddbPersistence('review-v1', oldDoc);
  let removeLegacyData = false;
  try {
    await oldPersist.whenSynced;
    const oldBoard = oldDoc.getMap('shapes');
    if (oldBoard.size === 0) {
      markLegacyMigrationDone();
      removeLegacyData = true;
      return;
    }
    // The current board may have loaded or changed while the legacy doc synced.
    if (doc !== targetDoc || currentBoardId !== targetBoardId || targetBoard.size > 0) return;
    Y.applyUpdate(targetDoc, Y.encodeStateAsUpdate(oldDoc));
    markLegacyMigrationDone();
    removeLegacyData = true;
  } catch {
    /* leave the legacy database available for a later attempt */
  } finally {
    try {
      if (removeLegacyData) await oldPersist.clearData();
      else await oldPersist.destroy();
    } catch {
      /* migration already succeeded, cleanup is best-effort */
    }
    oldDoc.destroy();
  }
}

/** Enable IndexedDB for the current board (after explicit Save). */
export function enableBoardPersistence(): void {
  if (!currentBoardId || persistence) return;
  if (!shouldPersist(currentBoardId)) return;
  attachPersistence(currentBoardId);
}

/** Attach IndexedDB when this board is open and not yet persisted (home save, etc.). */
export function persistBoardIfOpen(boardId: string): boolean {
  if (currentBoardId !== boardId || persistence) return false;
  if (!shouldPersist(boardId)) return false;
  attachPersistence(boardId);
  return true;
}

export function initBoard(boardId: string): void {
  if (currentBoardId === boardId) {
    if (shouldPersist(boardId) && !persistence) {
      attachPersistence(boardId);
      if (persistence) void migrateLegacyBoard(persistence);
    }
    try { attachSync(doc, boardId); } catch {}
    return;
  }
  closeWriteGate();
  try { undoManager.clear(); } catch {}
  try { (undoManager as unknown as { destroy?: () => void })?.destroy?.(); } catch {}
  detachSync();
  stopDesktopMirror();
  try {
    persistence?.destroy();
  } catch {}
  // Rebind pages observer to the new doc; keep React/engine listeners.
  pagesObserved = false;
  // new doc
  try {
    doc.destroy();
  } catch {}
  doc = new Y.Doc({ gc: false } as unknown as Record<string, unknown>);
  estDocBytes = 0;
  board = doc.getMap<Y.Map<unknown>>('shapes');
  meta = doc.getMap('meta');
  order = doc.getArray<string>('order');
  pages = doc.getArray<string>('pages');
  pageNames = doc.getMap<string>('pageNames');
  doc.on('update', (u: Uint8Array, o: unknown, _d: unknown, tr: unknown) => logDocUpdate(u.length, o, tr));
  undoManager = new Y.UndoManager([board, order, pages], {
    trackedOrigins: new Set([LOCAL_ORIGIN]),
    captureTimeout: 200,
  });
  currentBoardId = boardId;
  persistence = null;
  if (shouldPersist(boardId)) {
    attachPersistence(boardId);
    if (persistence) void migrateLegacyBoard(persistence);
  } else {
    // ephemeral session ��� still need pages
    ensurePages();
  }
  // Attach observer on the fresh array and refresh page UIs.
  pagesArray();
  syncActivePageFromStorage();
  lastPageListEmitKey = '';
  lastActivePageEmitKey = '';
  lastPagesEmitKey = '';
  // ponytail: was queueMicrotask — caused race where 3rd peer attached sync before local doc ready → desync/flapping.
  // Now sync attach is synchronous so Yjs can start merging immediately; UI emits are immediate too.
  emitPageList();
  emitActivePage();
  attachSync(doc, boardId);
  startReplicaHeartbeat(boardId, hasDistinctRemoteCollaborators);
  // Ephemeral boards never get an IDB 'synced' — still notify the engine immediately.
  if (!persistence) {
    migratePointsSpace();
    emitBoardReady();
    // Stage 2: session boards migrate too (patches sync back to the host).
    maybeMigrateBoardMedia();
    scheduleMediaPrefetch();
  }
  startCompactTimer();
}

/** Re-check bloat every few minutes while a board is open (setting-gated inside). */
const COMPACT_INTERVAL_MS = 5 * 60_000;
let compactTimer: ReturnType<typeof setInterval> | null = null;

function startCompactTimer(): void {
  stopCompactTimer();
  try {
    compactTimer = setInterval(() => {
      try {
        if (!readPrefs().autoCompact) return;
      } catch {
        return;
      }
      void maybeAutoCompact().catch(() => {});
    }, COMPACT_INTERVAL_MS);
  } catch {
    /* ignore */
  }
}

function stopCompactTimer(): void {
  if (compactTimer) {
    try {
      clearInterval(compactTimer);
    } catch {
      /* ignore */
    }
    compactTimer = null;
  }
}

/** Tear down sync and clear the active board id (tab close / switch board). */
export function leaveBoard(): void {
  closeWriteGate();
  stopCompactTimer();
  flushBoardUpdated();
  stopReplicaHeartbeat();
  try { undoManager.clear(); } catch {}
  try { (undoManager as unknown as { destroy?: () => void })?.destroy?.(); } catch {}
  detachSync();
  stopDesktopMirror();
  try { persistence?.destroy(); } catch {}
  persistence = null;
  pagesObserved = false;
  try { doc.destroy(); } catch {}
  doc = new Y.Doc({ gc: false } as unknown as Record<string, unknown>);
  estDocBytes = 0;
  board = doc.getMap<Y.Map<unknown>>('shapes');
  meta = doc.getMap('meta');
  order = doc.getArray<string>('order');
  pages = doc.getArray<string>('pages');
  pageNames = doc.getMap<string>('pageNames');
  doc.on('update', (u: Uint8Array, o: unknown, _d: unknown, tr: unknown) => logDocUpdate(u.length, o, tr));
  undoManager = new Y.UndoManager([board, order, pages], {
    trackedOrigins: new Set([LOCAL_ORIGIN]),
    captureTimeout: 200,
  });
  currentBoardId = null;
}

/** Leave the board view but keep sync + last cursor (navigate to home, still on site). */
export function pauseBoardView(): void {
  closeWriteGate();
  flushBoardUpdated();
  publishBoardView(false);
  publishDraft(null);
  publishErasePreview(null);
  publishSelection(null);
}

export function ensureOrder(): void {
  const ids = new Set(board.keys());
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of order.toArray()) {
    if (!ids.has(id) || seen.has(id)) continue;
    next.push(id);
    seen.add(id);
  }
  for (const id of board.keys()) {
    if (!seen.has(id)) next.push(id);
  }
  if (next.length === order.length && next.every((id, i) => order.get(i) === id)) return;
  try { netLog.debug('ensureOrder repair', () => ({ before: order.toArray().join(','), after: next.join(','), boardSize: board.size })); } catch {}
  doc.transact(() => {
    order.delete(0, order.length);
    if (next.length) order.push(next);
  }, null);
}

export function moveOrderToFront(ids: string[]): void {
  transact(() => {
    for (const id of ids) {
      const idx = order.toArray().indexOf(id);
      if (idx >= 0) order.delete(idx, 1);
    }
    order.push(ids);
  });
}

export function moveOrderToBack(ids: string[]): void {
  transact(() => {
    for (const id of ids) {
      const idx = order.toArray().indexOf(id);
      if (idx >= 0) order.delete(idx, 1);
    }
    order.insert(0, ids);
  });
}

const PAPER_MIGRATE: Record<string, string> = {
  '#161922': '#1c1c1a',
  '#0d0f16': '#121110',
  '#2b3040': '#2c2a26',
};

export const META_TITLE = 'title';
export const META_OWNER_ID = 'ownerId';
/** JSON `{ userId: 'editor' }` — owner grants; single writer (the owner). */
export const META_ROLES = 'roles';

export function metaRolesRaw(): string | null {
  const raw = meta.get(META_ROLES);
  return typeof raw === 'string' ? raw : null;
}

export function boardRoles(): Record<string, MediaRole> {
  try {
    return parseRoles(metaRolesRaw());
  } catch {
    return {};
  }
}

function myUserId(): string {
  try {
    return loadUser().id;
  } catch {
    return '';
  }
}

/** True when this device's user may drive shared media playback. */
export function iControlMedia(): boolean {
  try {
    return canControlMedia(metaOwnerId(), boardRoles(), myUserId());
  } catch {
    return false;
  }
}

export function iOwnBoard(): boolean {
  try {
    const owner = metaOwnerId();
    const me = myUserId();
    return Boolean(owner && me && owner === me);
  } catch {
    return false;
  }
}

/**
 * Grant/revoke the co-host editor role (owner only, local guard — the doc
 * itself takes whatever lands; single writer in practice).
 * Returns false when not allowed.
 */
export function grantMediaRole(userId: string, role: MediaRole | null): boolean {
  try {
    if (!iOwnBoard()) return false;
    const id = userId.trim();
    if (!id || id === myUserId()) return false;
    const roles = boardRoles();
    if (role) roles[id] = role;
    else delete roles[id];
    setMeta({ [META_ROLES]: JSON.stringify(roles) });
    return true;
  } catch {
    return false;
  }
}

export function metaTitle(): string | null {
  const raw = meta.get(META_TITLE);
  if (typeof raw !== 'string') return null;
  const v = raw.trim().slice(0, 40);
  return v || null;
}

export function metaOwnerId(): string | null {
  const raw = meta.get(META_OWNER_ID);
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return v || null;
}

export function setSyncedBoardTitle(title: string): void {
  const v = title.trim().slice(0, 40);
  if (!v) return;
  setMeta({ [META_TITLE]: v });
}

/**
 * First open on the creator device claims ownership and seeds synced title.
 * Joiners never write ownerId ��� they inherit it from the CRDT doc.
 */
export function seedBoardMeta(local: { name: string; status: string }): void {
  const userId = loadUser().id;
  transact(() => {
    const ownerRaw = meta.get(META_OWNER_ID);
    const hasOwner = typeof ownerRaw === 'string' && ownerRaw.trim().length > 0;
    if (!hasOwner && local.status === 'local') {
      meta.set(META_OWNER_ID, userId);
      const titleRaw = meta.get(META_TITLE);
      if (typeof titleRaw !== 'string' || !titleRaw.trim()) {
        meta.set(META_TITLE, local.name.trim().slice(0, 40) || 'ReView');
      }
      return;
    }
    const titleRaw = meta.get(META_TITLE);
    if (
      (typeof titleRaw !== 'string' || !titleRaw.trim()) &&
      hasOwner &&
      ownerRaw === userId &&
      local.status === 'local'
    ) {
      meta.set(META_TITLE, local.name.trim().slice(0, 40) || 'ReView');
    }
  });
}

export function setMeta(patch: Record<string, unknown>): void {
  transact(() => {
    for (const [key, value] of Object.entries(patch)) meta.set(key, value);
  });
}

export function metaBg(): string {
  const raw = meta.get('bg');
  const bg = typeof raw === 'string' ? raw : COLORS.background;
  return PAPER_MIGRATE[bg] ?? bg;
}

/** Synced board kind ('pdf' for documents). Guests read this — local
 *  BoardMeta.kind never leaves the device, so a shared PDF would otherwise
 *  open as an endless board for everyone else. */
export function metaKind(): 'pdf' | null {
  try {
    return meta.get('kind') === 'pdf' ? 'pdf' : null;
  } catch {
    return null;
  }
}

/**
 * Paper color for this client. Resolution order:
 *  1. this board's own paper (per-board look, this device only)
 *  2. PDF documents are always white — decided here, never by writing the
 *     global pref, so leaving a document can't paint the next board white
 *  3. the global local pref (collaborators may differ from synced meta)
 *  4. synced meta `bg`
 */
export function viewPaperBg(): string {
  const prefs = readPrefs();
  if (prefs.perBoardLook && currentBoardId) {
    const own = readBoardPaper(currentBoardId);
    if (own) return PAPER_MIGRATE[own] ?? own;
  }
  if (metaKind() === 'pdf') return '#ffffff';
  const local = prefs.paperBg;
  if (typeof local === 'string') return PAPER_MIGRATE[local] ?? local;
  return metaBg();
}

/**
 * Persist a paper pick: per-board entry when per-board look is on and a
 * board is open, otherwise the global pref (the pre-existing behaviour).
 */
export function writeViewPaperBg(value: string): void {
  if (readPrefs().perBoardLook && currentBoardId) {
    writeBoardPaper(currentBoardId, value);
  } else {
    writePrefs({ paperBg: value });
  }
}

export function migratePaper(): void {
  const raw = meta.get('bg');
  if (typeof raw !== 'string') return;
  const next = PAPER_MIGRATE[raw];
  if (next) setMeta({ bg: next });
}

/**
 * One-time: bake current display adaptation into stored colors.
 * Only pure black↔white is swapped: dark paper black→white, light paper white→black.
 * Returns number of shapes mutated.
 */
export function adaptInkOnce(): number {
  const bg = viewPaperBg();
  const bgL = relativeLuminance(bg);
  if (bgL == null) return 0;
  const isDarkBg = bgL < 0.12;
  const isLightBg = bgL > 0.7;
  if (!isDarkBg && !isLightBg) return 0;
  const target = themeFor(bg).text;
  let changed = 0;
  const patches: Array<[string, Partial<import('./shapes').ShapeView>]> = [];
  for (const [key, m] of board.entries()) {
    const stroke = m.get('stroke') as string | undefined;
    const textColor = m.get('textColor') as string | undefined;
    const patch: Record<string, unknown> = {};
    if (typeof stroke === 'string') {
      const l = relativeLuminance(stroke);
      if (l != null) {
        if ((isDarkBg && l < 0.05) || (isLightBg && l > 0.82)) {
          patch.stroke = target;
          // also fix textColor if it matches stroke or is same extreme
          if (typeof textColor === 'string') {
            const tl = relativeLuminance(textColor);
            if (tl != null && ((isDarkBg && tl < 0.05) || (isLightBg && tl > 0.82))) patch.textColor = target;
          }
        }
      }
    } else if (typeof textColor === 'string') {
      const l = relativeLuminance(textColor);
      if (l != null && ((isDarkBg && l < 0.05) || (isLightBg && l > 0.82))) patch.textColor = target;
    }
    // sticky yellow / other fills are not touched — only ink
    if (Object.keys(patch).length) {
      patches.push([key, patch as Partial<import('./shapes').ShapeView>]);
      changed++;
    }
  }
  if (patches.length) transact(() => {
    for (const [id, p] of patches) {
      const mm = board.get(id);
      if (!mm) continue;
      for (const [k, v] of Object.entries(p)) mm.set(k, v);
    }
  });
  if (changed) bumpCurrentBoard();
  return changed;
}

/**
 * One-shot: convert legacy world-space polylines to shape-local storage.
 * Idempotent via meta.pointsSpace === 'local'.
 */
export function migratePointsSpace(): void {
  if (meta.get(POINTS_SPACE_META) === POINTS_SPACE_LOCAL) return;
  let converted = 0;
  transact(() => {
    if (meta.get(POINTS_SPACE_META) === POINTS_SPACE_LOCAL) return;
    for (const [, m] of board.entries()) {
      const pts = m.get('points');
      if (!(pts instanceof Y.Array) || pts.length < 2) continue;
      const x = (m.get('x') as number) ?? 0;
      const y = (m.get('y') as number) ?? 0;
      const world = pts.toArray() as number[];
      const local = toLocalPoints(world, x, y);
      const arr = new Y.Array<number>();
      arr.insert(0, local);
      m.set('points', arr);
      converted += 1;
    }
    meta.set(POINTS_SPACE_META, POINTS_SPACE_LOCAL);
  });
  if (converted > 0) bumpCurrentBoard();
}

export function metaGrid(): boolean {
  return (meta.get('grid') as boolean) ?? true;
}

/**
 * Grid visibility for this client: the board's own toggle when per-board
 * look is on, otherwise the synced meta value shared with collaborators.
 */
export function viewGridOn(): boolean {
  if (readPrefs().perBoardLook && currentBoardId) {
    const own = readBoardGrid(currentBoardId);
    if (own !== null) return own;
  }
  return metaGrid();
}

/** Persist a grid pick (per-board entry, or synced meta when look is off). */
export function writeViewGrid(on: boolean): void {
  if (readPrefs().perBoardLook && currentBoardId) {
    writeBoardGrid(currentBoardId, on);
  } else {
    setMeta({ grid: on });
  }
}

function ensurePages(): void {
  const a = pagesArray();
  if (a.length === 0) {
    doc.transact(() => {
      if (a.length === 0) a.push(['main']);
    }, null);
  }
}

/** In-memory active page ��� never read localStorage from the render loop. */
let activePageId = 'main';
/** Fingerprints ��� skip no-op storms from Yjs observe noise. */
let lastPageListEmitKey = '';
let lastActivePageEmitKey = '';
let lastPagesEmitKey = '';

function readStoredPageId(): string {
  try {
    return localStorage.getItem(pageKey(currentBoardId)) ?? '';
  } catch {
    return '';
  }
}

/**
 * Keep a listed id; otherwise prefer a page that still has live shapes over
 * whatever happens to sit at list[0].
 */
export function preferredListedPageId(
  list: readonly string[],
  preferred: string | null | undefined,
  hasLiveShapes: (pageId: string) => boolean
): string {
  if (preferred && list.includes(preferred)) return preferred;
  return list.find((id) => hasLiveShapes(id)) ?? list[0] ?? 'main';
}

function syncActivePageFromStorage(): void {
  const list = listPages();
  const next = preferredListedPageId(list, readStoredPageId(), pageHasLiveShapes);
  if (next === activePageId) return;
  activePageId = next;
  // Silent switch (fresh doc on open, IDB sync landing later): nobody
  // subscribed yet at init, but late IDB/P2P sync must move PageBar + engine.
  emitActivePage();
}

function pageListEmitKey(): string {
  return listPages().join('\0') + '\0' + pageNamesEmitKey();
}

/** Sorted names so a rename emits a page-list update for PageBar. */
function pageNamesEmitKey(): string {
  const parts: string[] = [];
  try {
    for (const [k, v] of pageNames) parts.push(`${k}=${v}`);
  } catch {
    /* doc torn down */
  }
  parts.sort();
  return parts.join('\0');
}

function pagesEmitKey(): string {
  return `${activePageId}\0${pageListEmitKey()}`;
}

function emitPageList(): void {
  const key = pageListEmitKey();
  if (key === lastPageListEmitKey) return;
  lastPageListEmitKey = key;
  lastPagesEmitKey = '';
  for (const l of [...pageListListeners]) l();
  emitPages();
}

function emitActivePage(): void {
  const key = activePageId;
  if (key === lastActivePageEmitKey) return;
  lastActivePageEmitKey = key;
  lastPagesEmitKey = '';
  for (const l of [...activePageListeners]) l();
  emitPages();
}

let uid = 0;
export function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  uid += 1;
  return Date.now().toString(36) + '-' + uid.toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

export function transact(fn: () => void): void {
  doc.transact(fn, LOCAL_ORIGIN);
}

export function beginGesture(): void {
  undoManager.stopCapturing();
  beginWriteGesture();
}

export function endGesture(): void {
  endWriteGesture();
  undoManager.stopCapturing();
  capUndoStack();
}

export function readShape(m: Y.Map<unknown>): ShapeView {
  const type = m.get('type') as ShapeType;
  const x = (m.get('x') as number) ?? 0;
  const y = (m.get('y') as number) ?? 0;
  const points = m.get('points');
  const pagesArr = m.get('pages');
  const localPts = points instanceof Y.Array ? (points.toArray() as number[]) : undefined;
  const worldPts =
    localPts && localPts.length
      ? meta.get(POINTS_SPACE_META) === POINTS_SPACE_LOCAL
        ? toWorldPoints(localPts, x, y)
        : localPts
      : undefined;
  return {
    id: m.get('id') as string,
    type,
    x,
    y,
    w: (m.get('w') as number) ?? 0,
    h: (m.get('h') as number) ?? 0,
    fill: (m.get('fill') as string) ?? COLORS.fill,
    stroke: (m.get('stroke') as string) ?? COLORS.stroke,
    strokeWidth: (m.get('strokeWidth') as number) ?? 2,
    text: m.get('text') as string | undefined,
    textBack: typeof m.get('textBack') === 'string' ? (m.get('textBack') as string) : undefined,
    flipped: m.get('flipped') === true ? true : undefined,
    dieValue: typeof m.get('dieValue') === 'number' ? Math.min(100, Math.max(1, Math.round(m.get('dieValue') as number))) : undefined,
    sides: typeof m.get('sides') === 'number' ? Math.min(100, Math.max(2, Math.round(m.get('sides') as number))) : undefined,
    createdAt: typeof m.get('createdAt') === 'number' ? (m.get('createdAt') as number) : undefined,
    updatedAt: typeof m.get('updatedAt') === 'number' ? (m.get('updatedAt') as number) : undefined,
    thread: (() => {
      const t = m.get('thread');
      if (typeof t === 'string' && t) return t;
      // 0.16.55 bubbles kept visible text — carry it as the first message.
      if (type === 'comment') {
        const legacy = m.get('text');
        if (typeof legacy === 'string' && legacy.trim()) {
          const at = m.get('updatedAt');
          return JSON.stringify([
            { id: 'm0', user: '', text: legacy.slice(0, 2000), at: typeof at === 'number' ? at : Date.now() },
          ]);
        }
      }
      return undefined;
    })(),    fontSize: (m.get('fontSize') as number | undefined) ?? defaultFontSizeFor(type),
    textColor: m.get('textColor') as string | undefined,
    bold: m.get('bold') === true,
    italic: m.get('italic') === true,
    underline: m.get('underline') === true,
    strike: m.get('strike') === true,
    textAlign: (m.get('textAlign') as ShapeView['textAlign'] | undefined) ?? undefined,
    highlight: m.get('highlight') === true,
    alpha: m.get('alpha') as number | undefined,
    dash: m.get('dash') === true ? true : undefined,
    src: m.get('src') as string | undefined,
    blob: typeof m.get('blob') === 'string' ? (m.get('blob') as string) : undefined,
    thumb: typeof m.get('thumb') === 'string' ? (m.get('thumb') as string) : undefined,
    mime: typeof m.get('mime') === 'string' ? (m.get('mime') as string) : undefined,
    bytes: typeof m.get('bytes') === 'number' ? (m.get('bytes') as number) : undefined,
    mediaName: typeof m.get('mediaName') === 'string' ? (m.get('mediaName') as string).slice(0, 80) || undefined : undefined,
    mediaState: typeof m.get('mediaState') === 'string' ? (m.get('mediaState') as string) : undefined,
    groupId: typeof m.get('groupId') === 'string' ? (m.get('groupId') as string) : undefined,
    pages: pagesArr instanceof Y.Array ? pagesArr.toArray() : undefined,
    pageBlobs: (() => {
      const p = m.get('pageBlobs');
      if (p instanceof Y.Array) return (p.toArray() as unknown[]).filter((x): x is string => typeof x === 'string');
      return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : undefined;
    })(),
    pageThumbs: (() => {
      const p = m.get('pageThumbs');
      const arr = p instanceof Y.Array ? (p.toArray() as unknown[]) : Array.isArray(p) ? p : undefined;
      return arr?.map((x) => (typeof x === 'string' ? x : null));
    })(),
    page: m.get('page') as number | undefined,
    linksJson: typeof m.get('linksJson') === 'string' ? ((m.get('linksJson') as string).slice(0, 65536) || undefined) : undefined,
    textJson: typeof m.get('textJson') === 'string' ? ((m.get('textJson') as string).slice(0, 262144) || undefined) : undefined,
    locked: m.get('locked') as boolean | undefined,
    cropX: m.get('cropX') as number | undefined,
    cropY: m.get('cropY') as number | undefined,
    cropW: m.get('cropW') as number | undefined,
    cropH: m.get('cropH') as number | undefined,
    expr: m.get('expr') as string | undefined,
    calcMode: m.get('calcMode') === 'scientific' ? 'scientific' : m.get('calcMode') === 'standard' ? 'standard' : undefined,
    calcAngle: m.get('calcAngle') === 'rad' ? 'rad' : m.get('calcAngle') === 'deg' ? 'deg' : undefined,
    calcDisplay: typeof m.get('calcDisplay') === 'string' ? (m.get('calcDisplay') as string) : undefined,
    calcExpr: typeof m.get('calcExpr') === 'string' ? (m.get('calcExpr') as string) : undefined,
    calcMemory: typeof m.get('calcMemory') === 'number' ? (m.get('calcMemory') as number) : undefined,
    calcSecond: m.get('calcSecond') === true ? true : undefined,
    calcState: typeof m.get('calcState') === 'string' ? (m.get('calcState') as string) : undefined,
    points: worldPts,
    pressures: (() => {
      const p = m.get('pressures');
      return p instanceof Y.Array ? p.toArray() : undefined;
    })(),
    rotation: typeof m.get('rotation') === 'number' ? (m.get('rotation') as number) : undefined,
    cornerRadius: typeof m.get('cornerRadius') === 'number' ? (m.get('cornerRadius') as number) : undefined,
    arrowHead: typeof m.get('arrowHead') === 'number' ? (m.get('arrowHead') as number) : undefined,
    richHtml: typeof m.get('richHtml') === 'string' ? sanitizeRichHtml(m.get('richHtml') as string) || undefined : undefined,
    fromId: m.get('fromId') as string | undefined,
    fromPort: m.get('fromPort') as string | undefined,
    toId: m.get('toId') as string | undefined,
    toPort: m.get('toPort') as string | undefined,
    cols: typeof m.get('cols') === 'number' ? (m.get('cols') as number) : undefined,
    rows: typeof m.get('rows') === 'number' ? (m.get('rows') as number) : undefined,
    cells: (() => {
      const c = m.get('cells');
      if (c instanceof Y.Array) return (c.toArray() as unknown[]).filter((x): x is string => typeof x === 'string');
      return Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string') : undefined;
    })(),
    header: m.get('header') === false ? false : undefined,
    colW: (() => {
      const c = m.get('colW');
      const arr = c instanceof Y.Array ? (c.toArray() as unknown[]) : Array.isArray(c) ? c : undefined;
      return arr?.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    })(),
    rowH: (() => {
      const c = m.get('rowH');
      const arr = c instanceof Y.Array ? (c.toArray() as unknown[]) : Array.isArray(c) ? c : undefined;
      return arr?.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    })(),
  };
}

function createShapeYMap(v: ShapeView): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('id', v.id);
  m.set('type', v.type);
  m.set('x', v.x);
  m.set('y', v.y);
  m.set('w', v.w);
  m.set('h', v.h);
  m.set('fill', v.fill);
  m.set('stroke', v.stroke);
  m.set('strokeWidth', v.strokeWidth);
  if (shapeHasTextField(v.type)) {
    m.set('text', v.text ?? '');
    m.set('fontSize', v.fontSize ?? defaultFontSizeFor(v.type));
    if (v.textColor) m.set('textColor', v.textColor);
    if (v.bold) m.set('bold', true);
    if (v.italic) m.set('italic', true);
    if (v.underline) m.set('underline', true);
    if (v.strike) m.set('strike', true);
    if (v.textAlign && v.textAlign !== 'left') m.set('textAlign', v.textAlign);
    if (v.highlight) m.set('highlight', true);
    if (v.type === 'flashcard') {
      if (v.textBack) m.set('textBack', v.textBack);
      if (v.flipped) m.set('flipped', true);
    }
    if (v.type === 'comment' && v.thread) m.set('thread', v.thread);
    if (v.type === 'die' && v.dieValue !== undefined) {
      m.set('dieValue', Math.min(100, Math.max(1, Math.round(v.dieValue))));
    }
    if (v.type === 'die' && v.sides !== undefined && v.sides !== 6) {
      m.set('sides', Math.min(100, Math.max(2, Math.round(v.sides))));
    }
    if (v.richHtml) {
      const safe = sanitizeRichHtml(v.richHtml);
      if (safe && safe.includes('<')) m.set('richHtml', safe);
    }
  }
  if (v.points) {
    const arr = new Y.Array<number>();
    arr.insert(0, toLocalPoints(v.points, v.x, v.y));
    m.set('points', arr);
  }
  if (v.pressures?.length) {
    const arr = new Y.Array<number>();
    arr.insert(0, v.pressures);
    m.set('pressures', arr);
  }
  if (v.rotation) m.set('rotation', v.rotation);
  if (v.cornerRadius !== undefined) m.set('cornerRadius', v.cornerRadius);
  if (v.arrowHead !== undefined) m.set('arrowHead', v.arrowHead);
  if (v.pages) {
    const arr = new Y.Array<string>();
    arr.insert(0, v.pages);
    m.set('pages', arr);
    m.set('page', docPageIndex(v.page, v.pages.length));
  }
  if (v.alpha !== undefined) m.set('alpha', v.alpha);
  if (v.dash) m.set('dash', true);
  // Timestamps: creation once, edits on every patch (undo replays count as edits too).
  if (v.createdAt === undefined) m.set('createdAt', Date.now());
  if (v.updatedAt === undefined) m.set('updatedAt', v.createdAt ?? Date.now());
  if (v.src) m.set('src', v.src);
  // Media by content hash; bytes live in the blob store, not in the doc.
  if (v.blob) m.set('blob', v.blob);
  if (v.thumb !== undefined && v.thumb !== null) m.set('thumb', v.thumb);
  if (v.mime) m.set('mime', v.mime);
  if (v.bytes !== undefined) m.set('bytes', v.bytes);
  if (v.mediaName) m.set('mediaName', v.mediaName.slice(0, 80));
  if (v.groupId) m.set('groupId', v.groupId);
  if (v.pageBlobs) {
    const arr = new Y.Array<string>();
    arr.insert(0, v.pageBlobs);
    m.set('pageBlobs', arr);
    if (!v.pages) m.set('page', docPageIndex(v.page, v.pageBlobs.length));
  }
  if (v.pageThumbs) {
    const arr = new Y.Array<unknown>();
    arr.insert(0, v.pageThumbs as unknown[]);
    m.set('pageThumbs', arr);
  }
  if (typeof v.linksJson === 'string' && v.linksJson) {
    m.set('linksJson', v.linksJson.slice(0, 65536));
  }
  if (typeof v.textJson === 'string' && v.textJson) {
    m.set('textJson', v.textJson.slice(0, 262144));
  }
  if (v.locked) m.set('locked', true);
  if (v.cropW !== undefined || v.cropH !== undefined) {
    m.set('cropX', v.cropX ?? 0);
    m.set('cropY', v.cropY ?? 0);
    m.set('cropW', v.cropW ?? 1);
    m.set('cropH', v.cropH ?? 1);
  }
  if (v.type === 'graph') m.set('expr', v.expr ?? 'sin(x)');
  if (v.type === 'calculator') {
    m.set('calcMode', v.calcMode === 'scientific' ? 'scientific' : 'standard');
    m.set('calcAngle', v.calcAngle === 'rad' ? 'rad' : 'deg');
    m.set('calcDisplay', v.calcDisplay ?? '0');
    m.set('calcExpr', v.calcExpr ?? '');
    if (typeof v.calcMemory === 'number' && Number.isFinite(v.calcMemory)) m.set('calcMemory', v.calcMemory);
    if (v.calcSecond) m.set('calcSecond', true);
    if (v.calcState) m.set('calcState', v.calcState);
  }
  if (v.type === 'table') {
    const grid = tableGrid(v);
    m.set('cols', grid.cols);
    m.set('rows', grid.rows);
    const arr = new Y.Array<string>();
    arr.insert(0, grid.cells);
    m.set('cells', arr);
    if (v.header === false) m.set('header', false);
    if (v.colW) {
      const cw = new Y.Array<number>();
      cw.insert(0, grid.colW);
      m.set('colW', cw);
    }
    if (v.rowH) {
      const rh = new Y.Array<number>();
      rh.insert(0, grid.rowH);
      m.set('rowH', rh);
    }
  }
  if (v.fromId) m.set('fromId', v.fromId);
  if (v.fromPort) m.set('fromPort', v.fromPort);
  if (v.toId) m.set('toId', v.toId);
  if (v.toPort) m.set('toPort', v.toPort);
  return m;
}

export function addShape(v: Omit<ShapeView, 'id'> & { id?: string }, pageId?: string): string {
  const id = v.id ?? makeId();
  const m = createShapeYMap({ ...v, id } as ShapeView);
  const key = pagePrefix(liveBoardPageId(pageId)) + id;
  // Structural adds flush any coalesced gesture patches first so order stays sane.
  flushWriteGate();
  transact(() => {
    if (meta.get(POINTS_SPACE_META) !== POINTS_SPACE_LOCAL) {
      meta.set(POINTS_SPACE_META, POINTS_SPACE_LOCAL);
    }
    ensureOrder();
    board.set(key, m);
    order.push([key]);
  });
  bumpCurrentBoard();
  return key;
}

function patchShapeInternal(id: string, patch: Partial<ShapeView>): void {
  const m = board.get(id);
  if (!m) return;
  m.set('updatedAt', Date.now());
  // Apply scalar geometry first so points can be stored relative to the new origin.
  if (patch.x !== undefined) m.set('x', patch.x);
  if (patch.y !== undefined) m.set('y', patch.y);
  const originX = (m.get('x') as number) ?? 0;
  const originY = (m.get('y') as number) ?? 0;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === 'x' || key === 'y') continue;
    if (key === 'points' && Array.isArray(value)) {
      const arr = new Y.Array<number>();
      arr.insert(0, toLocalPoints(value as number[], originX, originY));
      m.set('points', arr);
    } else if (key === 'pressures' && Array.isArray(value)) {
      if (!(value as number[]).length) {
        m.delete('pressures');
      } else {
        const arr = new Y.Array<number>();
        arr.insert(0, value as number[]);
        m.set('pressures', arr);
      }
    } else if (key === 'pages' && Array.isArray(value)) {
      const arr = new Y.Array<string>();
      arr.insert(0, value as string[]);
      m.set('pages', arr);
    } else if ((key === 'pageBlobs' || key === 'pageThumbs') && Array.isArray(value)) {
      const arr = new Y.Array<unknown>();
      arr.insert(0, value as unknown[]);
      m.set(key, arr);
    } else if (key === 'cells' && Array.isArray(value)) {
      const arr = new Y.Array<string>();
      arr.insert(0, (value as unknown[]).filter((x): x is string => typeof x === 'string'));
      m.set('cells', arr);
    } else if ((key === 'colW' || key === 'rowH') && Array.isArray(value)) {
      const arr = new Y.Array<number>();
      arr.insert(0, (value as unknown[]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x)));
      m.set(key, arr);
    } else if (key === 'rotation' && value === 0) {
      m.delete('rotation');
    } else if (key === 'calcMemory' && (value === null || typeof value !== 'number')) {
      m.delete('calcMemory');
    } else if (key === 'calcSecond' && value !== true) {
      m.delete('calcSecond');
    } else if (key === 'richHtml' && value === '') {
      m.delete('richHtml');
    } else if (key === 'richHtml' && typeof value === 'string') {
      const safe = sanitizeRichHtml(value as string);
      if (!safe || !safe.includes('<')) m.delete('richHtml');
      else m.set(key, safe);
    } else {
      m.set(key, value);
    }
  }
  if (patch.page !== undefined || patch.pages || patch.pageBlobs) {
    const pages = m.get('pages') as Y.Array<string> | undefined;
    const pageBlobs = m.get('pageBlobs') as Y.Array<string> | undefined;
    const count = Math.max(pages?.length ?? 0, pageBlobs?.length ?? 0);
    if (!count) return;
    const stored = (m.get('page') as number) ?? 0;
    const clamped = docPageIndex(patch.page !== undefined ? Number(patch.page) : stored, count);
    if (clamped !== stored) m.set('page', clamped);
  }
}

function flushPatchesToDoc(batch: PatchBatch): void {
  if (!batch.length) return;
  transact(() => {
    if (meta.get(POINTS_SPACE_META) !== POINTS_SPACE_LOCAL) {
      meta.set(POINTS_SPACE_META, POINTS_SPACE_LOCAL);
    }
    for (const [id, patch] of batch) patchShapeInternal(id, patch);
  });
  bumpCurrentBoard();
}

let liveViewApplier: ((batch: PatchBatch) => void) | null = null;

/** Engine registers this so coalesced gestures still paint at pointer rate. */
export function setLiveViewApplier(fn: ((batch: PatchBatch) => void) | null): void {
  liveViewApplier = fn;
  configureWriteGate({
    flush: flushPatchesToDoc,
    live: (batch) => liveViewApplier?.(batch),
  });
}

// Default gate wiring (live applier attached when Engine mounts).
configureWriteGate({ flush: flushPatchesToDoc, live: null });

export function patchShape(id: string, patch: Partial<ShapeView>): void {
  enqueuePatch(id, patch);
}

export function patchShapes(patches: Array<[string, Partial<ShapeView>]>): void {
  enqueuePatches(patches);
}

/** Write geometry without an undo item (follow-up after undo/redo remasure). */
export function patchShapesUntracked(patches: Array<[string, Partial<ShapeView>]>): void {
  if (!patches.length) return;
  flushWriteGate();
  doc.transact(() => {
    for (const [id, patch] of patches) patchShapeInternal(id, patch);
  }, LAYOUT_ORIGIN);
  bumpCurrentBoard();
}

/** Geometry plus key deletes in one Yjs transaction (reset-crop must not flash full box + old crop). */
export function patchShapesClearingKeys(
  patches: Array<[string, Partial<ShapeView>]>,
  clear: Array<[string, readonly string[]]>
): void {
  flushWriteGate();
  transact(() => {
    for (const [id, patch] of patches) patchShapeInternal(id, patch);
    for (const [id, keys] of clear) {
      const m = board.get(id);
      if (!m) continue;
      for (const key of keys) m.delete(key);
    }
  });
  bumpCurrentBoard();
}

/** Force pending coalesced patches into the doc (tests / before structural ops). */
export function flushPendingPatches(): void {
  flushWriteGate();
}

export function removeShapes(ids: string[]): void {
  if (!ids.length) return;
  flushWriteGate();
  transact(() => {
    for (const id of ids) board.delete(id);
    for (const id of ids) {
      const idx = order.toArray().indexOf(id);
      if (idx >= 0) order.delete(idx, 1);
    }
  });
  bumpCurrentBoard();
}

function bumpCurrentBoard(): void {
  if (currentBoardId) bumpBoardUpdated(currentBoardId);
}

/**
 * Forever fix for 355MB ghost boards (gc:false tombstones).
 * Rebuilds a fresh Y.Doc with only live shapes/meta/order/pages,
 * and wipes IndexedDB `review-v1-*`.
 */
/** True when every byte the shape inlines also sits in the local blob store. */
function inlineMediaHeld(m: Y.Map<unknown>, held: Set<string>): boolean {
  const blob = m.get('blob');
  if (typeof blob === 'string' && blob) return held.has(blob);
  const pageBlobs = m.get('pageBlobs');
  const inline = m.get('pages');
  if (!(pageBlobs instanceof Y.Array) || !(inline instanceof Y.Array)) return false;
  const hashes = pageBlobs.toArray() as unknown[];
  return hashes.length === inline.length && hashes.every((h) => typeof h === 'string' && held.has(h));
}

export async function compactBoard(): Promise<{ before: number; after: number; didCompact: boolean }> {
  if (!currentBoardId || compactInFlight) return { before: 0, after: 0, didCompact: false };
  compactInFlight = true;
  const boardId = currentBoardId;
  let before = 0;
  try {
    // Flush pending heavy gesture patches (points/…) into the live doc before
    // we snapshot — otherwise compact copies stale polylines and the delayed
    // writeGate flush lands on the discarded doc.
    closeWriteGate();
    try {
      before = Y.encodeStateAsUpdate(doc).length;
      // Recalibrate the running estimate with the exact number.
      estDocBytes = before;
    } catch {
      return { before: 0, after: 0, didCompact: false };
    }
    if (compactHasLiveReplica()) {
      netLog.info('compact skipped (replicas present)', () => ({ boardId, before }));
      return { before, after: before, didCompact: false };
    }
    // Media whose bytes this device holds can drop its inline copy in the rebuild.
    const held = new Set<string>();
    try {
      const blobStore = mediaBlobStore();
      for (const h of collectBlobHashes(board.entries())) if (await blobStore.has(h)) held.add(h);
    } catch {
      /* keep every inline copy */
    }
    if (currentBoardId !== boardId || compactHasLiveReplica()) return { before, after: before, didCompact: false };
    // Build compact doc
    const compact = new Y.Doc({ gc: false } as unknown as Record<string, unknown>);
    const cBoard = compact.getMap<Y.Map<unknown>>('shapes');
    const cMeta = compact.getMap('meta');
    const cOrder = compact.getArray<string>('order');
    const cPages = compact.getArray<string>('pages');
    const cPageNames = compact.getMap<string>('pageNames');
    for (const [k, v] of meta.entries()) cMeta.set(k, v);
    for (const [k, v] of pageNames.entries()) cPageNames.set(k, v);
    for (const [key, m] of board.entries()) {
      const nm = new Y.Map<unknown>();
      const dropInline = inlineMediaHeld(m as Y.Map<unknown>, held);
      for (const [k, v] of (m as Y.Map<unknown>).entries()) {
        if (dropInline && (k === 'src' || k === 'pages')) continue;
        if (v instanceof Y.Array) {
          const arr = new Y.Array<unknown>();
          arr.insert(0, v.toArray() as unknown[]);
          nm.set(k, arr);
        } else if (v instanceof Y.Map) {
          const sub = new Y.Map<unknown>();
          for (const [sk, sv] of (v as Y.Map<unknown>).entries()) sub.set(sk, sv);
          nm.set(k, sub);
        } else if (k === 'richHtml' && typeof v === 'string') {
          const safe = sanitizeRichHtml(v);
          if (safe && safe.includes('<')) nm.set(k, safe);
        } else {
          nm.set(k, v as unknown);
        }
      }
      cBoard.set(key, nm);
    }
    cOrder.push(order.toArray());
    cPages.push(pages.toArray());
    let after = 0;
    let afterBytes: Uint8Array | null = null;
    try {
      afterBytes = Y.encodeStateAsUpdate(compact);
      after = afterBytes.length;
    } catch {
      compact.destroy();
      return { before, after: before, didCompact: false };
    }
    // only replace if the rebuild actually drops tombstone weight
    if (!compactSavesEnough(before, after)) {
      compact.destroy();
      return { before, after, didCompact: false };
    }
    netLog.info('compactBoard start', () => ({ boardId, before, after, shapes: board.size, orderLen: order.length }));
    const persistLocally = Boolean(persistence) && shouldPersist(boardId);
    // Leave the mesh before swapping docs so peers never see the half-built state.
    detachSync();
    stopDesktopMirror();
    await new Promise((r) => setTimeout(r, 80));
    // clear old IndexedDB database content
    try {
      await persistence?.clearData();
    } catch {}
    try {
      persistence?.destroy();
    } catch {}
    try {
      doc.destroy();
    } catch {}
    try {
      undoManager.clear();
      (undoManager as unknown as { destroy?: () => void })?.destroy?.();
    } catch {}
    // rewire globals to compact doc
    doc = compact;
    board = cBoard;
    meta = cMeta;
    order = cOrder;
    pages = cPages;
    pageNames = cPageNames;
    pagesObserved = false;
    undoManager = new Y.UndoManager([board, order, pages], {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout: 200,
    });
    doc.on('update', (u: Uint8Array, o: unknown, _d: unknown, tr: unknown) => logDocUpdate(u.length, o, tr));
    pagesArray();
    lastPageListEmitKey = '';
    lastActivePageEmitKey = '';
    lastPagesEmitKey = '';
    emitPageList();
    emitActivePage();
    if (persistLocally) {
      persistence = new IndexeddbPersistence(boardPersistenceKey(boardId), doc);
      // Overwrite the desktop board file with the compact doc; never merge the bloated file back.
      // The worker is seeded with the compact bytes, and saveNow writes them
      // off-thread — no main-thread encode, prompt shrunken file.
      stopDesktopMirror = attachDesktopMirror(doc, boardId, {
        load: false,
        seed: afterBytes ?? undefined,
        hasContent: true,
        saveNow: true,
      });
      try {
        await withIdbTimeout(
          (persistence as unknown as { whenSynced: Promise<void> }).whenSynced,
          `compactBoard:${boardId}`
        );
      } catch (e) {
        netLog.warn('compact idb sync failed', () => ({ err: String(e) }));
      }
      try {
        const flushed = await flushIndexedDbPersistence(persistence);
        if (!flushed) netLog.warn('compact idb flush failed', () => ({ boardId }));
      } catch (e) {
        netLog.warn('compact idb flush failed', () => ({ err: String(e) }));
      }
    } else {
      persistence = null;
    }
    // No server copy exists; peers were absent (compactHasLiveReplica), so rejoin on the fresh doc.
    attachSync(doc, boardId);
    bumpCurrentBoard();
    emitBoardReady();
    netLog.info('compactBoard done', () => ({ boardId, before, after }));
    estDocBytes = after;
    return { before, after, didCompact: true };
  } finally {
    compactInFlight = false;
  }
}

if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__compactBoard = compactBoard;
  (window as unknown as Record<string, unknown>).__maybeAutoCompact = maybeAutoCompact;
  // Live shape count for console checks and the P2P end-to-end script.
  (window as unknown as Record<string, unknown>).__reviewShapeCount = () => board.size;
  /**
   * Board composition for console diagnosis (heavy boards): shape and point
   * counts, doc bytes, a dry-run compact size (tombstone weight), and whether
   * auto-compact is latched off by past collaborators. Explicit call only —
   * the dry-run encodes twice and can stall a huge board for a minute.
   * Usage: `await __reviewBoardStats()`.
   */
  (window as unknown as Record<string, unknown>).__reviewBoardStats = async () => {
    if (!currentBoardId) return { error: 'no board open' };
    let shapes = 0;
    let points = 0;
    const big: Array<{ id: string; type: unknown; points: number }> = [];
    for (const [key, m] of board.entries()) {
      shapes += 1;
      try {
        const shape = m as Y.Map<unknown>;
        const p = shape.get('points');
        const n = p instanceof Y.Array ? p.length : 0;
        points += n;
        if (n >= 2000) big.push({ id: key, type: shape.get('type'), points: n });
      } catch {
        /* unreadable shape */
      }
    }
    big.sort((a, b) => b.points - a.points);
    const docBytes = Y.encodeStateAsUpdate(doc).length;
    let compactBytes = -1;
    try {
      const probe = new Y.Doc({ gc: false } as unknown as Record<string, unknown>);
      const cBoard = probe.getMap<Y.Map<unknown>>('shapes');
      for (const [key, m] of board.entries()) {
        const src = m as Y.Map<unknown>;
        const nm = new Y.Map<unknown>();
        for (const [k, v] of src.entries()) {
          if (v instanceof Y.Array) {
            const arr = new Y.Array<unknown>();
            arr.insert(0, v.toArray() as unknown[]);
            nm.set(k, arr);
          } else if (v instanceof Y.Map) {
            const sub = new Y.Map<unknown>();
            for (const [sk, sv] of (v as Y.Map<unknown>).entries()) sub.set(sk, sv);
            nm.set(k, sub);
          } else {
            nm.set(k, v as unknown);
          }
        }
        cBoard.set(key, nm);
      }
      for (const [k, v] of meta.entries()) (probe.getMap('meta') as Y.Map<unknown>).set(k, v);
      compactBytes = Y.encodeStateAsUpdate(probe).length;
      probe.destroy();
    } catch {
      compactBytes = -1;
    }
    return {
      boardId: currentBoardId,
      shapes,
      points,
      docBytes,
      compactBytes,
      wouldSave: compactBytes >= 0 ? docBytes - compactBytes : null,
      bigShapes: big.slice(0, 20),
      compactLatched: boardHadRemoteCollaborators(currentBoardId),
      lastPeerAt: lastRemotePeerAt(currentBoardId),
    };
  };
  // Media check for the end-to-end script: refs in the doc, inline copies, bytes held here.
  (window as unknown as Record<string, unknown>).__reviewMedia = async () => {
    const hashes = collectBlobHashes(board.entries());
    let inline = 0;
    for (const m of board.values()) if (m.get('src') || m.get('pages')) inline += 1;
    let held = 0;
    for (const h of hashes) if (await mediaBlobStore().has(h)) held += 1;
    return { refs: hashes.length, inline, held, docBytes: Y.encodeStateAsUpdate(doc).length };
  };
}

export function clearShapeKeys(id: string, keys: string[]): void {
  // Flush coalesced geometry first so the observer does not rebuild the view
  // from a stale doc while a heavy (points) patch is still pending.
  flushWriteGate();
  transact(() => {
    const m = board.get(id);
    if (!m) return;
    for (const key of keys) m.delete(key);
  });
}

export function onPageChange(cb: () => void): () => void {
  pageListeners.add(cb);
  return () => {
    pageListeners.delete(cb);
  };
}

/** Synced page list changed (count / ids) ��� does not switch anyone's active page. */
export function onPageListChange(cb: () => void): () => void {
  pageListListeners.add(cb);
  return () => {
    pageListListeners.delete(cb);
  };
}

/** Local active page changed ��� canvas should reload that page only. */
export function onActivePageChange(cb: () => void): () => void {
  activePageListeners.add(cb);
  return () => {
    activePageListeners.delete(cb);
  };
}

function emitPages(): void {
  const key = pagesEmitKey();
  if (key === lastPagesEmitKey) return;
  lastPagesEmitKey = key;
  for (const l of [...pageListeners]) l();
}

function pagesArray(): Y.Array<string> {
  if (!pagesObserved) {
    pages.observe((ev: Y.YArrayEvent<string>) => {
      // ponytail: ignore dedup repairs to avoid ping-pong with 3 peers
      if ((ev as unknown as { transaction?: { origin?: unknown } }).transaction?.origin === 'dedup') return;
      // ponytail: heal FIRST — emitPageList notifies PageBar, whose
      // currentPageId() silently heals the var without emit; healing here makes
      // that a no-op, and the unconditional emitActivePage below (fingerprinted)
      // guarantees the engine reloads on a real page change exactly once
      healActivePageToList();
      emitPageList();
      emitActivePage();
    });
    // Synced page names ride the same page-list update.
    pageNames.observe(() => {
      emitPageList();
    });
    pagesObserved = true;
  }
  return pages;
}

function pageHasLiveShapes(pageId: string): boolean {
  if (pageId === 'main') {
    for (const key of board.keys()) {
      if (!key.includes(':')) return true;
    }
    return false;
  }
  const prefix = pageId + ':';
  for (const key of board.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Point activePageId at a live page without emitting. Callers follow with
 * emitPageList()/emitActivePage() (both fingerprinted no-ops when unchanged).
 * Concurrent peer deletes can empty the Y pages array — restore `main` then
 * heal so the engine is not stuck filtering on a deleted id.
 */
function healActivePageToList(): void {
  let raw = pagesArray().toArray();
  if (raw.length === 0) {
    ensurePages();
    raw = pagesArray().toArray();
    if (raw.length === 0) return;
  }
  if (raw.includes(activePageId)) return;
  // The opener's stored page wins over list order (re-entry lands where you
  // left off); otherwise keep a page with live shapes. Never yanks the live
  // page on remote adds — this only runs when the current id is gone.
  activePageId = preferredListedPageId(raw, readStoredPageId(), pageHasLiveShapes);
  try {
    localStorage.setItem(pageKey(currentBoardId), activePageId);
  } catch {
    /* ignore */
  }
}

export function listPages(): string[] {
  const a = pagesArray();
  if (a.length === 0) {
    return ['main'];
  }
  const arr = a.toArray();
  const seen = new Set<string>();
  const uniq: string[] = [];
  let dup = false;
  for (const id of arr) {
    if (seen.has(id)) dup = true;
    else {
      seen.add(id);
      uniq.push(id);
    }
  }
  if (dup) {
    // ponytail: only leader dedups to avoid 3-peer ping-pong (other tabs of
    // the same user still count — collectPeers hides those)
    if (!isAwarenessLeader()) return uniq;
    queueMicrotask(() => {
      doc.transact(() => {
        const cur = a.toArray();
        const s = new Set<string>();
        const u: string[] = [];
        for (const id of cur) if (!s.has(id)) { s.add(id); u.push(id); }
        if (u.length !== cur.length) {
          a.delete(0, a.length);
          if (u.length) a.push(u);
        }
      }, 'dedup');
    });
    return uniq;
  }
  return arr;
}

export function currentPageId(): string {
  const list = listPages();
  if (!list.includes(activePageId)) {
    activePageId = preferredListedPageId(list, null, pageHasLiveShapes);
  }
  return activePageId;
}

export function currentPagePrefix(): string {
  return pagePrefix(currentPageId());
}

function pagePrefix(pageId: string): string {
  return pageId === 'main' ? '' : pageId + ':';
}

/** Drop a captured page id if that page was deleted before the shape landed. */
export function liveBoardPageId(pageId?: string | null): string {
  if (pageId) {
    const listed = pagesArray();
    if (listed.length === 0) {
      if (pageId === 'main') return pageId;
    } else if (listed.toArray().includes(pageId)) {
      return pageId;
    }
  }
  return currentPageId();
}

/** Hot-path page filter: uses in-memory activePageId only (no storage / Y reads). */
export function isOnActivePage(key: string): boolean {
  if (activePageId === 'main') return !key.includes(':');
  return key.startsWith(activePageId + ':');
}

export function setCurrentPage(id: string): void {
  if (activePageId === id) {
    // Still persist if storage was missing, but don't re-emit.
    try {
      localStorage.setItem(pageKey(currentBoardId), id);
    } catch {
      /* ignore */
    }
    return;
  }
  activePageId = id;
  try {
    localStorage.setItem(pageKey(currentBoardId), id);
  } catch {
    /* ignore */
  }
  emitActivePage();
  // The newly visible page may reference media we never fetched.
  scheduleMediaPrefetch();
}

export function addPage(): void {
  const a = pagesArray();
  if (a.length === 0) {
    doc.transact(() => {
      if (a.length === 0) a.push(['main']);
    }, null);
  }
  const pid = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  transact(() => pagesArray().push([pid]));
  setCurrentPage(pid);
  bumpCurrentBoard();
}

export function deletePage(id: string): void {
  const a = pagesArray();
  if (a.length <= 1) return;
  const idx = a.toArray().indexOf(id);
  if (idx < 0) return;
  const isMain = id === 'main';
  transact(() => {
    const doomed = new Set<string>();
    for (const key of [...board.keys()]) {
      const del = isMain ? !key.includes(':') : key.startsWith(id + ':');
      if (del) {
        board.delete(key);
        doomed.add(key);
      }
    }
    if (pageNames.has(id)) pageNames.delete(id);
    // ponytail: delete order entries by index ranges, no full rewrite —
    // the update stays O(deleted) instead of O(board) and always fits the wire
    const arr = order.toArray();
    let i = arr.length - 1;
    while (i >= 0) {
      if (!doomed.has(arr[i])) {
        i--;
        continue;
      }
      let j = i;
      while (j >= 0 && doomed.has(arr[j])) j--;
      order.delete(j + 1, i - j);
      i = j;
    }
    a.delete(idx, 1);
  });
  // ponytail: deleting the active page is a real page switch — heal the var
  // BEFORE emitPageList (whose PageBar callback would silently heal it without
  // emit), then emitActivePage reloads the engine exactly once (fingerprinted)
  healActivePageToList();
  emitPageList();
  emitActivePage();
  bumpCurrentBoard();
}

/** Custom display name for a page (synced). Null = default "Page N". */
export function pageName(id: string): string | null {
  try {
    const raw = pageNames.get(id);
    if (typeof raw !== 'string') return null;
    const v = raw.trim().slice(0, 40);
    return v || null;
  } catch {
    return null;
  }
}

/** Rename a page (right-click in the page menu). Empty clears back to default. */
export function renamePage(id: string, name: string): void {
  const v = name.trim().slice(0, 40);
  transact(() => {
    if (!v) {
      if (pageNames.has(id)) pageNames.delete(id);
    } else if (pageNames.get(id) !== v) {
      pageNames.set(id, v);
    }
  });
}

export function pageOfKey(key: string): string {
  const idx = key.indexOf(':');
  return idx === -1 ? 'main' : key.slice(0, idx);
}
