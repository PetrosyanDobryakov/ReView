import * as Y from 'yjs';
import { perfHook } from '../core/perfHook';
import { Camera } from './Camera';
import { Grid } from './Grid';
import * as store from '../core/store';
import { COLORS, defaultFontSizeFor, docPageCount, docPageIndex, docPageStep, mediaUrl, parseDocLinks, type DocLink, TABLE_FONT, TEXT_FONT, TEXT_LINE_HEIGHT, BOARD_TYPEFACE, boardFont, containedInShape, cropFractions, uncroppedBox, restoreUncroppedBox, withAlpha, frameHeaderHeight, frameTitleLine, flashcardSideText, rollDieValue, parseThread, tableCellStyle, TABLE_PILL_OUT, TABLE_PILL_R, TABLE_PILL_SPLIT, TEXT_TOOL_WRAP_W } from '../core/shapes';
import {
  drawPenStroke,
  drawShape,
  getImage,
  getVideo,
  getAudio,
  hasFill,
  onImageLoad,
  onVideoLoad,
  onAudioLoad,
  pointInShape,
  shapeLassoProbes,
  displayInk,
  readableTextOn,
  tableAxisIndex,
  tableCellAt,
  tableCellRect,
  tableGrid,
  hostRiderIds,
  canHostRiders,
  themeFor,
  intersects,
  normalizeBox,
  measureMixedLine,
  arrowHitPolyline,
  setPaintZoom,
  withPaintZoom,
  mediaLodForScreenPx,
  type MediaPaintLod,
  boardNeedsMediaPaint,
  toggleVideoPlayback,
  toggleAudioPlayback,
  isVideoPlaying,
  isAudioPlaying,
  pauseAllMedia,
  AUDIO_CARD_W,
  AUDIO_CARD_H,
} from '../core/shapes';
import {
  MEDIA_SYNC_SLOP_S,
  MEDIA_WARN_GRACE_MS,
  MEDIA_WARN_MS,
  decodeMediaState,
  encodeMediaState,
  followMediaEnabled,
  localMediaVolume,
  seekTargetAt,
  type MediaState,
} from '../core/mediaRoles';
import { loadUser } from '../core/user';
import {
  MEDIA_MAX_BYTES,
  AUDIO_MAX_BYTES,
  isGifMime,
  isVideoMime,
  isAudioMime,
  resolveFileMime,
  imageDownloadExt,
  videoDownloadExt,
  audioDownloadExt,
} from '../core/media';
import { ingestDataUrlAsBlob, onBlobResolved, primeBlobUrl, warmVisibleBlobMedia } from '../core/mediaBlobs';
import { localToWorld, rotatedAabb, withShapeRotation, worldToLocal, shapeRotation, degToRad, ROTATE_HANDLE_OFFSET_PX, rotateHandleLocal, rotateHandleOnBox, mapShapeThroughHostResize, mapShapeThroughLocalMap, reanchorCroppedBox } from '../core/transform';
import {
  ROTATE_CW_DISC_RADIUS_SCALE,
  ROTATE_CW_ICON_RADIUS_SCALE,
  strokeRotateCwIcon,
} from '../core/rotateIcon';
import { jpegToPdf, shapesToSvg } from '../core/exportVector';
import { onFormulaLoad } from '../core/formula';
import { shapesFromClipboardText } from '../core/clipboardShapes';
import { t } from '../ui/i18n';
import { readLocale } from '../core/locale';
import { splitStrokeByErasedIndices } from './strokeClip';
import type { ShapeBox, ShapeView } from '../core/shapes';
import { HANDLES, Tools, pointInPolygon, polylineHitsPolygon } from './tools';
import type { HandleId, PointerInfo, Tool, ToolId } from './tools';
import type { PeerCursor } from '../net';
import { sendCursor, publishTool, publishFocus, publishSelection, publishConfetti, publishSummon } from '../net';
import { samePeerSelection } from '../net/peerSelection';
import {
  CONFETTI_ERUPT_MS,
  CONFETTI_FRENZY_POWER,
  CONFETTI_MAX_LIVE,
  CONFETTI_STALE_MS,
  confettiBurstParams,
  mulberry32,
  nextConfettiPower,
  samePeerConfetti,
} from '../net/peerConfetti';
import type { PatchBatch } from '../core/writeGate';
import { ICON_PATHS, LASSO_HANDLE, type IconName } from '../ui/icons';
import {
  handleDrawRadiusScale,
  handleHitRadius,
  isCoarsePointer,
  portHitRadius,
  rotateHitRadius,
} from '../core/pointerEnv';
import {
  buildEdgeIndex,
  computeSnap,
  groupBox,
  snapAgainstIndex,
  snapEdges,
  visualBox,
  type AlignGuide,
  type AlignKind,
  type EdgeIndex,
  alignViews,
} from '../core/align';
import { portPos, PORTS, EDGE_PORTS, type PortId, connectedArrowGeometry, worldPortDir, arrowBounds, withArrowVisualBounds, arrowWaypoints, projectArrowInsert, removeArrowWaypoint } from '../core/shapes';
void PORTS;
import { getToolBinds, getColorBinds } from '../core/keybindings';
import { updatePenSettings, updateShapeSettings, penStrokeWidthForSize, shapeStrokeValue } from '../core/settings';
import { readPenSlots, readPenSize } from '../core/penColors';
import { cursorCssForTool, clearToolCursorCache } from './toolCursors';
import {
  aimPeerMotion,
  applyRealtimePeerPose,
  initPeerMotion,
  peerMotionShouldAnimate,
  pushPeerSample,
  snapPeerMotionToSample,
  stepPeerMotion,
  PEER_MOTION_HOLD_SEC,
  PEER_MOTION_REALTIME_HOLD_SEC,
  REALTIME_LEAD_SEC,
  type PeerMotionState,
} from '../core/peerMotion';
import { notePeerRenderDt } from '../net/hitchDebug';
import { onPrefsChange, readPrefs } from '../core/prefs';
import { clearOrbitView, ORBIT_COLORS, setOrbitView } from '../core/orbit';
import { ORBIT_DRAW } from '../core/orbitDraw';
import { drawOrbitDotGrid, drawOrbitEraseMark, drawOrbitLock, ORBIT_LOCK_MS, orbitPaperActive } from './orbitField';
import { OrbitFx } from './orbitFx';
import type { PeerDraft, PeerErasePreview } from '../net/types';

/**
 * Draft-tip dead-reckon window (F4): bridges ~5 Hz relay batches plus jitter.
 * Self-tuning — dense samples keep the age tiny so the aim equals the sample.
 * Kept short on purpose: a stop must settle fast, not leave a comet tail.
 */
const DRAFT_TIP_LEAD_SEC = 0.25;

/** Laser-pointer trail lifetime after the tip stops (local + peers). */
const LASER_FADE_MS = 1500;
/** Flip-card squash-stretch + dice shuffle durations. */
const FLIP_MS = 260;
const DIE_MS = 550;

/** True when live draft geometry/style needs a repaint (tip can move at fixed vert count). */
function peerDraftPaintDirty(a: PeerDraft | null | undefined, b: PeerDraft | null | undefined): boolean {
  if (Boolean(a) !== Boolean(b)) return true;
  if (!a || !b) return false;
  if (a.stroke !== b.stroke || a.strokeWidth !== b.strokeWidth) return true;
  if ((a.alpha ?? 0.85) !== (b.alpha ?? 0.85)) return true;
  if (!!a.dashed !== !!b.dashed || !!a.laser !== !!b.laser) return true;
  const ap = a.points;
  const bp = b.points;
  if (ap.length !== bp.length) return true;
  const n = ap.length;
  if (n >= 2 && (ap[n - 2] !== bp[n - 2] || ap[n - 1] !== bp[n - 1])) return true;
  if (n >= 4 && (ap[0] !== bp[0] || ap[1] !== bp[1])) return true;
  return false;
}

/** Cheap erase-preview equality — avoid JSON.stringify on the awareness hot path. */
function samePeerErasePreview(a: PeerErasePreview | null | undefined, b: PeerErasePreview | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.x !== b.x || a.y !== b.y || a.r !== b.r || a.mode !== b.mode) return false;
  if (a.whole.length !== b.whole.length) return false;
  for (let i = 0; i < a.whole.length; i++) {
    if (a.whole[i] !== b.whole[i]) return false;
  }
  const ap = a.partial ?? null;
  const bp = b.partial ?? null;
  if (ap === bp) return true;
  if (!ap || !bp) return !ap && !bp;
  const aKeys = Object.keys(ap);
  const bKeys = Object.keys(bp);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    const ai = ap[k];
    const bi = bp[k];
    if (!bi || ai.length !== bi.length) return false;
    for (let i = 0; i < ai.length; i++) {
      if (ai[i] !== bi[i]) return false;
    }
  }
  return true;
}

/** Paper-like saturated confetti bits that read on light/dark board chrome (no glow orbs). */
const CONFETTI_COLORS = ['#e03131', '#f08c00', '#fab005', '#37b24d', '#1c7ed6', '#ae3ec9', '#f06595', '#212529', '#f8f9fa'];
/** Confetti bits per second while a frenzy eruption is on. */
const ERUPT_RATE = 420;

const CROP_CURSORS: Record<HandleId, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
};

function peerToolOutline(paperBg: string): string {
  return themeFor(paperBg).text;
}

const PEER_TOOL_ICON: Record<string, IconName> = {
  select: 'select',
  lasso: 'lasso',
  pan: 'pan',
  pen: 'pen',
  eraser: 'eraser',
  rect: 'rect',
  ellipse: 'ellipse',
  sticky: 'sticky',
  text: 'text',
  arrow: 'arrow',
  graph: 'graph',
  calculator: 'calculator',
  diamond: 'diamond',
  frame: 'frame',
  triangle: 'triangle',
  parallelogram: 'parallelogram',
  hexagon: 'hexagon',
  cylinder: 'cylinder',
  terminator: 'terminator',
  subroutine: 'subroutine',
  display: 'display',
  table: 'table',
};

function peerToolIcon(tool: string | null | undefined): IconName {
  if (tool && PEER_TOOL_ICON[tool]) return PEER_TOOL_ICON[tool];
  return 'select';
}

/**
 * Peer cursor = their tool glyph.
 * Fill = peer color; outline = local paper theme (black on light / light on dark).
 * Open stroke icons (pan/hand, etc.) must not be filled — canvas fill() invents garbage regions.
 */
const peerPathCache = new Map<IconName, Path2D>();
let peerHandlePath: Path2D | null = null;

/** Icons that are line art only (same as UI `fill="none"`). */
const PEER_STROKE_ONLY = new Set<IconName>(['pan', 'text', 'arrow', 'graph', 'eraser']);

function peerPath(icon: IconName): Path2D {
  let p = peerPathCache.get(icon);
  if (!p) {
    p = new Path2D(ICON_PATHS[icon]);
    peerPathCache.set(icon, p);
  }
  return p;
}

function paintPeerToolGlyph(
  ctx: CanvasRenderingContext2D,
  icon: IconName,
  size: number,
  fill: string,
  outline: string,
  worldStroke: number
): void {
  ctx.save();
  ctx.translate(-size / 2, -size / 2);
  const scale = size / 24;
  ctx.scale(scale, scale);
  // Match toolbelt pan fit so the hand isn't clipped/odd in the 24² box.
  if (icon === 'pan') {
    ctx.translate(12, 12);
    ctx.scale(0.88, 0.88);
    ctx.translate(-13, -12.5);
  } else if (icon === 'pen') {
    ctx.translate(12, 12);
    ctx.scale(0.86, 0.86);
    ctx.translate(-12, -12);
  }
  const path = peerPath(icon);
  if (icon === 'lasso' && !peerHandlePath) peerHandlePath = new Path2D(LASSO_HANDLE);
  const handle = icon === 'lasso' ? peerHandlePath : null;
  const lw = worldStroke / scale;
  const strokeOnly = PEER_STROKE_ONLY.has(icon);
  // Pan uses a thinner stroke in the toolbelt; keep that proportion.
  const bodyMul = icon === 'pan' ? 0.85 : 1;

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (strokeOnly) {
    ctx.strokeStyle = outline;
    ctx.lineWidth = lw * 2.6 * bodyMul;
    ctx.stroke(path);
    if (handle) ctx.stroke(handle);
    ctx.strokeStyle = fill;
    ctx.lineWidth = lw * 1.35 * bodyMul;
    ctx.stroke(path);
    if (handle) ctx.stroke(handle);
  } else {
    ctx.strokeStyle = outline;
    ctx.lineWidth = lw * 2.15;
    ctx.stroke(path);
    if (handle) ctx.stroke(handle);

    ctx.fillStyle = fill;
    ctx.fill(path);

    ctx.strokeStyle = fill;
    ctx.lineWidth = lw;
    ctx.stroke(path);
    if (handle) ctx.stroke(handle);
  }

  ctx.restore();
}

import { settings } from '../core/settings';
import { htmlStoresRichMarkup, spansToPlain, htmlToSpans, parseStoredRich, sanitizeRichHtml, measureStyleFromSpans } from '../core/richText';
import { wrapLinesByWidth } from '../core/textLayout';

export interface EditTarget {
  id: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  /** Character-level HTML when the overlay has mixed formatting. */
  richHtml?: string;
  fontSize: number;
  color: string;
  type: string | null;
  centered: boolean;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  textAlign: 'left' | 'center' | 'right';
  highlight: boolean;
  /** Table cell being edited (overlay covers one cell, commit writes cells[]). */
  tableCell?: { row: number; col: number };
  /** Degrees. Overlay rotates around the cell's world top-left. */
  rotation?: number;
}

export interface GraphEditTarget {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  expr: string;
}

export interface CalculatorEditTarget {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  stroke: string;
  strokeWidth: number;
  rotation?: number;
}

export interface EngineEvents {
  onSelection?: (ids: string[]) => void;
  onStats?: (stats: { zoom: number; shapes: number }) => void;
  onEditText?: (target: EditTarget | null) => void;
  onEditGraph?: (target: GraphEditTarget | null) => void;
  onEditCalculator?: (target: CalculatorEditTarget | null) => void;
  /** Ask the host to commit the currently open text editor (editor is being replaced). */
  onRequestCommitText?: () => void;
  /** Ask the host to toggle the UI chrome (KeyH) — session-only, never persisted. */
  onToggleUi?: () => void;
  /** Ask the host to open board search (Ctrl+F). */
  onSearch?: () => void;
  onTool?: (id: ToolId) => void;
  onError?: (message: string) => void;
  onToast?: (message: string) => void;
  onCrop?: (active: boolean) => void;
  onContextMenu?: (menu: { x: number; y: number; shapeId: string | null; type: string | null; locked: boolean }) => void;
  onInfo?: (info: { title: string; lines: string[] } | null) => void;
  /** Comment thread popup (pin click / new pin). Null closes. */
  onComment?: (id: string | null) => void;
  onExportRegion?: (rect: ShapeBox | null) => void;
  /**
   * Shared media countdown/info for the notice center. Fired when a fresh
   * play state (ours or a followed peer's) schedules a start: `mode`
   * countdown fills over `ms`, info drains. × in UI cancels the pending
   * start via cancelPendingMedia; fill end re-applies (idempotent).
   */
  onMediaNotice?: (n: { shapeId: string; kind: 'audio' | 'video'; name: string; mode: 'countdown' | 'info'; ms: number }) => void;
}

const TOOL_KEYS_FALLBACK: Record<string, ToolId> = {
  KeyV: 'select',
  KeyP: 'pen',
  KeyR: 'rect',
  KeyO: 'ellipse',
  KeyL: 'arrow',
  KeyS: 'sticky',
  KeyG: 'graph',
  KeyT: 'text',
  KeyE: 'eraser',
};

/** True when any binding (including empty) was set for this tool in stored binds. */
function toolBindExplicitlyCleared(tool: ToolId, binds: Record<ToolId, string>): boolean {
  return Object.prototype.hasOwnProperty.call(binds, tool) && !binds[tool];
}

const PAPER_MS = 280;

/** Rolling render-loop health (fps + paint cost), sampled per second. */
export type LoopStats = {
  fps: number;
  paintAvgMs: number;
  paintMaxMs: number;
};

let lastLoopStats: LoopStats | null = null;

/** Loop health for diagnostics (dev readout). Null before the first second. */
export function getLastLoopStats(): LoopStats | null {
  return lastLoopStats;
}

/**
 * Main-thread blocks (>=50 ms tasks): GC pauses, layout storms, giant
 * uploads. Always on (observer fires only on anomalies) — the readout
 * needs it exactly when input mysteriously vanishes for 300 ms.
 */
export type JankStats = { longtasks: number; maxMs: number };

const jankStats: JankStats = { longtasks: 0, maxMs: 0 };

try {
  if (typeof PerformanceObserver !== 'undefined') {
    const observer = new PerformanceObserver((list) => {
      try {
        for (const entry of list.getEntries()) {
          const d = entry.duration;
          if (d < 50) continue;
          jankStats.longtasks += 1;
          if (d > jankStats.maxMs) jankStats.maxMs = Math.round(d);
        }
      } catch {
        /* ignore */
      }
    });
    observer.observe({ type: 'longtask', buffered: true } as PerformanceObserverInit);
  }
} catch {
  /* Safari / older engines may lack longtask */
}

/** Jank counters for diagnostics (dev readout). */
export function getJankStats(): JankStats {
  return { ...jankStats };
}

function parseHex(color: string): [number, number, number] | null {
  const raw = color.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(raw)) return null;
  return [parseInt(raw.slice(1, 3), 16), parseInt(raw.slice(3, 5), 16), parseInt(raw.slice(5, 7), 16)];
}

function mixHex(from: string, to: string, t: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  if (!a || !b) return to;
  const u = 1 - (1 - t) * (1 - t) * (1 - t);
  const ch = (x: number, y: number) => Math.round(x + (y - x) * u);
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${hex(ch(a[0], b[0]))}${hex(ch(a[1], b[1]))}${hex(ch(a[2], b[2]))}`;
}

const HANDLE_POS: Record<HandleId, [number, number]> = {
  nw: [0, 0],
  n: [0.5, 0],
  ne: [1, 0],
  e: [1, 0.5],
  se: [1, 1],
  s: [0.5, 1],
  sw: [0, 1],
  w: [0, 0.5],
};

/** Raster export soft-cap: browsers throw / OOM past ~16k on a side. */
export const EXPORT_MAX_SIDE = 8192;
export const EXPORT_MAX_AREA = 64_000_000;

/**
 * Snap anchors skipped on documents: dense text everywhere makes every drag
 * magnetic. Photos still snap to photos; text-like shapes stop pulling.
 */
const DOC_SNAP_SKIP: ReadonlySet<string> = new Set(['text', 'sticky', 'comment', 'flashcard', 'table']);

/** True when a raster export of this box at this scale would exceed the cap. */
export function exceedsExportCap(box: ShapeBox, scale: number): boolean {
  const pad = 4;
  const width = Math.max(1, Math.round((box.w + pad * 2) * scale));
  const height = Math.max(1, Math.round((box.h + pad * 2) * scale));
  return width > EXPORT_MAX_SIDE || height > EXPORT_MAX_SIDE || width * height > EXPORT_MAX_AREA;
}

export class Engine {
  readonly camera = new Camera();
  readonly grid = new Grid();
  readonly tools = new Tools();
  readonly views = new Map<string, ShapeView>();
  readonly selection = new Set<string>();
  events: EngineEvents = {};
  editing = false;
  editId: string | null = null;
  /** False after destroy — async image/paste must not write into the next board. */
  alive = true;
  /** Page the open overlay was started on (new text must not land after a page switch). */
  private editPageId: string | null = null;
  private graphEditId: string | null = null;
  private graphEditOrig = '';
  private calcEditId: string | null = null;
  remotePeers: PeerCursor[] = [];
  /**
   * Arrow insert preview (screen-space dot on the shaft while hovering it).
   * Set/cleared by the select tool; painted in drawSelection. Null hides it.
   */
  arrowInsertPreview: { shapeId: string; x: number; y: number } | null = null;
  /**
   * Critically-damped peer cursor state (display pose + velocity + samples).
   * Purely local — awareness rate unchanged.
   */
  private peerLerp = new Map<number, PeerMotionState>();
  /**
   * Draft-tip motion per peer (F4). Same motion machine as cursors, fed with
   * the stroke tip so sparse links dead-reckon between packets.
   */
  private peerDraftTip = new Map<number, PeerMotionState>();
  private peersAnimating = false;
  private frameDt = 1 / 60;
  /** Spring-follow remote cursors; default on = smooth follow, off snaps to latest sample. */
  private smoothPeerCursors = true;
  /** Last applied summon `at` per peer (one-shot bring-to-me). */
  private summonSeen = new Map<number, number>();
  /**
   * Laser-pointer trails fading out: own stroke (`self`) + one per peer that
   * stopped drawing. Never shapes, never synced — pure overlay with a deadline.
   */
  private laserFades = new Map<string, { points: number[]; stroke: string; strokeWidth: number; until: number }>();
  /** Card flip / dice roll animation start (performance.now) per shape id. */
  private flipAnims = new Map<string, number>();
  private dieAnims = new Map<string, number>();
  /** Current rAF timestamp for paint-time animation. */
  private frameNow = 0;
  /** Loop health counters (snapshotted to lastLoopStats every second). */
  private loopFrames = 0;
  private loopWindowStart = 0;
  private loopPaintCount = 0;
  private loopPaintTotal = 0;
  private loopPaintMax = 0;
  /** Animated-media scan (walks every view) runs at most this often, not per frame. */
  private mediaPaintAt = 0;
  private mediaPaintNeeds = false;
  private static readonly MEDIA_SCAN_MS = 250;
  /** Last edited cell per table (row/col ops + active-cell outline target it). */
  private tableActive = new Map<string, { r: number; c: number }>();

  setPeers(peers: PeerCursor[]): void {
    const prevById = new Map(this.remotePeers.map((p) => [p.id, p]));
    let shouldPaint = peers.length !== this.remotePeers.length;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const wall = Date.now();
    const smooth = this.smoothPeerCursors && !this.reduceMotion;

    const live = new Set(peers.map((p) => p.id));
    for (const id of [...this.peerLerp.keys()]) {
      if (!live.has(id)) {
        this.peerLerp.delete(id);
        shouldPaint = true;
      }
    }
    for (const id of [...this.peerDraftTip.keys()]) {
      if (!live.has(id)) this.peerDraftTip.delete(id);
    }
    for (const id of [...this.peerConfettiSeen.keys()]) {
      if (!live.has(id)) this.peerConfettiSeen.delete(id);
    }
    for (const id of [...this.summonSeen.keys()]) {
      if (!live.has(id)) this.summonSeen.delete(id);
    }

    for (const peer of peers) {
      const old = prevById.get(peer.id);
      if (
        !old ||
        old.color !== peer.color ||
        old.name !== peer.name ||
        old.tool !== peer.tool ||
        old.page !== peer.page ||
        old.viewing !== peer.viewing ||
        peerDraftPaintDirty(old.draft, peer.draft) ||
        !samePeerErasePreview(old.erasePreview, peer.erasePreview) ||
        old.focus !== peer.focus ||
        !samePeerSelection(old.selection, peer.selection) ||
        !samePeerConfetti(old.confetti, peer.confetti)
      ) {
        shouldPaint = true;
      }
      // Replay remote confetti cannon once per burst id (awareness-only FX).
      const burst = peer.confetti;
      if (burst) {
        const seen = this.peerConfettiSeen.get(peer.id);
        if (seen !== burst.id) {
          this.peerConfettiSeen.set(peer.id, burst.id);
          if (wall - burst.t <= CONFETTI_STALE_MS) {
            this.triggerConfetti(burst.x, burst.y, burst.seed, false, burst.power);
          }
        }
      }
            // Laser pointer: while the peer draws, the live draft glows (render
      // below); once the draft clears, keep its last geometry fading.
      const key = `peer-${peer.id}`;
      if (peer.draft?.laser && peer.draft.points.length >= 4) {
        if (this.laserFades.has(key)) this.laserFades.delete(key);
      } else if (old?.draft?.laser && old.draft.points.length >= 4 && !peer.draft) {
        this.laserFades.set(key, {
          points: old.draft.points.slice(),
          stroke: old.draft.stroke,
          strokeWidth: old.draft.strokeWidth,
          until: now + LASER_FADE_MS,
        });
        this.peersAnimating = true;
        shouldPaint = true;
      }
      // Bring-to-me summon (host → me or everyone): fresh (15s) + same
      // page only, applied once by `at`. The camera eases there; any of
      // my inputs overrides mid-flight.
      const summon = peer.summon;      if (summon) {
        const seenAt = this.summonSeen.get(peer.id) ?? -1;
        if (summon.at > seenAt) {
          this.summonSeen.set(peer.id, summon.at);
          let me = '';
          try {
            me = loadUser().id;
          } catch {
            /* ignore */
          }
          if (
            (summon.to === '*' || (me !== '' && summon.to === me)) &&
            wall - summon.at < 15000
          ) {
            const myPage = store.currentPageId();
            if (peer.page == null || peer.page === myPage) {
              this.camera.flyTo(summon.x, summon.y, summon.zoom);
              this.dirty = true;
              this.events.onToast?.(t(readLocale(), 'summonToast'));
            }
          }
        }
      }
      if (peer.x === null || peer.y === null) {
        if (this.peerLerp.has(peer.id)) {
          this.peerLerp.delete(peer.id);
          shouldPaint = true;
        }
        continue;
      }
      const cur = this.peerLerp.get(peer.id);
      if (!cur) {
        const pos = initPeerMotion(peer.x, peer.y, now);
        this.peerLerp.set(peer.id, pos);
        shouldPaint = true;
      } else if (cur.tx !== peer.x || cur.ty !== peer.y) {
        pushPeerSample(cur, peer.x, peer.y, now);
        // Snap only on a fresh sample. Do not snap when tx is unchanged —
        // unrelated awareness emits would kill realtime dead-reckon between packets.
        if (!smooth) snapPeerMotionToSample(cur);
        shouldPaint = true;
      }
    }

    this.remotePeers = peers;
    if (shouldPaint) this.dirty = true;
  }

  private active: ToolId = 'select';
  private override: ToolId | null = null;
  /** True while Space is physically held — survives setTool so temp-pan stays armed. */
  private spaceHeld = false;
  /** Board drawing surface — overlays use this to distinguish canvas vs chrome hits. */
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  /**
   * Transparent cursor layer above DOM player cards (below chrome): peers'
   * glyphs used to slide under opaque cards. Drafts/selections stay on the
   * main canvas (board content). Null in node tests / stub canvases.
   */
  private cursorCanvas: HTMLCanvasElement | null = null;
  private cursorCtx: CanvasRenderingContext2D | null = null;
  private resizer: ResizeObserver;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private rafId = 0;
  private lastT = 0;
  private lastCam = { x: 0, y: 0, z: 1 };
  private dirty = true;
  /** Last cover signal sent to OrbitSpace (board solid paper → pause shader). */
  private orbitCovered: boolean | null = null;
  /** Last "board is on Orbit paper" signal (mounts the space backdrop under any interface theme). */
  private orbitBoard: boolean | null = null;
  /** Orbit target lock: selection key + when it last changed. */
  private orbitSelKey = '';
  private orbitSelT0 = 0;
  private orbitLockLive = false;
  /** Orbit particles (pen stars, burn-up on delete, create sparks). */
  readonly orbitFx = new OrbitFx();
  /** Set while a partial erase rewrites strokes so onStore does not burn whole strokes. */
  private orbitFxMuted = false;
  private paperFrom = '';
  private paperTo = '';
  private paperFill = '';
  private paperT0 = 0;
  private pointerDown = false;
  /** True only when this press called `dragTool.onDown` (chrome clicks must not fire onUp). */
  private toolArmed = false;
  private panDrag = false;
  /** Camera moved by pan / wheel since the last frame; clamp before painting. */
  private clampPending = false;
  /** Pointer position at the last pan step. */
  private panLast = { x: 0, y: 0 };
  private lastStats = '';
  private dragTool: Tool;
  private offImageLoad: () => void = () => {};
  private offBlobResolved: () => void = () => {};
  private offVideoLoad: () => void = () => {};
  private offAudioLoad: () => void = () => {};
  /** Last shared media state applied per shape (echo + reorder guard). */
  private lastMedia = new Map<string, { at: number; raw: string }>();
  /** Scheduled shared starts waiting out their countdown. */
  private pendingMedia = new Map<string, { timer: ReturnType<typeof setTimeout>; state: MediaState; raw: string }>();
  private readonly bootMs = Date.now();

  private myMediaId(): string {
    try {
      return loadUser().id;
    } catch {
      return '';
    }
  }
  private offFormulaLoad: () => void = () => {};
  private offPrefs: () => void = () => {};
  private erasing = new Set<string>();
  private partialErase = new Map<string, Set<number>>();
  private lastEraseAt: { x: number; y: number } | null = null;
  private pointers = new Map<number, { x: number; y: number; type: string }>();
  private gesture: { dist: number; mid: { x: number; y: number } } | null = null;
  /** Stylus eraser tip (button 5) temporarily overrides the active tool via `override`. */
  private stylusEraserOverride = false;
  /** Touch long-press → context menu (desktop uses RMB). */
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private longPressOrigin: { x: number; y: number; clientX: number; clientY: number } | null = null;
  private longPressFired = false;
  /** Touch double-tap → same as dblclick edit entry. */
  private lastTap: { t: number; x: number; y: number } | null = null;
  private suppressToolUp = false;
  private crop: {
    id: string;
    box: ShapeBox;
    full: ShapeBox;
    mode: 'idle' | 'move' | HandleId;
    start: { x: number; y: number };
    origBox: ShapeBox;
  } | null = null;
  private panStart = { x: 0, y: 0 };
  private reduceMotion = false;
  private reduceMotionMq: MediaQueryList | null = null;
  private onReduceMotionChange = (e: MediaQueryListEvent) => {
    this.reduceMotion = e.matches;
  };
  private exportPick = false;
  private exportRect: ShapeBox | null = null;
  private exportAnchor: { x: number; y: number } | null = null;
  private snapGuides: AlignGuide[] = [];
  private connecting: { fromId: string; fromPort: PortId; cur: { x: number; y: number } } | null = null;
  private hoverPort: { shapeId: string; port: PortId } | null = null;
  // easter egg — confetti cannon from rotation handle triple click
  private confetti: Array<{
    x: number;
    y: number;
    vx: number;
    vy: number;
    life: number;
    color: string;
    w: number;
    h: number;
    rot: number;
    spin: number;
  }> = [];
  private easterRotateClicks = 0;
  private lastEasterTime = 0;
  /** Last replayed peer confetti id per awareness client — fire once per burst. */
  private peerConfettiSeen = new Map<number, number>();
  /** Local spam streak power (1 = normal); climbs when triple-press fires again quickly. */
  private confettiPower = 1;
  /** performance.now() of last local confetti trigger (for streak window). */
  private lastConfettiBurstAt = 0;
  /** Confetti frenzy: erupt from (eruptX, eruptY) until this performance.now(). */
  private eruptUntil = 0;
  private eruptX = 0;
  private eruptY = 0;
  private eruptCarry = 0;

  private observedBoard: Y.Map<Y.Map<unknown>> | null = null;
  private observedMeta: Y.Map<unknown> | null = null;
  private observedOrder: Y.Array<string> | null = null;
  private offPageChange: () => void = () => {};
  private boundPageId: string | null = null;
  /**
   * Document mode (PDF boards): the largest single-page doc in views is the
   * paper sheet. Backdrop turns neutral grey, the grid hides, the pointer
   * clamps to the sheet, and export frames it. Null = endless board.
   */
  private docMode = false;
  private docClip: ShapeBox | null = null;
  private docClipStale = false;
  /** Last pointer-down client coords (clean-click detection for doc links). */
  private downClient: { x: number; y: number } | null = null;
  /** URL currently under the cursor in document mode (cursor override state). */
  private linkHoverUrl: string | null = null;
  /** Regions of the hovered link, for the hover highlight. */
  private linkHoverRects: DocLink[] | null = null;  /** Stacking index into `store.order` — rebuilt on order changes for O(k log k) hit/paint sorts. */
  private orderIndex = new Map<string, number>();
  private orderIndexDirty = true;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true })!;
    this.resize();
    this.resizer = new ResizeObserver(this.resize);
    this.resizer.observe(canvas);
    try {
      if (typeof document !== 'undefined' && canvas.parentElement) {
        const cc = document.createElement('canvas');
        cc.style.position = 'absolute';
        cc.style.inset = '0';
        cc.style.width = '100%';
        cc.style.height = '100%';
        cc.style.pointerEvents = 'none';
        cc.style.zIndex = '150';
        cc.setAttribute('aria-hidden', 'true');
        canvas.parentElement.appendChild(cc);
        const cctx = cc.getContext('2d');
        if (cctx) {
          this.cursorCanvas = cc;
          this.cursorCtx = cctx;
        }
      }
    } catch {
      /* node tests / stub canvas: cursors simply have no top layer */
    }
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('dblclick', this.onDblClick);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    this.canvas.addEventListener('auxclick', this.onAuxClick);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('paste', this.onPaste);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    // File drops are owned by App (images + PDF/TXT) so we don't double-insert.
    this.bindStore();
    store.setLiveViewApplier((batch) => this.applyLivePatches(batch));
    this.offPageChange = store.onActivePageChange(() => {
      const page = store.currentPageId();
      if (page === this.boundPageId) return;
      this.boundPageId = page;
      this.resetToPage();
    });
    this.boundPageId = store.currentPageId();
    this.offImageLoad = onImageLoad(() => {
      this.dirty = true;
    });
    this.offBlobResolved = onBlobResolved(() => {
      this.dirty = true;
    });
    this.offVideoLoad = onVideoLoad(() => {
      this.dirty = true;
    });
    this.offAudioLoad = onAudioLoad(() => {
      this.dirty = true;
    });
    this.offFormulaLoad = onFormulaLoad(() => {
      this.remeasureTextShapes([...this.views.keys()]);
    });
    this.dragTool = this.tool;
    if (typeof matchMedia === 'function') {
      this.reduceMotionMq = matchMedia('(prefers-reduced-motion: reduce)');
      this.reduceMotion = this.reduceMotionMq.matches;
      this.reduceMotionMq.addEventListener('change', this.onReduceMotionChange);
    }
    this.smoothPeerCursors = readPrefs().smoothPeerCursors;
    this.offPrefs = onPrefsChange((prefs) => {
      const wasSmooth = this.smoothPeerCursors;
      this.smoothPeerCursors = prefs.smoothPeerCursors;
      // Leaving smooth mode: drop any spring lead so realtime starts on-sample.
      if (wasSmooth && !prefs.smoothPeerCursors) {
        for (const pos of this.peerLerp.values()) snapPeerMotionToSample(pos);
      }
      clearToolCursorCache();
      this.setCursor(this.toolCursor());
      this.dirty = true;
    });
    // Untouched calc bodies follow --chrome-panel; repaint when Customize theme flips.
    window.addEventListener('review-chrome-theme', this.onChromeTheme);
    // Solid (non-Orbit) paper fills the canvas opaquely — pause the space shader while covered.
    {
      const paper = store.viewPaperBg();
      const orbit = orbitPaperActive(paper, paper);
      this.syncOrbitBoard(orbit);
      this.syncOrbitCovered(!orbit);
    }
    this.rafId = requestAnimationFrame(this.loop);
  }

  private onChromeTheme = (): void => {
    this.dirty = true;
  };

  /**
   * Tell OrbitSpace when the board canvas fully covers it (solid paper).
   * Home has no Engine → attribute cleared on destroy so the field keeps drifting.
   * Orbit paper leaves the shader visible — never pause then.
   */
  private syncOrbitCovered(covered: boolean): void {
    if (this.orbitCovered === covered) return;
    this.orbitCovered = covered;
    if (typeof document === 'undefined') return;
    if (covered) document.documentElement.dataset.orbitCovered = '1';
    else delete document.documentElement.dataset.orbitCovered;
    window.dispatchEvent(new CustomEvent('review-orbit-cover', { detail: { covered } }));
  }

  /**
   * Orbit paper is independent of the interface theme: flag it on the root so
   * the space backdrop mounts under the board whatever the chrome is.
   */
  private syncOrbitBoard(on: boolean): void {
    if (this.orbitBoard === on) return;
    this.orbitBoard = on;
    if (typeof document === 'undefined') return;
    if (on) document.documentElement.dataset.orbitBoard = '1';
    else delete document.documentElement.dataset.orbitBoard;
    window.dispatchEvent(new CustomEvent('review-orbit-board', { detail: { on } }));
  }

  /** Watch the live store maps (rebind after initBoard replaces the Y.Doc). */
  bindStore(): void {
    if (this.observedBoard) {
      try {
        this.observedBoard.unobserve(this.onStore);
      } catch {
        /* gone */
      }
    }
    if (this.observedMeta) {
      try {
        this.observedMeta.unobserve(this.onMeta);
      } catch {
        /* gone */
      }
    }
    if (this.observedOrder) {
      try {
        this.observedOrder.unobserve(this.onOrder);
      } catch {
        /* gone */
      }
    }
    this.observedBoard = store.board;
    this.observedMeta = store.meta;
    this.observedOrder = store.order;
    store.board.observe(this.onStore);
    store.meta.observe(this.onMeta);
    store.order.observe(this.onOrder);
    store.ensureOrder();
    this.resetToPage();
  }

  /** No-op if already on the current maps; otherwise rebind (Strict Mode / HMR safety). */
  ensureStoreBound(): void {
    if (
      this.observedBoard === store.board &&
      this.observedMeta === store.meta &&
      this.observedOrder === store.order
    ) {
      return;
    }
    this.bindStore();
  }

  private spatialBox(v: ShapeView): ShapeBox {
    return visualBox(v);
  }

  /**
   * One-time heal for pre-0.16.21 audio (320x96 world rect): the card now
   * fills the shape width, so the legacy wide-flat rect gets the default
   * size, center-preserving. Exact-signature only — runs once per doc, then
   * converges on every client without fighting user resizes.
   */
  private migrateLegacyAudio(key: string, v: ShapeView): ShapeView {
    if (v.type !== 'audio' || v.w !== 320 || v.h !== 96) return v;
    const w = AUDIO_CARD_W;
    const h = AUDIO_CARD_H;
    const n = { ...v, x: v.x + (v.w - w) / 2, y: v.y + (v.h - h) / 2, w, h };
    try {
      store.patchShapesUntracked([[key, { x: n.x, y: n.y, w: n.w, h: n.h }]]);
    } catch {
      /* store not bound yet */
    }
    return n;
  }

  private loadActivePage(): void {
    store.ensureOrder();
    for (const [key, m] of store.board) {
      if (!store.isOnActivePage(key)) continue;
      const v = this.migrateLegacyAudio(key, { ...store.readShape(m), id: key });
      this.views.set(key, v);
      this.grid.upsert(key, this.spatialBox(v));
      this.attachShape(key, m);
    }
  }

  /** Enable/disable document mode (PDF boards). */
  setDocMode(on: boolean): void {
    if (this.docMode === on) return;
    this.docMode = on;
    this.linkHoverUrl = null;
    this.linkHoverRects = null;
    this.downClient = null;
    // Small default strokes feel huge on a 560-unit sheet; the document
    // paper is wider and the zoom ceiling rises with it, while zoom-out
    // stops at the sheet instead of shrinking it to a dot.
    this.camera.maxZoom = on ? 12 : 4;
    this.camera.minZoom = on ? 0.5 : 0.1;
    if (on) this.refreshDocClip();
    else this.docClip = null;
    this.dirty = true;
  }

  /** True while a PDF document is open (tools use it to treat locked paper as background). */
  docModeOn(): boolean {
    return this.docMode;
  }

  /** Paper bounds for clamping (doc mode; null on endless boards). */
  docBounds(): ShapeBox | null {
    return this.docMode ? this.docClip : null;
  }

  /**
   * Shrink a move delta so every moved box stays inside the paper sheet
   * (doc mode). Shapes larger than the sheet keep the requested delta.
   */
  clampDeltaToDoc(
    dx: number,
    dy: number,
    shapes: Iterable<Pick<ShapeView, 'x' | 'y' | 'w' | 'h' | 'points' | 'locked' | 'type' | 'fromId' | 'toId' | 'rotation'>>
  ): [number, number] {
    const c = this.docMode ? this.docClip : null;
    if (!c) return [dx, dy];
    let loX = -Infinity;
    let hiX = Infinity;
    let loY = -Infinity;
    let hiY = Infinity;
    let any = false;
    for (const o of shapes) {
      if (o.locked) continue;
      if (o.type === 'arrow' && o.fromId && o.toId) continue;
      const b = this.spatialBox(o as ShapeView);
      loX = Math.max(loX, c.x - b.x);
      hiX = Math.min(hiX, c.x + c.w - (b.x + b.w));
      loY = Math.max(loY, c.y - b.y);
      hiY = Math.min(hiY, c.y + c.h - (b.y + b.h));
      any = true;
    }
    if (!any) return [dx, dy];
    if (loX <= hiX) dx = Math.min(Math.max(dx, loX), hiX);
    if (loY <= hiY) dy = Math.min(Math.max(dy, loY), hiY);
    return [dx, dy];
  }

  /**
   * Fit a placement box (center + size) inside the paper sheet (doc mode):
   * shrink oversized media, then clamp position with a small margin.
   */
  fitBoxInDoc(cx: number, cy: number, w: number, h: number): { x: number; y: number; w: number; h: number } {
    const c = this.docMode ? this.docClip : null;
    if (!c) return { x: cx - w / 2, y: cy - h / 2, w, h };
    const s = Math.min(1, (c.w - 16) / Math.max(1, w), (c.h - 16) / Math.max(1, h));
    w = Math.max(1, w * s);
    h = Math.max(1, h * s);
    const x = w >= c.w - 16 ? c.x + 8 : Math.min(Math.max(cx - w / 2, c.x + 8), c.x + c.w - 8 - w);
    const y = h >= c.h - 16 ? c.y + 8 : Math.min(Math.max(cy - h / 2, c.y + 8), c.y + c.h - 8 - h);
    return { x, y, w, h };
  }

  /** Largest single-page doc in views is the paper sheet. */
  private refreshDocClip(): void {
    if (!this.docMode) {
      this.docClip = null;
      return;
    }
    let best: ShapeView | null = null;
    let bestArea = 0;
    for (const v of this.views.values()) {
      if (v.type !== 'doc' || docPageCount(v) !== 1) continue;
      const area = Math.max(0, v.w) * Math.max(0, v.h);
      if (!best || area > bestArea) {
        best = v;
        bestArea = area;
      }
    }
    this.docClip = best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
  }

  /** Clamp a world point to the paper sheet (no-op on endless boards). */
  private clipDocPoint(p: { x: number; y: number }): { x: number; y: number } {
    const c = this.docClip;
    if (!c) return p;
    return {
      x: Math.min(Math.max(p.x, c.x), c.x + c.w),
      y: Math.min(Math.max(p.y, c.y), c.y + c.h),
    };
  }

  /** Hyperlink regions of the topmost doc paper under a world point (doc mode). */
  private docLinkRegionsAt(worldX: number, worldY: number, pad = 0): DocLink[] | null {
    if (!this.docMode) return null;
    const hit = this.hitTest(worldX, worldY);
    if (!hit) return null;
    const v = this.views.get(hit);
    if (!v || v.type !== 'doc' || docPageCount(v) !== 1) return null;
    const links = parseDocLinks(v);
    if (!links.length) return null;
    const at = links.filter(
      (l) =>
        worldX >= l.x - pad &&
        worldX <= l.x + l.w + pad &&
        worldY >= l.y - pad &&
        worldY <= l.y + l.h + pad
    );
    if (!at.length) return null;
    const url = at[0]!.url;
    return links.filter((l) => l.url === url);
  }

  /** Hyperlink URL under a world point (doc mode, exact rects for clicks). */
  private docLinkAt(worldX: number, worldY: number): string | null {
    const regions = this.docLinkRegionsAt(worldX, worldY, 0);
    return regions?.[0]?.url ?? null;
  }

  /** Clean click on a paper hyperlink opens it (tools still run normally). */
  private tryOpenDocLink(e: PointerEvent): void {
    try {
      if (!this.docMode || this.editing) return;
      if (this.tool.id !== 'select' && this.tool.id !== 'pan') return;
      if (e.button !== 0) return;
      const down = this.downClient;
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
      const info = this.pointerInfo(e);
      const url = this.docLinkAt(info.world.x, info.world.y);
      if (!url) return;
      window.open(url, '_blank', 'noopener');
    } catch {
      /* links are best-effort */
    }
  }

  /** Pointer cursor while hovering a paper hyperlink (doc mode). */
  private syncDocLinkCursor(e: PointerEvent): void {
    if (!this.docMode || this.pointerDown || this.editing) {
      if (this.linkHoverUrl) {
        this.linkHoverUrl = null;
        this.linkHoverRects = null;
        this.setCursor(this.toolCursor());
      }
      return;
    }
    // Pointer means clickable: only the tools that open links on click.
    if (this.tool.id !== 'select' && this.tool.id !== 'pan') {
      if (this.linkHoverUrl) {
        this.linkHoverUrl = null;
        this.linkHoverRects = null;
        this.setCursor(this.toolCursor());
      }
      return;
    }
    let regions: DocLink[] | null = null;
    try {
      const info = this.pointerInfo(e);
      // Generous hover pad: links are thin, the hotspot should feel magnetic.
      regions = this.docLinkRegionsAt(info.world.x, info.world.y, 10);
    } catch {
      regions = null;
    }
    const url = regions?.[0]?.url ?? null;
    if (!url) {
      // Off the link: touch the cursor only if we overrode it, so resize
      // handles, ports and other hover chrome keep their own cursor.
      if (this.linkHoverUrl) {
        this.linkHoverUrl = null;
        this.linkHoverRects = null;
        this.setCursor(this.toolCursor());
      }
      return;
    }
    // On a link: enforce every event — the select tool repaints its own
    // cursor on each hover, so transition-only updates flicker and die.
    this.linkHoverUrl = url;
    this.linkHoverRects = regions;
    this.setCursor('pointer');
    this.dirty = true;
  }

  resetToPage(): void {
    this.cancelTransientUi();
    if (this.graphEditId) this.cancelGraphEditor();
    if (this.calcEditId) this.closeCalculator();
    else if (this.editing) this.events.onRequestCommitText?.();
    this.editing = false;
    this.editId = null;
    this.editPageId = null;
    this.events.onEditText?.(null);
    this.events.onEditGraph?.(null);
    this.events.onEditCalculator?.(null);
    this.boundPageId = store.currentPageId();
    for (const un of this.shapeObs.values()) un.un();
    this.shapeObs.clear();
    this.arrowsByHost.clear();
    this.arrowHosts.clear();
    this.views.clear();
    this.grid.rebuild([]);
    this.orderIndexDirty = true;
    this.selection.clear();
    this.erasing.clear();
    this.partialErase.clear();
    this.snapGuides = [];
    this.events.onSelection?.([]);
    this.loadActivePage();
    this.refreshDocClip();
    this.rebakeConnectedArrows();
    this.dirty = true;
  }

  /** Upgrade legacy 4-point connected arrows so cubics follow rotated ports. */
  private rebakeConnectedArrows(): void {
    const hosts = new Set<string>();
    for (const v of this.views.values()) {
      if (v.type === 'arrow' && v.fromId && v.toId && (v.points?.length ?? 0) < 8) {
        hosts.add(v.fromId);
        hosts.add(v.toId);
      }
    }
    if (hosts.size) this.updateConnectedArrows(hosts);
  }

  contentBox(): ShapeBox | null {
    return this.boundsOf([...this.views.keys()]);
  }

  selectionBounds(): ShapeBox | null {
    return this.boundsOf([...this.selection]);
  }

  /** Selection plus glued riders — export must not clip notes that sit on a table. */
  selectionExportBounds(): ShapeBox | null {
    return this.boundsOf(this.selectionExportIds());
  }

  /** Selected shapes plus glued riders and joining connectors, in board z-order. */
  selectionExportIds(): string[] {
    return this.idsWithRidersInOrder(this.selection);
  }

  private boundsOf(ids: string[]): ShapeBox | null {
    let box: ShapeBox | null = null;
    for (const id of ids) {
      const v = this.views.get(id);
      if (!v) continue;
      const b = this.spatialBox(v);
      box = box
        ? {
            x: Math.min(box.x, b.x),
            y: Math.min(box.y, b.y),
            w: Math.max(box.x + box.w, b.x + b.w) - Math.min(box.x, b.x),
            h: Math.max(box.y + box.h, b.y + b.h) - Math.min(box.y, b.y),
          }
        : { ...b };
    }
    return box;
  }

  beginExportPick(): void {
    this.exportPick = true;
    this.exportRect = null;
    this.exportAnchor = null;
    this.setCursor('crosshair');
    this.dirty = true;
  }

  cancelExportPick(): void {
    this.exportPick = false;
    this.exportRect = null;
    this.exportAnchor = null;
    this.setCursor(this.toolCursor());
    this.dirty = true;
  }

  exportCanvas(
    box: ShapeBox,
    opts: { scale: number; format: 'png' | 'jpeg'; quality?: number; background?: string | null; ids?: Iterable<string> }
  ): HTMLCanvasElement | null {
    if (box.w <= 0 || box.h <= 0) return null;
    const pad = 4;
    const exportBox = { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
    const width = Math.max(1, Math.round(exportBox.w * opts.scale));
    const height = Math.max(1, Math.round(exportBox.h * opts.scale));
    // Soft-cap huge canvases — browsers throw / OOM past ~16k on a side.
    if (exceedsExportCap(box, opts.scale)) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(opts.scale, 0, 0, opts.scale, -exportBox.x * opts.scale, -exportBox.y * opts.scale);
      const paper = store.viewPaperBg();
      const theme = themeFor(paper);
      // `null` is a real request for alpha (ExportDialog Transparent). `??`
      // would treat that as missing and fill Orbit paper over the PNG.
      const bgFill =
        opts.background !== undefined
          ? opts.background
          : orbitPaperActive(paper, paper)
            ? ORBIT_COLORS.void
            : null;
      if (bgFill) {
        ctx.fillStyle = bgFill;
        ctx.fillRect(exportBox.x, exportBox.y, exportBox.w, exportBox.h);
      }
      for (const v of this.viewsInBox(box, opts.ids)) {
        try {
          // Export is the source of truth: full detail regardless of zoom.
          withPaintZoom(Number.POSITIVE_INFINITY, () => drawShape(ctx, v, theme.text, paper));
        } catch (err) {
          // ponytail: one bad shape must not kill the whole export
          console.warn('[review] export skipped shape', v.id, v.type, err);
        }
      }
      return canvas;
    } catch {
      return null;
    }
  }

  private viewsInBox(box: ShapeBox, ids?: Iterable<string>): ShapeView[] {
    const pad = 4;
    const exportBox = { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
    const allow = ids ? new Set(ids) : null;
    const out: ShapeView[] = [];
    const ord = store.order;
    for (let i = 0; i < ord.length; i++) {
      const id = ord.get(i);
      if (allow && !allow.has(id)) continue;
      if (!store.isOnActivePage(id)) continue;
      const v = this.views.get(id);
      if (!v) continue;
      if (!intersects(this.spatialBox(v), exportBox)) continue;
      out.push(v);
    }
    return out;
  }

  exportSvg(
    box: ShapeBox,
    opts: { background: string | null; ids?: Iterable<string> }
  ): { blob: Blob; width: number; height: number } | null {
    if (box.w <= 0 || box.h <= 0) return null;
    const views = this.viewsInBox(box, opts.ids);
    const { svg, width, height } = shapesToSvg(views, {
      background: opts.background,
      inkPaper: store.viewPaperBg(),
      pad: 4,
      clip: box,
    });
    return {
      blob: new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }),
      width,
      height,
    };
  }

  async exportPdf(
    box: ShapeBox,
    opts: { scale: number; quality?: number; background: string | null; ids?: Iterable<string> }
  ): Promise<{ blob: Blob; width: number; height: number } | null> {
    const raster = await this.exportBlob(box, {
      scale: opts.scale,
      format: 'jpeg',
      quality: opts.quality ?? 0.9,
      background: opts.background ?? '#ffffff',
      ids: opts.ids,
    });
    if (!raster) return null;
    const jpeg = new Uint8Array(await raster.blob.arrayBuffer());
    const pdf = jpegToPdf(jpeg, raster.width, raster.height);
    return {
      blob: new Blob([pdf], { type: 'application/pdf' }),
      width: raster.width,
      height: raster.height,
    };
  }

  exportBlob(
    box: ShapeBox,
    opts: { scale: number; format: 'png' | 'jpeg'; quality?: number; background: string | null; ids?: Iterable<string> }
  ): Promise<{ blob: Blob; width: number; height: number } | null> {
    const canvas = this.exportCanvas(box, opts);
    if (!canvas) return Promise.resolve(null);
    const mime = opts.format === 'jpeg' ? 'image/jpeg' : 'image/png';
    return new Promise((resolve) => {
      try {
        canvas.toBlob(
          (blob) => resolve(blob ? { blob, width: canvas.width, height: canvas.height } : null),
          mime,
          opts.quality
        );
      } catch {
        resolve(null);
      }
    });
  }

  destroy(): void {
    this.alive = false;
    // Leaving the board silences everything (cached elements outlive us).
    try {
      pauseAllMedia();
    } catch {
      /* ignore */
    }
    try {
      if (this.cursorCanvas?.parentElement) {
        this.cursorCanvas.parentElement.removeChild(this.cursorCanvas);
      }
    } catch {
      /* ignore */
    }
    this.cursorCanvas = null;
    this.cursorCtx = null;
    for (const [, pend] of this.pendingMedia) {
      try {
        clearTimeout(pend.timer);
      } catch {
        /* ignore */
      }
    }
    this.pendingMedia.clear();
    this.cancelTransientUi();
    this.syncOrbitCovered(false);
    this.syncOrbitBoard(false);
    clearOrbitView();
    cancelAnimationFrame(this.rafId);
    this.resizer.disconnect();
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('dblclick', this.onDblClick);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.canvas.removeEventListener('auxclick', this.onAuxClick);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('paste', this.onPaste);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (this.observedBoard) {
      try {
        this.observedBoard.unobserve(this.onStore);
      } catch {
        /* gone */
      }
    }
    if (this.observedMeta) {
      try {
        this.observedMeta.unobserve(this.onMeta);
      } catch {
        /* gone */
      }
    }
    if (this.observedOrder) {
      try {
        this.observedOrder.unobserve(this.onOrder);
      } catch {
        /* gone */
      }
    }
    this.observedBoard = null;
    this.observedMeta = null;
    this.observedOrder = null;
    store.setLiveViewApplier(null);
    this.offPageChange();
    this.offImageLoad();
    this.offBlobResolved();
    this.offVideoLoad();
    this.offAudioLoad();
    this.offFormulaLoad();
    this.offPrefs();
    window.removeEventListener('review-chrome-theme', this.onChromeTheme);
    this.reduceMotionMq?.removeEventListener('change', this.onReduceMotionChange);
    this.reduceMotionMq = null;
    for (const un of this.shapeObs.values()) un.un();
    this.shapeObs.clear();
  }

  get tool() {
    return this.tools.get(this.override ?? this.active);
  }

  /** Resolved CSS cursor for the active tool (icon cursors respect Advanced scale). */
  toolCursor(): string {
    return cursorCssForTool(this.tool.id) ?? this.tool.cursor;
  }

  setTool(id: ToolId): void {
    // Keyboard / toolbar switches must abort an in-flight pointer gesture the
    // same way Escape does. Otherwise select-drag leaves an elevated
    // write-gate, and a half-drawn connector stays armed.
    // Crop and export-region pick are modal layers; leave those alone.
    if (this.pointerDown || this.connecting) this.abortPointerGesture();
    const prev = this.active;
    this.active = id;
    // Keep Space temp-pan armed across toolbar/keyboard tool swaps while Space
    // is still held; only clear the override when Space is up.
    this.override = this.spaceHeld ? 'pan' : null;
    // ponytail: drawing tools drop the selection — the frame hides off-select
    // anyway, and a stale selection would keep showing its style island with
    // no frame while the new tool's own panel stays hidden
    if (id !== 'select' && id !== 'pan' && id !== 'lasso' && this.selection.size) {
      this.setSelection([]);
    }
    // Lasso (OSO) auto-swaps back to select — drop preview/hover/focus chrome so
    // the pointer tool does not keep a leftover "selecting" ring.
    if (prev === 'lasso' || id === 'lasso') {
      this.clearToolTransientChrome();
    }
    this.setCursor(this.toolCursor());
    publishTool(id);
    this.events.onTool?.(id);
    this.dirty = true;
  }

  /**
   * Clear transient select/lasso/hover/toolbar chrome without changing selection.
   * Used when lasso finishes (and on lasso enter/leave) so auto-reactivated
   * select does not inherit a sticky marquee, port hover, or focus ring.
   */
  clearToolTransientChrome(): void {
    this.hoverPort = null;
    this.clearSnapGuides();
    this.tools.select.clearTransient();
    this.tools.lasso.cancel(this);
    try {
      const ae = document.activeElement;
      if (ae instanceof HTMLElement && ae.closest('.toolbelt, .tool-btn, .style-island')) {
        ae.blur();
      }
    } catch {
      /* ignore */
    }
  }

  setCursor(cursor: string): void {
    this.canvas.style.cursor = cursor;
  }

  setDirty(): void {
    this.dirty = true;
  }

  /**
   * Instant local paint while writeGate coalesces Yjs commits.
   * When only x/y move, shift world-space points so pens stay under the cursor.
   */
  private applyLivePatches(batch: PatchBatch): void {
    if (!batch.length) return;
    for (const [id, patch] of batch) {
      const v = this.views.get(id);
      if (!v) continue;
      const nx = patch.x ?? v.x;
      const ny = patch.y ?? v.y;
      const next: ShapeView = { ...v, ...patch, x: nx, y: ny };
      if (v.points && patch.points === undefined && (nx !== v.x || ny !== v.y)) {
        const dx = nx - v.x;
        const dy = ny - v.y;
        next.points = v.points.map((p, i) => p + (i % 2 === 0 ? dx : dy));
      }
      this.views.set(id, next);
      this.grid.upsert(id, this.spatialBox(next));
    }
    this.dirty = true;
  }

  setSelection(ids: string[]): void {
    this.selection.clear();
    // Rigid groups: any touched member pulls in its whole group, so a
    // partial-group selection can never exist and members cannot drift
    // apart — only whole-group ops until ungroup. setSelection is the single
    // choke point (click, marquee, shortcuts), so every path complies.
    const expanded = new Set<string>();
    for (const id of ids) {
      if (!this.views.has(id)) continue;
      for (const mid of this.groupMembers(id)) {
        if (this.views.has(mid)) expanded.add(mid);
      }
    }
    for (const id of expanded) this.selection.add(id);
    this.dirty = true;
    this.events.onSelection?.([...this.selection]);
    // Awareness only — peers see soft selection chrome; empty clears.
    publishSelection(this.selection.size ? [...this.selection] : null);
  }

  selectedViews(): ShapeView[] {
    const out: ShapeView[] = [];
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (v) out.push(v);
    }
    return out;
  }

  hitTest(x: number, y: number): string | null {
    const box = { x: x - 1, y: y - 1, w: 2, h: 2 };
    const candidates = this.grid.query(box);
    this.ensureOrderIndex();
    let best: string | null = null;
    if (candidates.size) {
      // Top-most first. Sort only the spatial candidates — not the full board order.
      const ranked = [...candidates].sort(
        (a, b) => (this.orderIndex.get(b) ?? -1) - (this.orderIndex.get(a) ?? -1)
      );
      for (const id of ranked) {
        if (!store.isOnActivePage(id)) continue;
        const v = this.views.get(id);
        // Audio hit-tests by its world rect like photos/video — the player
        // zooms with the board and keeps its board size.
        if (!v) continue;
        if (v && pointInShape(v, x, y)) {
          best = id;
          break;
        }
      }
    }
    return best;
  }

  /** Selected shape under a point — uses bounds, not stroke geometry (for context menu). */
  private hitSelectedBounds(x: number, y: number): string | null {
    if (!this.selection.size) return null;
    const pad = 4 / this.camera.zoom;
    const ord = store.order;
    for (let i = ord.length - 1; i >= 0; i--) {
      const id = ord.get(i);
      if (!this.selection.has(id)) continue;
      const v = this.views.get(id);
      if (!v) continue;
      const b = this.spatialBox(v);
      if (x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad) return id;
    }
    const box = this.selectionBounds();
    if (
      box &&
      x >= box.x - pad &&
      x <= box.x + box.w + pad &&
      y >= box.y - pad &&
      y <= box.y + box.h + pad
    ) {
      return [...this.selection][0] ?? null;
    }
    return null;
  }

  private clampCameraToContent(): void {
    this.camera.clampCenter(this.contentBox(), this.w, this.h);
  }

  hitHandle(sx: number, sy: number): { shapeId: string; handle: HandleId } | null {
    const z = this.camera.zoom;
    const ox = this.w / 2 - this.camera.x * z;
    const oy = this.h / 2 - this.camera.y * z;
    // ponytail: multi-select → one group bbox with 8 handles
    if (this.selection.size > 1) {
      const box = this.selectionBounds();
      if (box) {
        for (const handle of HANDLES) {
          const [fx, fy] = HANDLE_POS[handle];
          const hx = (box.x + fx * box.w) * z + ox;
          const hy = (box.y + fy * box.h) * z + oy;
          if (Math.hypot(hx - sx, hy - sy) <= handleHitRadius()) {
            return { shapeId: '__group__', handle };
          }
        }
      }
      // ponytail: per-member handles are not drawn for multi-select — letting
      // them hijack drags single-resizes one member (e.g. a frame inside the
      // group) while the user is moving the group.
      return null;
    }
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (!v || v.locked) continue;
      for (const handle of HANDLES) {
        const [fx, fy] = HANDLE_POS[handle];
        const world = localToWorld(v, fx * v.w, fy * v.h);
        const hx = world.x * z + ox;
        const hy = world.y * z + oy;
        if (Math.hypot(hx - sx, hy - sy) <= handleHitRadius()) {
          return { shapeId: id, handle };
        }
      }
    }
    return null;
  }

  /**
   * Waypoint dot of a single-selected free arrow under a screen point
   * (or null). Glued arrows keep their auto curve; grouped arrows are rigid
   * (whole-group ops only) — no dots, no hit.
   */
  hitArrowVertex(sx: number, sy: number): { shapeId: string; index: number } | null {
    if (this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    const v = this.views.get(id);
    if (!v || v.type !== 'arrow' || v.locked || v.fromId || v.toId || v.groupId) return null;
    const wps = arrowWaypoints(v);
    if (!wps) return null;
    const z = this.camera.zoom;
    const ox = this.w / 2 - this.camera.x * z;
    const oy = this.h / 2 - this.camera.y * z;
    const rad = handleHitRadius();
    for (let i = 0; i < wps.length; i++) {
      const hx = wps[i].x * z + ox;
      const hy = wps[i].y * z + oy;
      if (Math.hypot(hx - sx, hy - sy) <= rad) return { shapeId: id, index: i };
    }
    return null;
  }

  /**
   * World-space center of the rotate knob for a hit id (`__group__` or shape id).
   * Same geometry as hit-test / paint — respect `rotateHandleTop` and shape rotation.
   * Confetti / celebrate effects should spawn from this point (or a pointer world fallback).
   */
  rotateHandleWorldPos(hitId: string): { x: number; y: number } | null {
    const s = ROTATE_HANDLE_OFFSET_PX / this.camera.zoom;
    const top = readPrefs().rotateHandleTop;
    if (hitId === '__group__') {
      const box = this.selectionBounds();
      if (!box) return null;
      return rotateHandleOnBox(box, s, top);
    }
    const v = this.views.get(hitId);
    if (!v) return null;
    const local = rotateHandleLocal(v.w, v.h, s, top);
    return localToWorld(v, local.x, local.y);
  }

  /** Screen hit-test for the rotation knob (single or group). */
  hitRotateHandle(sx: number, sy: number): string | null {
    const z = this.camera.zoom;
    const ox = this.w / 2 - this.camera.x * z;
    const oy = this.h / 2 - this.camera.y * z;
    if (this.selection.size > 1) {
      const box = this.selectionBounds();
      if (!box) return null;
      const hasUnlocked = [...this.selection].some((id) => !this.views.get(id)?.locked);
      if (!hasUnlocked) return null;
      const rp = this.rotateHandleWorldPos('__group__');
      if (!rp) return null;
      const hx = rp.x * z + ox;
      const hy = rp.y * z + oy;
      if (Math.hypot(hx - sx, hy - sy) <= rotateHitRadius()) return '__group__';
      return null;
    }
    if (this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    const v = this.views.get(id);
    // Audio has no rotate knob either — the DOM card stays axis-aligned.
    if (!v || v.locked || v.type === 'audio') return null;
    const w = this.rotateHandleWorldPos(id);
    if (!w) return null;
    const hx = w.x * z + ox;
    const hy = w.y * z + oy;
    if (Math.hypot(hx - sx, hy - sy) <= rotateHitRadius()) return id;
    return null;
  }

  hitPort(sx: number, sy: number): { shapeId: string; port: PortId } | null {
    const z = this.camera.zoom;
    const ox = this.w / 2 - this.camera.x * z;
    const oy = this.h / 2 - this.camera.y * z;
    /** Sit outside resize handles so connect ≠ resize. */
    const off = 18 / z;
    const candidates: string[] = [...this.selection, ...[...this.views.keys()].filter((k) => !this.selection.has(k))];
    let best: { shapeId: string; port: PortId; dist: number } | null = null;
    for (const id of candidates) {
      const v = this.views.get(id);
      if (!v || v.locked) continue;
      if (v.type === 'pen' || v.type === 'arrow') continue;
      for (const port of EDGE_PORTS) {
        const p = portPos(v, port as PortId, off);
        const hx = p.x * z + ox;
        const hy = p.y * z + oy;
        const d = Math.hypot(hx - sx, hy - sy);
        if (d <= portHitRadius() && (!best || d < best.dist)) best = { shapeId: id, port: port as PortId, dist: d };
      }
    }
    return best ? { shapeId: best.shapeId, port: best.port } : null;
  }

  /**
   * Triple-press easter egg on the rotate knob.
   * `worldX`/`worldY` are board-space spawn origin (not screen). Callers should pass
   * `rotateHandleWorldPos(hitId)` so the burst tracks the control; pointer world is fine too.
   */
  handleRotateClick(worldX: number, worldY: number): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastEasterTime > 700) this.easterRotateClicks = 0;
    this.lastEasterTime = now;
    this.easterRotateClicks++;
    if (this.easterRotateClicks < 3) return;
    this.easterRotateClicks = 0;
    this.triggerConfetti(worldX, worldY);
  }

  /**
   * Board-space paper confetti cannon at the rotate knob (replaces glow-orb fireworks).
   * Repeated invokes within the streak window accumulate particles and escalate intensity
   * (more bits, wider cone, overlapping cannons) instead of resetting the prior burst.
   * @param seed optional PRNG seed for peer-identical layout
   * @param broadcast when true (default), publish awareness so remotes replay
   * @param remotePower when set (peer replay), use that intensity instead of local streak
   */
  private triggerConfetti(
    wx: number,
    wy: number,
    seed?: number,
    broadcast = true,
    remotePower?: number
  ): void {
    const colors = CONFETTI_COLORS;
    const invZ = 1 / Math.max(this.camera.zoom, 0.05);
    const reduce = this.reduceMotion;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let power: number;
    if (typeof remotePower === 'number') {
      power = remotePower;
    } else {
      const gap = this.lastConfettiBurstAt > 0 ? now - this.lastConfettiBurstAt : Number.POSITIVE_INFINITY;
      power = nextConfettiPower(this.confettiPower, gap);
      this.confettiPower = power;
      this.lastConfettiBurstAt = now;
    }
    const { count, cone, cannons, scatter } = confettiBurstParams(power, reduce);
    // Cannon always points world −y (screen up), not away-from-selection-center.
    const aim = -Math.PI / 2;
    const useSeed = seed ?? ((Math.random() * 0xffffffff) >>> 0);
    // Orbit: a launch instead of paper confetti (same streak power and seed).
    // A frenzy streak also launches the Starship from a pad at the bottom of the view.
    if (this.orbitFxOn()) {
      this.orbitFx.launch(wx, wy, this.camera.zoom, power, useSeed);
      if (power >= CONFETTI_FRENZY_POWER && !this.orbitFx.starshipLive) {
        const z = this.camera.zoom;
        this.orbitFx.starship(this.camera.x, this.camera.y + this.h / 2 / z, this.w, this.h, z, useSeed);
      }
      this.dirty = true;
      if (broadcast) publishConfetti({ x: wx, y: wy, seed: useSeed, power });
      return;
    }
    const rand = mulberry32(useSeed);
    const perCannon = Math.max(1, Math.ceil(count / cannons));
    for (let c = 0; c < cannons; c++) {
      const cannonT = cannons === 1 ? 0 : c / (cannons - 1) - 0.5; // -0.5..0.5
      const aimOff = cannons === 1 ? 0 : cannonT * 0.55;
      const xOff = cannons === 1 ? 0 : cannonT * 36 * invZ;
      const cannonAim = aim + aimOff;
      for (let i = 0; i < perCannon; i++) {
        const t = i / Math.max(perCannon - 1, 1);
        const ang = cannonAim + (t - 0.5) * 2 * cone + (rand() - 0.5) * scatter;
        // Velocities in world units/sec; *invZ keeps on-screen kick zoom-stable (~800–1300 px/s snappy).
        // High power nudges the upper end a bit for overlapping secondary pop feel.
        const speedBoost = power >= 5 ? 1 + (power - 4) * 0.06 : 1;
        const speed = (800 + rand() * 500) * invZ * speedBoost;
        const w = (6 + rand() * 10) * invZ;
        const h = (3 + rand() * 4.5) * invZ;
        this.confetti.push({
          x: wx + xOff + (rand() - 0.5) * 6 * invZ,
          y: wy + (rand() - 0.5) * 6 * invZ,
          vx: Math.cos(ang) * speed,
          vy: Math.sin(ang) * speed,
          life: 1,
          color: colors[(i + c * 3) % colors.length],
          w,
          h,
          rot: rand() * Math.PI * 2,
          spin: (rand() - 0.5) * (18 + power * 1.5),
        });
      }
    }
    // Recycle oldest bits so a spam frenzy stays huge without bricking the board.
    if (this.confetti.length > CONFETTI_MAX_LIVE) {
      this.confetti.splice(0, this.confetti.length - CONFETTI_MAX_LIVE);
    }
    // Frenzy: the cannon keeps erupting; every further spam extends it.
    if (power >= CONFETTI_FRENZY_POWER && !reduce) {
      this.eruptUntil = Math.max(this.eruptUntil, now) + CONFETTI_ERUPT_MS;
      this.eruptUntil = Math.min(this.eruptUntil, now + CONFETTI_ERUPT_MS * 3);
      this.eruptX = wx;
      this.eruptY = wy;
    }
    this.dirty = true;
    // Awareness-only FX — remotes replay the same origin/seed/power; never write particles to the doc.
    if (broadcast) publishConfetti({ x: wx, y: wy, seed: useSeed, power });
  }

  /** Continuous eruption while a confetti frenzy is on: a geyser of paper from the knob. */
  private eruptConfetti(dt: number): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now >= this.eruptUntil) return;
    const invZ = 1 / Math.max(this.camera.zoom, 0.05);
    // Ramp down over the last second so it sputters out instead of cutting off.
    const tail = Math.min(1, (this.eruptUntil - now) / 1000);
    this.eruptCarry += dt * ERUPT_RATE * tail;
    let n = Math.floor(this.eruptCarry);
    this.eruptCarry -= n;
    const pulse = 0.5 + 0.5 * Math.sin(now / 90);
    while (n-- > 0) {
      // Wobbling nozzle + wide, pulsing fan straight up.
      const ang = -Math.PI / 2 + Math.sin(now / 240) * 0.25 + (Math.random() - 0.5) * (1.4 + 0.8 * pulse);
      const speed = (900 + Math.random() * 900) * invZ;
      this.confetti.push({
        x: this.eruptX + (Math.random() - 0.5) * 14 * invZ,
        y: this.eruptY + (Math.random() - 0.5) * 6 * invZ,
        vx: Math.cos(ang) * speed,
        vy: Math.sin(ang) * speed,
        life: 1,
        color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
        w: (6 + Math.random() * 10) * invZ,
        h: (3 + Math.random() * 4.5) * invZ,
        rot: Math.random() * Math.PI * 2,
        spin: (Math.random() - 0.5) * 30,
      });
    }
    if (this.confetti.length > CONFETTI_MAX_LIVE) {
      this.confetti.splice(0, this.confetti.length - CONFETTI_MAX_LIVE);
    }
    this.dirty = true;
  }

  private updateConfetti(dt: number): void {
    this.eruptConfetti(dt);
    if (!this.confetti.length) return;
    const invZ = 1 / Math.max(this.camera.zoom, 0.05);
    // Low-ish g + strong vertical drag → snappy pop, then terminal float (not a slam).
    const g = 240 * invZ; // world units/s² ≈ 240 screen px/s²
    for (const p of this.confetti) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += g * dt;
      p.vx *= Math.pow(0.4, dt); // horizontal air drag
      p.vy *= Math.pow(0.28, dt); // kills ascent fast; ~110 px/s terminal fall
      p.rot += p.spin * dt;
      // ~10s from life=1 — long enough to fall through the viewport floor.
      p.life -= dt * 0.1;
    }
    this.confetti = this.confetti.filter((p) => p.life > 0);
    if (this.confetti.length) this.dirty = true;
  }

  private drawConfetti(ctx: CanvasRenderingContext2D): void {
    if (!this.confetti.length) return;
    ctx.save();
    ctx.shadowBlur = 0;
    for (const p of this.confetti) {
      const alpha = Math.max(0, Math.min(1, p.life));
      // Stay opaque through most of the fall; soft fade only near the end so
      // pieces remain readable while exiting past the bottom of the view.
      ctx.save();
      ctx.globalAlpha = alpha > 0.12 ? 1 : alpha / 0.12;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    ctx.restore();
  }

  getPortWorldPos(shapeId: string, port: PortId): { x: number; y: number } | null {
    const v = this.views.get(shapeId);
    if (!v) return null;
    return portPos(v, port, 18 / this.camera.zoom);
  }

  updateConnectedArrows(movedIds: Set<string>): void {
    const patches: Array<[string, Partial<ShapeView>]> = [];
    for (const v of this.connectedArrowsOf(movedIds)) {
      const fromId = v.fromId;
      const toId = v.toId;
      if (!fromId || !toId) continue;
      const from = this.views.get(fromId);
      const to = this.views.get(toId);
      if (!from || !to) continue;
      const fromPort = (v.fromPort as PortId) || 'e';
      const toPort = (v.toPort as PortId) || 'w';
      patches.push([v.id, connectedArrowGeometry(from, to, fromPort, toPort, v)]);
    }
    if (patches.length) store.patchShapes(patches);
  }

  worldToScreen(x: number, y: number): { x: number; y: number } {
    const z = this.camera.zoom;
    return {
      x: (x - this.camera.x) * z + this.w / 2,
      y: (y - this.camera.y) * z + this.h / 2,
    };
  }

  translateSelection(dx: number, dy: number): void {
    if (!this.selection.size) return;
    const patches: Array<[string, Partial<ShapeView>]> = [];
    const moved = new Set<string>();
    const unglue: string[] = [];
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (!v || v.locked) continue;
      if (v.type === 'arrow' && v.fromId && v.toId) continue;
      moved.add(id);
      patches.push([id, { x: v.x + dx, y: v.y + dy }]);
    }
    const riderIds = this.ridersOfHosts(moved);
    for (const rid of riderIds) {
      const rv = this.views.get(rid);
      if (!rv || rv.locked || moved.has(rid)) continue;
      moved.add(rid);
      patches.push([rid, { x: rv.x + dx, y: rv.y + dy }]);
    }
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (!v || v.locked || v.type !== 'arrow' || !v.fromId || !v.toId) continue;
      if (moved.has(v.fromId) || moved.has(v.toId)) continue;
      unglue.push(id);
      moved.add(id);
      patches.push([id, { x: v.x + dx, y: v.y + dy }]);
    }
    for (const av of this.connectedArrowsOf(moved)) {
      const aid = av.id;
      const fromId = av.fromId;
      const toId = av.toId;
      if (!fromId || !toId) continue;
      if (!moved.has(fromId) && !moved.has(toId)) continue;
      if (moved.has(aid)) continue;
      const from = this.views.get(fromId);
      const to = this.views.get(toId);
      if (!from || !to) continue;
      const fx = moved.has(fromId) ? from.x + dx : from.x;
      const fy = moved.has(fromId) ? from.y + dy : from.y;
      const tx = moved.has(toId) ? to.x + dx : to.x;
      const ty = moved.has(toId) ? to.y + dy : to.y;
      const fromBox = { ...from, x: fx, y: fy } as ShapeView;
      const toBox = { ...to, x: tx, y: ty } as ShapeView;
      patches.push([aid, connectedArrowGeometry(fromBox, toBox, (av.fromPort as PortId) || 'e', (av.toPort as PortId) || 'w', av)]);
    }
    if (patches.length) store.patchShapes(patches);
    for (const id of unglue) store.clearShapeKeys(id, ['fromId', 'fromPort', 'toId', 'toPort']);
  }

  clearSnapGuides(): void {
    if (this.snapGuides.length) {
      this.snapGuides = [];
      this.dirty = true;
    }
  }

  computeSnapForMove(
    originals: Map<string, ShapeView>,
    dx: number,
    dy: number,
    others?: ShapeBox[] | EdgeIndex
  ): { dx: number; dy: number; guides: AlignGuide[] } {
    const movingViews: ShapeView[] = [];
    for (const v of originals.values()) {
      if (v.locked) continue;
      movingViews.push(v);
    }
    const box = groupBox(movingViews);
    if (!box) return { dx, dy, guides: [] };
    const movedBox: ShapeBox = { x: box.x + dx, y: box.y + dy, w: box.w, h: box.h };
    const threshold = 8 / this.camera.zoom;
    // Guides span the whole board (a photo aligns to another far away in
    // the same row), so per-move spatial filtering is wrong. The candidate
    // set is collected once per gesture (collectSnapBoxes) and reused here;
    // the spatial probe below is only a fallback for direct callers.
    const otherBoxes = others ?? (() => {
      const probe: ShapeBox = {
        x: movedBox.x - threshold,
        y: movedBox.y - threshold,
        w: movedBox.w + threshold * 2,
        h: movedBox.h + threshold * 2,
      };
      const out: ShapeBox[] = [];
      for (const id of this.grid.query(probe)) {
        if (originals.has(id)) continue;
        const v = this.views.get(id);
        if (!v) continue;
        out.push(visualBox(v));
      }
      return out;
    })();
    // Indexed path: one binary search per moving edge, no scan over targets.
    if (!Array.isArray(otherBoxes)) {
      const res = snapAgainstIndex(movedBox, otherBoxes, threshold);
      return { dx: dx + res.dx, dy: dy + res.dy, guides: res.guides };
    }
    const res = computeSnap(movedBox, otherBoxes, threshold);
    // res.dx is delta to add to movedBox to snap, so final dx = dx + res.dx
    return { dx: dx + res.dx, dy: dy + res.dy, guides: res.guides };
  }

  /**
   * Snap a single-shape resize: the free edges (the ones `handle` drags)
   * magnetize to neighbours while the anchored edges stay put. Shift or Alt
   * bypasses, like the move path. Returns the snapped box (or null to keep
   * the caller's box) plus guides.
   */
  computeSnapForResize(
    resized: ShapeBox,
    handle: string,
    movingIds: Set<string>,
    others?: ShapeBox[] | EdgeIndex
  ): { box: ShapeBox; guides: AlignGuide[] } {
    const threshold = 8 / this.camera.zoom;
    // Indexed path (gesture cache from collectSnapEdges): O(log N) per move.
    // Array path (direct callers / tests): index it once here.
    const index: EdgeIndex | null = others && !Array.isArray(others) ? others : null;
    const boxes: ShapeBox[] | null = Array.isArray(others) ? others : null;
    const otherBoxes: ShapeBox[] = boxes ?? (() => {
      const out: ShapeBox[] = [];
      for (const [id, v] of this.views) {
        if (movingIds.has(id)) continue;
        out.push(visualBox(v));
      }
      return out;
    })();
    const edgeIndex: EdgeIndex = index ?? buildEdgeIndex(otherBoxes);
    void index;
    // Only the dragged edges may move: snap each free edge to the snapped
    // position the move solver found, keep anchored edges exactly.
    const movesE = handle.includes('e');
    const movesW = handle.includes('w');
    const movesS = handle.includes('s');
    const movesN = handle.includes('n');
    // A snapped guide means the solver aligned *some* x/y edge; apply it
    // only if it moves a dragged edge (anchored edges never shift).
    // Edge indices: 0 = min, 1 = center, 2 = max. West/east drags never
    // align the anchored opposite edge: the candidate set is restricted to
    // the dragged edge plus the center (which slides the whole side).
    const wantX: number[] = [
      ...(movesW ? [0] : []),
      ...(movesE ? [2] : []),
      ...((movesW || movesE) && !(movesW && movesE) ? [1] : []),
    ];
    const wantY: number[] = [
      ...(movesN ? [0] : []),
      ...(movesS ? [2] : []),
      ...((movesN || movesS) && !(movesN && movesS) ? [1] : []),
    ];
    const mx: [number, number, number] = [resized.x, resized.x + resized.w / 2, resized.x + resized.w];
    const my: [number, number, number] = [resized.y, resized.y + resized.h / 2, resized.y + resized.h];
    const snapX = wantX.length ? snapEdges(mx, edgeIndex, threshold, wantX) : null;
    const snapY = wantY.length ? snapEdges(my, edgeIndex, threshold, wantY) : null;
    if (!snapX && !snapY) return { box: resized, guides: [] };
    let nx = resized.x, ny = resized.y, nw = resized.w, nh = resized.h;
    let vGuide: AlignGuide | null = null;
    let hGuide: AlignGuide | null = null;
    if (snapX) {
      // Span: the resized box + the donor target (the old long guides).
      const span = edgeIndex.xSpan.get(snapX.pos);
      const g: AlignGuide = {
        orientation: 'v',
        pos: snapX.pos,
        a0: Math.min(resized.y, span?.[0] ?? resized.y),
        a1: Math.max(resized.y + resized.h, span?.[1] ?? resized.y + resized.h),
        b0: span?.[0] ?? resized.y,
        b1: span?.[1] ?? resized.y + resized.h,
      };
      // Apply to the dragged edge; center snaps slide the whole side.
      const i = mx[0]! + snapX.delta === snapX.pos ? 0 : mx[2]! + snapX.delta === snapX.pos ? 2 : 1;
      if (i === 2 && movesE) { nw = snapX.pos - nx; vGuide = g; }
      else if (i === 0 && movesW) { nw = nx + nw - snapX.pos; nx = snapX.pos; vGuide = g; }
      else if (i === 1 && (movesE || movesW) && !(movesE && movesW)) {
        // Center: shift the free side by the delta (whole side slides).
        if (movesE && !movesW) { nw = nw + snapX.delta; vGuide = g; }
        else if (movesW && !movesE) { nw = nw - snapX.delta; nx = nx + snapX.delta; vGuide = g; }
      }
    }
    if (snapY) {
      const span = edgeIndex.ySpan.get(snapY.pos);
      const g: AlignGuide = {
        orientation: 'h',
        pos: snapY.pos,
        a0: Math.min(resized.x, span?.[0] ?? resized.x),
        a1: Math.max(resized.x + resized.w, span?.[1] ?? resized.x + resized.w),
        b0: span?.[0] ?? resized.x,
        b1: span?.[1] ?? resized.x + resized.w,
      };
      const j = my[0]! + snapY.delta === snapY.pos ? 0 : my[2]! + snapY.delta === snapY.pos ? 2 : 1;
      if (j === 2 && movesS) { nh = snapY.pos - ny; hGuide = g; }
      else if (j === 0 && movesN) { nh = ny + nh - snapY.pos; ny = snapY.pos; hGuide = g; }
      else if (j === 1 && (movesS || movesN) && !(movesS && movesN)) {
        if (movesS && !movesN) { nh = nh + snapY.delta; hGuide = g; }
        else if (movesN && !movesS) { nh = nh - snapY.delta; ny = ny + snapY.delta; hGuide = g; }
      }
    }
    if (!vGuide && !hGuide) return { box: resized, guides: [] };
    const guides: AlignGuide[] = [];
    if (vGuide && nw > 0) guides.push(vGuide);
    if (hGuide && nh > 0) guides.push(hGuide);
    if (!guides.length) return { box: resized, guides: [] };
    return { box: { x: nx, y: ny, w: nw, h: nh }, guides };
  }

  /**
   * Snap candidates for one drag gesture: every view except the moving
   * shapes and their riders, as a sorted edge index. Guides span the whole
   * board (a photo aligns to another far away in the same row), so the
   * candidate set is the whole board — collected once per gesture and
   * reused every move. Per-move work is O(log N) binary searches, not a
   * scan over every box on every pointermove. A shape added by a peer
   * mid-drag becomes a target on the next gesture.
   */
  collectSnapBoxes(originals: Map<string, ShapeView>): ShapeBox[] {
    // Riders move with their hosts, so they can never be snap targets — but
    // resolving them scans every view. Only shapes that can host riders
    // (media/frames/tables) pay that scan, once per gesture.
    const riderSkip = [...originals.values()].some((v) => canHostRiders(v.type))
      ? new Set(this.ridersOfHosts([...originals.keys()]))
      : new Set<string>();
    const out: ShapeBox[] = [];
    for (const [id, v] of this.views) {
      if (originals.has(id) || riderSkip.has(id)) continue;
      // Document mode: dense homework text makes every drag magnetic.
      // Text-like shapes stop being anchors (photos still snap to photos),
      // while everything still moves and snaps as before.
      if (this.docMode && DOC_SNAP_SKIP.has(v.type)) continue;
      out.push(visualBox(v));
    }
    return out;
  }

  /**
   * Gesture-cached edge index over the whole board: boxing N targets costs
   * one pass at drag start; per-move snapping is then pure O(log N) edge
   * lookups. Same guides as the old per-move scan, a fraction of the cost.
   */
  collectSnapEdges(originals: Map<string, ShapeView>): EdgeIndex {
    return buildEdgeIndex(this.collectSnapBoxes(originals));
  }

  setSnapGuides(guides: AlignGuide[]): void {
    this.snapGuides = guides;
    this.dirty = true;
  }

  alignSelection(kind: AlignKind): void {
    if (!this.selection.size) return;
    const selected = [...this.selection].map((id) => this.views.get(id)).filter(Boolean) as ShapeView[];
    const unlocked = selected.filter((v) => !v.locked);
    if (!unlocked.length) return;
    const lockedIds = new Set(selected.filter((v) => v.locked).map((v) => v.id));
    // Multi-select aligns within the selection (locked members stay put as anchors).
    // Single unlocked shape aligns to any other shape (photo, drawing, text...).
    const others =
      selected.length >= 2
        ? []
        : [...this.views.values()].filter(
            (v) =>
              !this.selection.has(v.id) &&
              store.isOnActivePage(v.id) &&
              !(this.docMode && DOC_SNAP_SKIP.has(v.type))
          );
    let patches: Array<[string, Partial<ShapeView>]> = [];
    if (kind === 'centerH' || kind === 'centerV' || kind === 'left' || kind === 'right' || kind === 'top' || kind === 'bottom') {
      if (selected.length >= 2) {
        patches = alignViews(selected, [], kind).filter(([id]) => !lockedIds.has(id));
      } else if (others.length) {
        patches = alignViews(unlocked, others, kind);
      } else {
        return;
      }
    } else if (kind === 'distributeH' || kind === 'distributeV') {
      patches = alignViews(unlocked, [], kind);
    }
    if (patches.length) {
      const claimed = new Set(patches.map(([id]) => id));
      const extra: Array<[string, Partial<ShapeView>]> = [];
      for (const [id, patch] of patches) {
        const host = this.views.get(id);
        if (!host) continue;
        const ddx = (patch.x ?? host.x) - host.x;
        const ddy = (patch.y ?? host.y) - host.y;
        if (!ddx && !ddy) continue;
        for (const rid of this.ridersOfHosts([id])) {
          if (claimed.has(rid)) continue;
          const rv = this.views.get(rid);
          if (!rv || rv.locked) continue;
          claimed.add(rid);
          extra.push([rid, { x: rv.x + ddx, y: rv.y + ddy }]);
        }
      }
      const batch = [...patches, ...extra];
      const moved = new Set<string>();
      const applied: Array<[string, Partial<ShapeView>]> = [];
      const unglue: string[] = [];
      for (const [id, patch] of batch) {
        const v = this.views.get(id);
        if (!v || v.locked) continue;
        if (v.type === 'arrow' && v.fromId && v.toId) continue;
        moved.add(id);
        applied.push([id, patch]);
      }
      for (const [id, patch] of batch) {
        const v = this.views.get(id);
        if (!v || v.locked || v.type !== 'arrow' || !v.fromId || !v.toId) continue;
        if (moved.has(v.fromId) || moved.has(v.toId)) continue;
        unglue.push(id);
        moved.add(id);
        applied.push([id, patch]);
      }
      if (applied.length) store.patchShapes(applied);
      for (const id of unglue) store.clearShapeKeys(id, ['fromId', 'fromPort', 'toId', 'toPort']);
      this.updateConnectedArrows(moved);
    }
  }

  private unlockedIds(): string[] {
    return [...this.selection].filter((id) => !this.views.get(id)?.locked);
  }

  deleteSelection(): void {
    const ids = this.unlockedIds();
    if (!ids.length) return;
    store.removeShapes(this.idsWithRidersInOrder(ids));
  }

  /**
   * All shape ids sharing the group of `id` (the id itself when ungrouped).
   * Clicking a member selects this set; drill-in selects the member.
   */
  groupMembers(id: string): string[] {
    const v = this.views.get(id);
    const g = v?.groupId;
    if (!v || !g) return [id];
    const out: string[] = [];
    for (const [mid, mv] of this.views) {
      if (mv.groupId === g) out.push(mid);
    }
    return out.length ? out : [id];
  }

  /** Group the unlocked selection (≥2) under a fresh id. Flat, undoable. */
  groupSelection(): void {
    const ids = this.unlockedIds();
    if (ids.length < 2) return;
    const gid = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    store.patchShapes(ids.map((id) => [id, { groupId: gid }] as [string, Partial<ShapeView>]));
    this.setDirty();
    // Refresh React selection snapshots so the open menu flips Group→Ungroup live.
    this.events.onSelection?.([...this.selection]);
  }

  /** Ungroup every group touched by the selection (whole groups, not just members). */
  ungroupSelection(): void {
    const gids = new Set<string>();
    for (const id of this.selection) {
      const g = this.views.get(id)?.groupId;
      if (g) gids.add(g);
    }
    if (!gids.size) return;
    const clear: Array<[string, readonly string[]]> = [];
    for (const [id, v] of this.views) {
      if (v.groupId && gids.has(v.groupId) && !v.locked) clear.push([id, ['groupId']]);
    }
    if (!clear.length) return;
    store.patchShapesClearingKeys([], clear);
    this.setDirty();
    // Same live refresh: the open menu flips Ungroup→Group without reopening.
    this.events.onSelection?.([...this.selection]);
  }

  private clipboard: ShapeView[] = [];
  private pasteN = 0;
  private pasteAt: { x: number; y: number } | null = null;

  /** Clone clipboard shapes with remapped ids and connector endpoints. */
  private cloneShapes(source: ShapeView[], dx: number, dy: number, pageId?: string): string[] {
    const idMap = new Map<string, string>();
    const ids: string[] = [];
    // Fully-cloned groups stay together under a fresh id; partial copies
    // drop the group (a distant copy must not join the original group).
    const sourceIds = new Set(source.map((v) => v.id));
    const groupRemap = new Map<string, string>();
    for (const v of source) {
      if (!v.groupId || groupRemap.has(v.groupId)) continue;
      let full = true;
      for (const [, mv] of this.views) {
        if (mv.groupId === v.groupId && !sourceIds.has(mv.id)) {
          full = false;
          break;
        }
      }
      groupRemap.set(v.groupId, full ? 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) : '');
    }
    for (const v of source) {
      const newKey = store.addShape(
        {
          ...v,
          id: undefined,
          x: v.x + dx,
          y: v.y + dy,
          points: v.points ? v.points.map((p, i) => p + (i % 2 === 0 ? dx : dy)) : undefined,
          fromId: undefined,
          fromPort: undefined,
          toId: undefined,
          toPort: undefined,
          groupId: v.groupId ? groupRemap.get(v.groupId) || undefined : undefined,
        },
        pageId
      );
      idMap.set(v.id, newKey);
      ids.push(newKey);
    }
    const patches: Array<[string, Partial<ShapeView>]> = [];
    for (let i = 0; i < source.length; i++) {
      const v = source[i];
      if (v.type !== 'arrow') continue;
      const fromId = v.fromId ? idMap.get(v.fromId) : undefined;
      const toId = v.toId ? idMap.get(v.toId) : undefined;
      if (!fromId || !toId) continue;
      patches.push([
        ids[i],
        {
          fromId,
          toId,
          fromPort: v.fromPort,
          toPort: v.toPort,
        },
      ]);
    }
    if (patches.length) store.patchShapes(patches);
    return ids;
  }

  copySelection(): void {
    this.clipboard = this.shapesForClipboardFrom(this.selection);
    this.pasteN = 0;
    this.writeClipboardMarker();
  }

  cutSelection(): void {
    const ids = this.unlockedIds();
    if (!ids.length) return;
    this.clipboard = this.shapesForClipboardFrom(ids);
    this.pasteN = 0;
    this.writeClipboardMarker();
    this.deleteSelection();
  }

  /** World point for the next paste (context-menu paste). */
  setPasteAnchor(pt: { x: number; y: number } | null): void {
    this.pasteAt = pt;
  }

  private consumePasteAnchor(): { x: number; y: number } | null {
    const a = this.pasteAt;
    this.pasteAt = null;
    return a;
  }

  private resolvePastePos(explicit?: { x: number; y: number }): { x: number; y: number } {
    const p = explicit ?? this.consumePasteAnchor() ?? { x: this.camera.x, y: this.camera.y };
    // Pastes land where the camera looks — on a document that can be the
    // void outside the sheet, so pull the anchor back onto the paper.
    if (this.docMode && this.docClip && !explicit) {
      const c = this.docClip;
      return {
        x: Math.min(Math.max(p.x, c.x), c.x + c.w),
        y: Math.min(Math.max(p.y, c.y), c.y + c.h),
      };
    }
    return p;
  }

  private writeClipboardMarker(): void {
    try {
      const marker = JSON.stringify({ __reviewShapes: this.clipboard });
      navigator.clipboard?.writeText(marker).catch(() => {});
    } catch {}
  }

  pasteSelection(anchor?: { x: number; y: number }, pageId?: string): void {
    const pinned = anchor ?? this.consumePasteAnchor();
    if (!this.clipboard.length) return;
    this.pasteN += 1;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const clipBox = groupBox(this.clipboard);
    if (clipBox) {
      minX = clipBox.x;
      minY = clipBox.y;
      maxX = clipBox.x + clipBox.w;
      maxY = clipBox.y + clipBox.h;
    } else {
      for (const v of this.clipboard) {
        minX = Math.min(minX, v.x);
        minY = Math.min(minY, v.y);
        maxX = Math.max(maxX, v.x + v.w);
        maxY = Math.max(maxY, v.y + v.h);
      }
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const at = pinned ?? { x: this.camera.x, y: this.camera.y };
    const drift = pinned ? 0 : (((this.pasteN - 1) % 8) * 24) / this.camera.zoom;
    const dx = at.x - cx + drift;
    const dy = at.y - cy + drift;
    const ids = this.cloneShapes(this.clipboard, dx, dy, pageId);
    this.setSelection(ids);
    this.setTool('select');
  }

  duplicateSelection(): void {
    if (!this.selection.size) return;
    const off = 40 / this.camera.zoom;
    const ids = this.cloneShapes(this.shapesForClipboard(), off, off);
    this.setSelection(ids);
    this.setTool('select');
  }

  /** Selected ids plus glued riders and connectors that join them, in board z-order. */
  private idsWithRidersInOrder(ids: Iterable<string>): string[] {
    const set = new Set(ids);
    if (!set.size) return [];
    for (const rid of this.ridersOfHosts(set)) set.add(rid);
    for (const [id, v] of this.views) {
      if (v.type !== 'arrow' || set.has(id) || !v.fromId || !v.toId) continue;
      if (set.has(v.fromId) && set.has(v.toId)) set.add(id);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    const ord = store.order;
    for (let i = 0; i < ord.length; i++) {
      const id = ord.get(i);
      if (!set.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    for (const id of set) {
      if (seen.has(id) || !this.views.has(id)) continue;
      out.push(id);
    }
    return out;
  }

  private shapesForClipboardFrom(ids: Iterable<string>): ShapeView[] {
    const out: ShapeView[] = [];
    for (const id of this.idsWithRidersInOrder(ids)) {
      const v = this.views.get(id);
      if (v) out.push(structuredClone(v));
    }
    return out;
  }

  /** Selected shapes plus glued riders and joining connectors, in board z-order. */
  private shapesForClipboard(): ShapeView[] {
    return this.shapesForClipboardFrom(this.selection);
  }

  bringFront(): void {
    const ids = this.idsWithRidersInOrder(this.selection);
    if (!ids.length) return;
    store.moveOrderToFront(ids);
    this.dirty = true;
  }

  sendBack(): void {
    const ids = this.idsWithRidersInOrder(this.selection);
    if (!ids.length) return;
    store.moveOrderToBack(ids);
    this.dirty = true;
  }

  toggleLockSelection(): void {
    if (!this.selection.size) return;
    let anyUnlocked = false;
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (v && !v.locked) anyUnlocked = true;
    }
    // any unlocked shape in the selection → lock everything, otherwise unlock
    const locked = anyUnlocked;
    const patches: Array<[string, Partial<ShapeView>]> = [];
    for (const id of this.selection) patches.push([id, { locked }]);
    store.patchShapes(patches);
  }

  private selectionCanvas(ids: string[]): HTMLCanvasElement | null {
    ids = this.idsWithRidersInOrder(ids);
    const box = this.boundsOf(ids);
    if (!box) return null;
    const pad = 8;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(box.w + pad * 2));
    canvas.height = Math.max(1, Math.round(box.h + pad * 2));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = store.viewPaperBg();
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(-box.x + pad, -box.y + pad);
    const theme = themeFor(store.viewPaperBg());
    const set = new Set(ids);
    // keep board z-order so annotations land on top of the image
    const ord = store.order;
    for (let i = 0; i < ord.length; i++) {
      const id = ord.get(i);
      if (!set.has(id)) continue;
      const v = this.views.get(id);
      if (v) withPaintZoom(Number.POSITIVE_INFINITY, () => drawShape(ctx, v, theme.text, store.viewPaperBg()));
    }
    return canvas;
  }

  /** Text/sticky/pen annotations sitting fully inside the image bounds. */
  annotationsOn(v: ShapeView): ShapeView[] {
    const out: ShapeView[] = [];
    for (const [sid, sv] of this.views) {
      if (sid === v.id || sv.locked) continue;
      if (sv.type !== 'text' && sv.type !== 'sticky' && sv.type !== 'pen') continue;
      if (!store.isOnActivePage(sid)) continue;
      if (containedInShape(sv, v)) out.push(sv);
    }
    return out;
  }

  private async copyAsImage(ids: string[]): Promise<boolean> {
    let blob: Blob | null = null;
    if (ids.length === 1) {
      const v = this.views.get(ids[0]);
      const url = v && v.type === 'image' ? mediaUrl(v) : '';
      if (v && url && v.cropW === undefined && v.cropH === undefined && this.annotationsOn(v).length === 0) {
        try { blob = await (await fetch(url)).blob(); } catch {}
      }
    }
    if (!blob) {
      const canvas = this.selectionCanvas(ids);
      if (!canvas) return false;
      blob = await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), 'image/png'));
      if (!blob) return false;
    }
    // modern clipboard (secure context + ClipboardItem) — use actual blob type
    try {
      const CI = (window as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
      if (navigator.clipboard && CI && (window.isSecureContext ?? true)) {
        const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png';
        await navigator.clipboard.write([new CI({ [mime]: blob } as Record<string, Blob>)]);
        this.events.onToast?.(t(readLocale(), 'syncLanCopied'));
        return true;
      }
    } catch (e) {
      console.warn('[review] clipboard.write image failed', e);
    }
    // fallback: on http LAN ClipboardItem is blocked — execCommand gives HTML, not PNG → Discord/Preview won't see image
    if (!(window.isSecureContext ?? true)) {
      this.events.onToast?.('Копирование картинки доступно только по HTTPS — открой через localhost или скачай');
      return false;
    }
    try {
      const ok = await this.copyBlobViaExecCommand(blob);
      if (ok) {
        this.events.onToast?.(t(readLocale(), 'syncLanCopied'));
        return true;
      }
    } catch (e) {
      console.warn('[review] execCommand copy image failed', e);
    }
    this.events.onError?.(t(readLocale(), 'error') + ': clipboard');
    return false;
  }

  private async copyBlobViaExecCommand(blob: Blob): Promise<boolean> {
    const url = URL.createObjectURL(blob);
    try {
      const div = document.createElement('div');
      div.contentEditable = 'true';
      div.style.position = 'fixed';
      div.style.left = '-9999px';
      div.style.top = '0';
      const img = document.createElement('img');
      img.src = url;
      // ensure image is loaded before copying
      if (!img.complete) {
        await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('img load')); });
      }
      div.appendChild(img);
      document.body.appendChild(div);
      const range = document.createRange();
      range.selectNodeContents(div);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const ok = document.execCommand('copy');
      sel?.removeAllRanges();
      div.remove();
      return ok;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  copySelectionAsImage(): void {
    if (!this.selection.size) return;
    void this.copyAsImage([...this.selection]);
  }

  downloadSelection(): void {
    if (!this.selection.size) return;
    const ids = [...this.selection];
    const v = this.views.get(ids[0]);
    const url = v && (v.type === 'image' || v.type === 'video' || v.type === 'audio') ? mediaUrl(v) : '';
    const kind = v?.mime ? `data:${v.mime}` : url;
    // Raw src only when a lone image has no annotations; otherwise bake the canvas
    // (same path as copy-as-image) so pens/stickies/text on the photo are included.
    if (
      ids.length === 1 &&
      v?.type === 'image' &&
      url &&
      v.cropW === undefined &&
      v.cropH === undefined &&
      this.annotationsOn(v).length === 0
    ) {
      const a = document.createElement('a');
      a.href = url;
      a.download = `review-image.${imageDownloadExt(kind)}`;
      a.click();
      return;
    }
    if (ids.length === 1 && v?.type === 'video' && url && this.annotationsOn(v).length === 0) {
      const a = document.createElement('a');
      a.href = url;
      a.download = `review-video.${videoDownloadExt(kind)}`;
      a.click();
      return;
    }
    if (ids.length === 1 && v?.type === 'audio' && url && this.annotationsOn(v).length === 0) {
      const a = document.createElement('a');
      a.href = url;
      a.download = `review-audio.${audioDownloadExt(kind)}`;
      a.click();
      return;
    }
    const canvas = this.selectionCanvas(ids);
    if (!canvas) return;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = 'review.png';
    a.click();
  }

  scaleSelectionToOriginal(): void {
    const batch: Array<[string, Partial<ShapeView>]> = [];
    const touched = new Set<string>();
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (!v || (v.type !== 'image' && v.type !== 'video')) continue;
      let nw = 0;
      let nh = 0;
      if (v.type === 'image') {
        const img = getImage(mediaUrl(v));
        if (!img || !img.complete || !img.naturalWidth) continue;
        const f = cropFractions(v);
        nw = img.naturalWidth * f.w;
        nh = img.naturalHeight * f.h;
      } else {
        const vid = getVideo(mediaUrl(v));
        if (!vid || !vid.videoWidth) continue;
        nw = vid.videoWidth;
        nh = vid.videoHeight;
      }
      const cx = v.x + v.w / 2;
      const cy = v.y + v.h / 2;
      const orig = { x: v.x, y: v.y, w: v.w, h: v.h, rotation: v.rotation };
      const next = { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh, rotation: v.rotation };
      batch.push([id, { x: next.x, y: next.y, w: nw, h: nh }]);
      touched.add(id);
      for (const rid of this.ridersOfHosts([id])) {
        if (touched.has(rid)) continue;
        const rv = this.views.get(rid);
        if (!rv || rv.locked) continue;
        const mapped = mapShapeThroughHostResize(rv, orig, next, 1);
        if (!mapped) continue;
        touched.add(rid);
        batch.push([rid, mapped]);
      }
    }
    if (batch.length) store.patchShapes(batch);
    if (touched.size) this.updateConnectedArrows(touched);
  }

  exportCsvSelection(): void {
    if (this.selection.size !== 1) return;
    const v = this.views.get([...this.selection][0]);
    const pts = v?.points;
    if (!v || !pts) return;
    const rows = ['x,y'];
    for (let i = 0; i < pts.length; i += 2) rows.push(`${pts[i]},${pts[i + 1]}`);
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'review-stroke.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Single table → CSV (row-major cells, RFC quoting + BOM for Excel). */
  exportTableCsvSelection(): void {
    if (this.selection.size !== 1) return;
    const v = this.views.get([...this.selection][0]);
    if (!v || v.type !== 'table') return;
    const { cols, rows, cells } = tableGrid(v);
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const lines: string[] = [];
    for (let r = 0; r < rows; r++) {
      const row: string[] = [];
      for (let c = 0; c < cols; c++) row.push(q(cells[r * cols + c] ?? ''));
      lines.push(row.join(','));
    }
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'review-table.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Single text/sticky → plain .txt. */
  downloadTextSelection(): void {
    if (this.selection.size !== 1) return;
    const v = this.views.get([...this.selection][0]);
    if (!v || (v.type !== 'text' && v.type !== 'sticky')) return;
    const blob = new Blob([v.text ?? ''], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `review-${v.type}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Single doc → PDF via the region exporter. */
  async downloadDocPdf(): Promise<void> {
    if (this.selection.size !== 1) return;
    const v = this.views.get([...this.selection][0]);
    if (!v || v.type !== 'doc') return;
    try {
      const result = await this.exportPdf(
        { x: v.x, y: v.y, w: v.w, h: v.h },
        { scale: 2, quality: 0.85, background: '#ffffff', ids: [v.id] }
      );
      if (!result) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(result.blob);
      a.download = 'review-doc.pdf';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch {
      /* ignore */
    }
  }

  shapeInfo(id: string): { title: string; lines: string[] } | null {
    const v = this.views.get(id);
    if (!v) return null;
    const locale = readLocale();
    const typeKey = (
      {
        rect: 'infoRect',
        ellipse: 'infoEllipse',
        sticky: 'infoSticky',
        text: 'infoText',
        pen: 'infoPen',
        doc: 'infoDoc',
        arrow: 'infoArrow',
        image: 'infoImage',
        video: 'infoVideo',
        audio: 'infoAudio',
        graph: 'infoGraph',
        calculator: 'infoCalculator',
        table: 'infoTable',
        diamond: 'infoDiamond',
        frame: 'infoFrame',
        triangle: 'infoTriangle',
        parallelogram: 'infoParallelogram',
        hexagon: 'infoHexagon',
        cylinder: 'infoCylinder',
        terminator: 'infoTerminator',
        subroutine: 'infoSubroutine',
        display: 'infoDisplay',
        flashcard: 'infoFlashcard',
        die: 'infoDie',
        star: 'infoStar',
        pentagon: 'infoPentagon',
        octagon: 'infoOctagon',
        cross: 'infoCross',
        comment: 'infoComment',
      } as const
    )[v.type] as unknown as string ?? 'infoRect';
    const lines: string[] = [];
    const fmtTime = (ts: number): string => {
      try {
        return new Date(ts).toLocaleString(readLocale(), {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
      } catch {
        return new Date(ts).toLocaleString();
      }
    };
    if (typeof v.createdAt === 'number') lines.push(`${t(locale, 'infoCreated')}: ${fmtTime(v.createdAt)}`);
    if (typeof v.updatedAt === 'number' && v.updatedAt !== v.createdAt) {
      lines.push(`${t(locale, 'infoEdited')}: ${fmtTime(v.updatedAt)}`);
    }
    lines.push(
      `${t(locale, 'infoSize')}: ${Math.round(v.w)} × ${Math.round(v.h)}`,
      `${t(locale, 'infoPos')}: ${Math.round(v.x)}, ${Math.round(v.y)}`,
    );
    if (v.points) lines.push(`${t(locale, 'infoPoints')}: ${v.points.length / 2}`);
    if (v.type === 'table') {
      const g = tableGrid(v);
      lines.push(`${g.cols} × ${g.rows}`);
    }
    if (v.type === 'image') {
      const img = getImage(mediaUrl(v));
      if (img && img.complete && img.naturalWidth) {
        lines.push(`${t(locale, 'infoPixels')}: ${img.naturalWidth} × ${img.naturalHeight}`);
      }
    }
    if (v.type === 'video') {
      const vid = getVideo(mediaUrl(v));
      if (vid && vid.videoWidth) {
        lines.push(`${t(locale, 'infoPixels')}: ${vid.videoWidth} × ${vid.videoHeight}`);
      }
      lines.push(isVideoPlaying(mediaUrl(v)) ? t(locale, 'videoPlaying') : t(locale, 'videoPaused'));
    }
    if (v.type === 'audio') {
      const el = getAudio(mediaUrl(v));
      if (el && Number.isFinite(el.duration)) {
        const s = Math.floor(el.duration);
        lines.push(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
      }
      lines.push(isAudioPlaying(mediaUrl(v)) ? t(locale, 'audioPlaying') : t(locale, 'audioPaused'));
    }
    if (v.locked) lines.push(t(locale, 'infoLocked'));
    return { title: t(locale, typeKey as unknown as import('../ui/i18n').MessageKey), lines };
  }

  zoomBy(factor: number): void {
    this.camera.zoomAt(this.w / 2, this.h / 2, this.w / 2, this.h / 2, factor);
  }

  /**
   * Media goes into the local blob store by SHA-256 and the shape carries only
   * the hash, so the board document stays small; peers fetch the bytes over
   * the mesh. Falls back to inline `src` when the store is unavailable.
   */
  private async mediaFields(src: string): Promise<Partial<ShapeView>> {
    const ref = await ingestDataUrlAsBlob(src);
    if (!ref) return { src };
    primeBlobUrl(ref.blob, src, ref.bytes);
    return { blob: ref.blob, thumb: ref.thumb, mime: ref.mime, bytes: ref.bytes };
  }

  private async docFields(pages: string[]): Promise<Partial<ShapeView>> {
    const pageBlobs: string[] = [];
    const pageThumbs: Array<string | null> = [];
    for (const page of pages) {
      const ref = await ingestDataUrlAsBlob(page);
      if (!ref) return { pages };
      primeBlobUrl(ref.blob, page, ref.bytes);
      pageBlobs.push(ref.blob);
      pageThumbs.push(ref.thumb);
    }
    return { pageBlobs, pageThumbs };
  }

  insertImageFile(file: File, at?: { x: number; y: number }, pageId?: string): void {
    const locale = readLocale();
    const mime = resolveFileMime(file);
    if (!mime.startsWith('image/')) {
      this.events.onError?.(t(locale, 'imageFailed'));
      return;
    }
    if (file.size > MEDIA_MAX_BYTES) {
      this.events.onError?.(t(locale, 'imageTooLarge'));
      return;
    }
    const pos = this.resolvePastePos(at);
    const page = pageId ?? store.currentPageId();
    const boardId = store.getCurrentBoardId();
    const keepGif = isGifMime(mime);
    const reader = new FileReader();
    reader.onerror = () => this.events.onError?.(t(locale, 'imageFailed'));
    reader.onload = () => {
      if (!this.alive || store.getCurrentBoardId() !== boardId) return;
      const rawSrc = String(reader.result);
      const img = new Image();
      img.onerror = () => this.events.onError?.(t(locale, 'imageFailed'));
      img.onload = async () => {
        if (!this.alive || store.getCurrentBoardId() !== boardId) return;
        let src: string;
        let sw: number;
        let sh: number;
        if (keepGif) {
          // Preserve original GIF bytes so animation survives (canvas re-encode freezes frame 0).
          src = rawSrc;
          sw = Math.max(1, img.naturalWidth);
          sh = Math.max(1, img.naturalHeight);
        } else {
          const maxStore = 1600;
          // Step down in halves with yields between steps: one giant
          // drawImage + toDataURL of a phone photo is a single main-thread
          // block the user feels as a paste freeze. Halving is also sharper.
          let stepW = Math.max(1, img.naturalWidth);
          let stepH = Math.max(1, img.naturalHeight);
          let stepSrc: HTMLCanvasElement | HTMLImageElement = img;
          while (Math.max(stepW, stepH) / 2 > maxStore) {
            const hw = Math.max(1, Math.round(stepW / 2));
            const hh = Math.max(1, Math.round(stepH / 2));
            const half = document.createElement('canvas');
            half.width = hw;
            half.height = hh;
            const hctx = half.getContext('2d');
            if (!hctx) break;
            hctx.drawImage(stepSrc, 0, 0, hw, hh);
            stepSrc = half;
            stepW = hw;
            stepH = hh;
            await new Promise((r) => setTimeout(r, 0));
          }
          const storeScale = Math.min(1, maxStore / Math.max(stepW, stepH));
          sw = Math.max(1, Math.round(stepW * storeScale));
          sh = Math.max(1, Math.round(stepH * storeScale));
          const scratch = document.createElement('canvas');
          scratch.width = sw;
          scratch.height = sh;
          const sctx = scratch.getContext('2d');
          if (!sctx) {
            this.events.onError?.(t(locale, 'imageFailed'));
            return;
          }
          sctx.drawImage(stepSrc, 0, 0, sw, sh);
          await new Promise((r) => setTimeout(r, 0));
          const jpeg = mime === 'image/jpeg' || mime === 'image/jpg';
          src = jpeg ? scratch.toDataURL('image/jpeg', 0.85) : scratch.toDataURL('image/png');
        }
        const maxShow = 600;
        const showScale = Math.min(1, maxShow / Math.max(sw, sh));
        const w = Math.max(1, sw * showScale);
        const h = Math.max(1, sh * showScale);
        const media = await this.mediaFields(src);
        if (!this.alive || store.getCurrentBoardId() !== boardId) return;
        const placed = this.fitBoxInDoc(pos.x, pos.y, w, h);
        const id = store.addShape(
          {
            type: 'image',
            x: placed.x,
            y: placed.y,
            w: placed.w,
            h: placed.h,
            fill: 'transparent',
            stroke: 'transparent',
            strokeWidth: 0,
            ...media,
          },
          page
        );
        this.setSelection([id]);
        this.dirty = true;
      };
      img.src = rawSrc;
    };
    reader.readAsDataURL(file);
  }

  insertVideoFile(file: File, at?: { x: number; y: number }, pageId?: string): void {
    const locale = readLocale();
    const mime = resolveFileMime(file);
    if (!isVideoMime(mime)) {
      this.events.onError?.(t(locale, 'videoFailed'));
      return;
    }
    if (file.size > MEDIA_MAX_BYTES) {
      this.events.onError?.(t(locale, 'videoTooLarge'));
      return;
    }
    const pos = this.resolvePastePos(at);
    const page = pageId ?? store.currentPageId();
    const boardId = store.getCurrentBoardId();
    const reader = new FileReader();
    reader.onerror = () => this.events.onError?.(t(locale, 'videoFailed'));
    reader.onload = () => {
      if (!this.alive || store.getCurrentBoardId() !== boardId) return;
      const src = String(reader.result);
      const video = document.createElement('video');
      video.muted = true;
      video.preload = 'metadata';
      video.onerror = () => this.events.onError?.(t(locale, 'videoFailed'));
      video.onloadedmetadata = async () => {
        if (!this.alive || store.getCurrentBoardId() !== boardId) return;
        const vw = Math.max(1, video.videoWidth || 640);
        const vh = Math.max(1, video.videoHeight || 360);
        const maxShow = 600;
        const showScale = Math.min(1, maxShow / Math.max(vw, vh));
        const w = Math.max(1, vw * showScale);
        const h = Math.max(1, vh * showScale);
        const media = await this.mediaFields(src);
        if (!this.alive || store.getCurrentBoardId() !== boardId) return;
        const placed = this.fitBoxInDoc(pos.x, pos.y, w, h);
        const id = store.addShape(
          {
            type: 'video',
            x: placed.x,
            y: placed.y,
            w: placed.w,
            h: placed.h,
            fill: 'transparent',
            stroke: 'transparent',
            strokeWidth: 0,
            mediaName: file.name.slice(0, 80) || undefined,
            ...media,
          },
          page
        );
        // Warm the shared cache so paint/play use the same element.
        getVideo(src);
        this.setSelection([id]);
        this.dirty = true;
      };
      video.src = src;
    };
    reader.readAsDataURL(file);
  }

  /** Double-click / context: toggle play-pause for a video shape. */
  toggleVideoSelected(id?: string): void {
    const sid = id ?? (this.selection.size === 1 ? [...this.selection][0] : null);
    if (!sid) return;
    const v = this.views.get(sid);
    const url = v && v.type === 'video' ? mediaUrl(v) : '';
    if (!v || !url || v.locked) return;
    this.cancelPendingMedia(sid);
    toggleVideoPlayback(url);
    this.dirty = true;
  }

  insertAudioFile(file: File, at?: { x: number; y: number }, pageId?: string): void {
    const locale = readLocale();
    const mime = resolveFileMime(file);
    if (!isAudioMime(mime)) {
      this.events.onError?.(t(locale, 'audioFailed'));
      return;
    }
    if (file.size > AUDIO_MAX_BYTES) {
      this.events.onError?.(t(locale, 'audioTooLarge'));
      return;
    }
    const pos = this.resolvePastePos(at);
    const page = pageId ?? store.currentPageId();
    const boardId = store.getCurrentBoardId();
    const reader = new FileReader();
    reader.onerror = () => this.events.onError?.(t(locale, 'audioFailed'));
    reader.onload = () => {
      if (!this.alive || store.getCurrentBoardId() !== boardId) return;
      const src = String(reader.result);
      // Validate decodability before a shape exists: metadata or error.
      const probe = document.createElement('audio');
      probe.preload = 'metadata';
      probe.onerror = () => this.events.onError?.(t(locale, 'audioFailed'));
      probe.onloadedmetadata = async () => {
        if (!this.alive || store.getCurrentBoardId() !== boardId) return;
        // Fixed player footprint — the DOM card owns the visuals.
        const w = AUDIO_CARD_W;
        const h = AUDIO_CARD_H;
        const media = await this.mediaFields(src);
        if (!this.alive || store.getCurrentBoardId() !== boardId) return;
        const placed = this.fitBoxInDoc(pos.x, pos.y, w, h);
        const id = store.addShape(
          {
            type: 'audio',
            x: placed.x,
            y: placed.y,
            w: placed.w,
            h: placed.h,
            fill: 'transparent',
            stroke: 'transparent',
            strokeWidth: 0,
            mediaName: file.name.slice(0, 80) || undefined,
            ...media,
          },
          page
        );
        // Warm the shared cache so paint/play use the same element.
        getAudio(src);
        this.setSelection([id]);
        this.dirty = true;
      };
      probe.src = src;
    };
    reader.readAsDataURL(file);
  }

  /** Double-click / context: toggle play-pause for an audio shape. */
  toggleAudioSelected(id?: string): void {
    const sid = id ?? (this.selection.size === 1 ? [...this.selection][0] : null);
    if (!sid) return;
    const v = this.views.get(sid);
    const url = v && v.type === 'audio' ? mediaUrl(v) : '';
    if (!v || !url || v.locked) return;
    this.cancelPendingMedia(sid);
    toggleAudioPlayback(url);
    this.dirty = true;
  }

  private mediaElement(v: ShapeView): HTMLMediaElement | null {
    try {
      const url = mediaUrl(v);
      if (!url) return null;
      return v.type === 'audio' ? getAudio(url) : v.type === 'video' ? getVideo(url) : null;
    } catch {
      return null;
    }
  }

  private applyMediaElement(el: HTMLMediaElement, st: MediaState, at: number): void {
    try {
      el.volume = Math.max(0, Math.min(1, st.vol)) * localMediaVolume();
    } catch {
      /* ignore */
    }
    if (st.playing) {
      const target = seekTargetAt(st, at);
      if (target !== null) {
        try {
          if (Math.abs(el.currentTime - target) > MEDIA_SYNC_SLOP_S) el.currentTime = target;
        } catch {
          /* seek may throw before metadata */
        }
      }
      try {
        if (el instanceof HTMLVideoElement) el.muted = false;
      } catch {
        /* ignore */
      }
      void el.play().catch(() => {
        /* blocked without a gesture (follower without engagement); user taps play */
      });
    } else {
      try {
        el.pause();
      } catch {
        /* ignore */
      }
      if (Number.isFinite(st.pos)) {
        try {
          if (Math.abs(el.currentTime - st.pos) > 0.5) el.currentTime = st.pos;
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * Follow shared playback state ("play for everyone"). Runs on every shape
   * observation; cheap-skip unless the state string is new, then echo, order
   * and follow-toggle guards. Local-only transport never writes state.
   *
   * A fresh start counts down (notice + synchronized start at `at`); stops
   * and stale states apply immediately and quietly.
   */
  private followMediaState(id: string, v: ShapeView): void {
    try {
      if (v.type !== 'audio' && v.type !== 'video') return;
      const raw = v.mediaState;
      if (typeof raw !== 'string' || !raw) return;
      const prev = this.lastMedia.get(id);
      if (prev && prev.raw === raw) return;
      const st = decodeMediaState(raw);
      if (!st) return;
      this.lastMedia.set(id, { at: st.at, raw });
      if (!followMediaEnabled() || st.by === this.myMediaId()) return;
      // Order guard is strictly older-only: vol+stop written in the same ms
      // must both apply (single Y key, so same-ms states are still ordered).
      if (prev && st.at < prev.at) return;
      if (!st.playing) {
        this.cancelPendingMedia(id);
        const el = this.mediaElement(v);
        if (!el) return;
        this.applyMediaElement(el, st, Date.now());
        this.dirty = true;
        return;
      }
      // Quiet tweaks (volume, scrub commits) apply with no notice — not even
      // a late one under clock skew; the seek math already lands on target.
      // A running countdown still owns the start: fold the tweak into the
      // pending state (volume live now, still paused) and keep its timer.
      if (st.quiet === true) {
        const el = this.mediaElement(v);
        if (!el) return;
        const pend = this.pendingMedia.get(id);
        if (pend && pend.state.playing) {
          pend.state = { ...pend.state, vol: st.vol, pos: st.pos };
          try {
            el.volume = Math.max(0, Math.min(1, st.vol)) * localMediaVolume();
          } catch {
            /* ignore */
          }
          this.dirty = true;
          return;
        }
        this.cancelPendingMedia(id);
        this.applyMediaElement(el, st, Date.now());
        this.dirty = true;
        return;
      }
      const delay = st.at - Date.now();
      if (delay > MEDIA_WARN_GRACE_MS) {
        if (st.at >= this.bootMs) {
          this.scheduleMediaApply(id, st, raw, delay, 'countdown');
        } else {
          // Late join of an old start: apply quietly, no notice storm.
          const el = this.mediaElement(v);
          if (!el) return;
          this.applyMediaElement(el, st, Date.now());
          this.dirty = true;
        }
        return;
      }
      const el = this.mediaElement(v);
      // The notice must reach everyone, even a peer with no bytes yet.
      if (st.at >= this.bootMs) {
        try {
          this.events.onMediaNotice?.({
            shapeId: id,
            kind: v.type === 'video' ? 'video' : 'audio',
            name: this.mediaNoticeName(v),
            mode: 'info',
            ms: 3000,
          });
        } catch {
          /* ignore */
        }
      }
      if (!el) return;
      this.applyMediaElement(el, st, Date.now());
      this.dirty = true;
    } catch {
      /* follower never breaks paint */
    }
  }

  private mediaNoticeName(v: ShapeView): string {
    try {
      const name = (v.mediaName ?? '').trim();
      if (name) return name;
    } catch {
      /* ignore */
    }
    try {
      return t(readLocale(), v.type === 'audio' ? 'infoAudio' : 'infoVideo');
    } catch {
      return v.type;
    }
  }

  private scheduleMediaApply(
    id: string,
    st: MediaState,
    raw: string,
    ms: number,
    notice: 'countdown' | 'info',
  ): void {
    this.cancelPendingMedia(id);
    const v = this.views.get(id);
    const kind = v?.type === 'video' ? 'video' : 'audio';
    const name = v ? this.mediaNoticeName(v) : id.slice(0, 8);
    try {
      this.events.onMediaNotice?.({ shapeId: id, kind, name, mode: notice, ms });
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      this.pendingMedia.delete(id);
      this.applyPendingMedia(id);
    }, Math.max(0, ms));
    this.pendingMedia.set(id, { timer, state: st, raw });
  }

  /** Apply a scheduled shared start (idempotent; countdown end calls it too). */
  applyPendingMedia(id: string): void {
    try {
      const pend = this.pendingMedia.get(id);
      if (pend) {
        clearTimeout(pend.timer);
        this.pendingMedia.delete(id);
      }
      const v = this.views.get(id);
      if (!v || (v.type !== 'audio' && v.type !== 'video')) return;
      const st = pend?.state ?? decodeMediaState(v.mediaState);
      if (!st || !st.playing) return;
      const el = this.mediaElement(v);
      if (!el) return;
      this.applyMediaElement(el, st, Date.now());
      this.dirty = true;
    } catch {
      /* ignore */
    }
  }

  /**
   * Opt out of a scheduled shared start (× on the notice, or local takeover).
   * Marks the state applied so it never fires late.
   */
  cancelPendingMedia(id: string): boolean {
    try {
      const pend = this.pendingMedia.get(id);
      if (!pend) return false;
      clearTimeout(pend.timer);
      this.pendingMedia.delete(id);
      this.lastMedia.set(id, { at: pend.state.at, raw: pend.raw });
      return true;
    } catch {
      return false;
    }
  }
  /** Re-run follow for one shape (follow toggle switched back on). */
  refollowMedia(id: string): void {
    try {
      this.lastMedia.delete(id);
      const v = this.views.get(id);
      if (v) this.followMediaState(id, v);
    } catch {
      /* ignore */
    }
  }

  /**
   * Bring-to-me (host menu): broadcast our view so followers fly to it.
   * `toUserId` null = everyone. Owner/editors only (the menu gates too).
   */
  summonPeers(toUserId: string | null): boolean {
    try {
      if (!store.iControlMedia()) return false;
      const view = this.camera.getView();
      let me = '';
      try {
        me = loadUser().id;
      } catch {
        /* ignore */
      }
      publishSummon({
        to: toUserId || '*',
        x: view.x,
        y: view.y,
        zoom: view.zoom,
        at: Date.now(),
        by: me,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Own laser-pointer stroke just ended: keep the glowing trail fading for
   * LASER_FADE_MS. Peers get the same via the draft channel (snapshot below).
   */
  pushLaserFade(points: number[], stroke: string, strokeWidth: number): void {
    try {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.laserFades.set('self', { points, stroke, strokeWidth, until: now + LASER_FADE_MS });
      this.peersAnimating = true;
      this.dirty = true;
    } catch {
      /* ignore */
    }
  }

  /** A shared start is counting down for this shape (converges at fire). */
  mediaStartPending(id: string): boolean {
    return this.pendingMedia.has(id);
  }

  /**
   * Catch up to the shared session now (follow button while diverged):
   * drop any pending start and apply the shared state — seek lands on
   * target, playback matches. The seek jump is the catch-up lag.
   */
  resyncMedia(id: string): boolean {
    try {
      const v = this.views.get(id);
      if (!v || (v.type !== 'audio' && v.type !== 'video')) return false;
      const st = decodeMediaState(v.mediaState);
      if (!st) return false;
      const el = this.mediaElement(v);
      if (!el) return false;
      this.cancelPendingMedia(id);
      this.applyMediaElement(el, st, Date.now());
      this.dirty = true;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Shared transport for audio/video ("for everyone"). Driving is
   * owner/editors only (the owner grants editors in Connection); viewers
   * stay local-only with a locked row. Kick still guards trolls.
   * Written untracked so transport never pollutes undo. Returns false for
   * non-media shapes or when not permitted. Omitted fields keep
   * playing/pos/vol.
   *
   * A fresh start counts down MEDIA_WARN_MS so everyone starts together
   * (instant when alone); stops and volume apply immediately.
   */
  setMediaSharedState(id: string, patch: { playing?: boolean; pos?: number; vol?: number; quiet?: boolean }): boolean {
    try {
      const v = this.views.get(id);
      if (!v || (v.type !== 'audio' && v.type !== 'video')) return false;
      if (!store.iControlMedia()) return false;
      const el = this.mediaElement(v);
      const cur = decodeMediaState(v.mediaState);
      const now = Date.now();
      let pos = patch.pos;
      if (pos === undefined) {
        if (patch.playing === true) {
          // Fresh start: never resume from the end. A locally previewed
          // element (or an ended shared one) must restart from 0.
          const dur = el && Number.isFinite(el.duration) ? (el.duration as number) : NaN;
          const localPos = el && Number.isFinite(el.currentTime) ? (el.currentTime as number) : NaN;
          const atEnd =
            Boolean(el?.ended) ||
            (Number.isFinite(dur) && Number.isFinite(localPos) && localPos >= dur - 0.25);
          pos = atEnd ? 0 : Number.isFinite(localPos) ? localPos : cur?.pos ?? 0;
        } else if (cur?.playing) {
          // Stop / volume during a shared session: track the shared clock,
          // not a possibly stale local element (local preview/scrub).
          pos = seekTargetAt(cur, now) ?? cur.pos;
        } else {
          pos = el && Number.isFinite(el.currentTime) ? (el.currentTime as number) : cur?.pos ?? 0;
        }
      }
      // Nobody to sync with: start now, no countdown (still announced).
      const solo = patch.playing === true && this.remotePeers.length === 0;
      const st: MediaState = {
        playing: patch.playing ?? cur?.playing ?? false,
        pos,
        at: patch.playing === true ? (solo ? now : now + MEDIA_WARN_MS) : now,
        vol: patch.vol ?? cur?.vol ?? 1,
        by: this.myMediaId(),
        ...(patch.quiet === true ? { quiet: true } : null),
      };
      const raw = encodeMediaState(st);
      store.patchShapesUntracked([[id, { mediaState: raw }]]);
      this.lastMedia.set(id, { at: st.at, raw });
      if (st.playing && patch.playing === true) {
        this.scheduleMediaApply(id, st, raw, solo ? 0 : MEDIA_WARN_MS, solo ? 'info' : 'countdown');
      } else {
        this.cancelPendingMedia(id);
        if (el) this.applyMediaElement(el, st, Date.now());
      }
      this.dirty = true;
      return true;
    } catch {
      return false;
    }
  }

  hasImageSelection(): boolean {
    if (this.selection.size !== 1) return false;
    const v = this.views.get([...this.selection][0]);
    return Boolean(v && v.type === 'image' && !v.locked);
  }

  async addDocument(pages: string[], ratio: number, at?: { x: number; y: number }, pageId?: string, width?: number): Promise<string | null> {
    if (!pages.length) return null;
    const maxShow = width ?? 560;
    const w = maxShow;
    const h = Math.round(maxShow / (ratio || 0.707));
    const pos = at ?? { x: this.camera.x, y: this.camera.y };
    const boardId = store.getCurrentBoardId();
    const media = await this.docFields(pages);
    if (!this.alive || store.getCurrentBoardId() !== boardId) return null;
    const id = store.addShape(
      {
        type: 'doc',
        x: pos.x - w / 2,
        y: pos.y - h / 2,
        w,
        h,
        fill: 'transparent',
        stroke: 'transparent',
        strokeWidth: 0,
        ...media,
        page: 0,
      },
      pageId
    );
    this.setSelection([id]);
    return id;
  }

  private selectedDoc(): ShapeView | null {
    if (this.selection.size !== 1) return null;
    const v = this.views.get([...this.selection][0]);
    return v && v.type === 'doc' && docPageCount(v) > 1 ? v : null;
  }

  /** Screen-space page-flip arrow zones for the selected doc. */
  private docArrowZones(v: ShapeView): Array<{ side: 'prev' | 'next'; x: number; y: number }> {
    const z = this.camera.zoom;
    const ox = this.w / 2 - this.camera.x * z;
    const oy = this.h / 2 - this.camera.y * z;
    const off = 26 / z;
    const left = localToWorld(v, -off, v.h / 2);
    const right = localToWorld(v, v.w + off, v.h / 2);
    return [
      { side: 'prev', x: left.x * z + ox, y: left.y * z + oy },
      { side: 'next', x: right.x * z + ox, y: right.y * z + oy },
    ];
  }

  private docArrowRadius(): number {
    return 15;
  }

  private drawDocControls(ctx: CanvasRenderingContext2D): void {
    const v = this.selectedDoc();
    if (!v || this.editing) return;
    const zones = this.docArrowZones(v);
    const r = this.docArrowRadius();
    ctx.save();
    // zones are computed in screen space; drop the camera transform
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    for (const zone of zones) {
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, r, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.selection;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.beginPath();
      if (zone.side === 'prev') {
        ctx.moveTo(zone.x + 3, zone.y - 6);
        ctx.lineTo(zone.x - 4, zone.y);
        ctx.lineTo(zone.x + 3, zone.y + 6);
      } else {
        ctx.moveTo(zone.x - 3, zone.y - 6);
        ctx.lineTo(zone.x + 4, zone.y);
        ctx.lineTo(zone.x - 3, zone.y + 6);
      }
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
    const total = docPageCount(v);
    const page = docPageIndex(v.page, total) + 1;
    ctx.font = '12px "Space Grotesk", Onest, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const label = `${page} / ${total}`;
    const tw = ctx.measureText(label).width;
    const z = this.camera.zoom;
    const bottom = localToWorld(v, v.w / 2, v.h);
    const lx = bottom.x * z + (this.w / 2 - this.camera.x * z);
    const ly = bottom.y * z + (this.h / 2 - this.camera.y * z) + 8;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath();
    ctx.roundRect(lx - tw / 2 - 8, ly, tw + 16, 20, 10);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, lx, ly + 4);
    ctx.restore();
  }

  /** Returns true if the pointer press hit a doc page arrow (and handled it). */
  private tryDocArrow(sx: number, sy: number): boolean {
    const v = this.selectedDoc();
    if (!v) return false;
    const r = this.docArrowRadius() + 4;
    for (const zone of this.docArrowZones(v)) {
      if (Math.hypot(sx - zone.x, sy - zone.y) <= r) {
        const pages = docPageCount(v);
        const next = docPageStep(v.page, pages, zone.side === 'prev' ? -1 : 1);
        if (next !== (v.page ?? 0)) store.patchShape(v.id, { page: next });
        this.dirty = true;
        return true;
      }
    }
    return false;
  }

  startCropSelected(): void {
    if (this.selection.size !== 1) return;
    const id = [...this.selection][0];
    const v = this.views.get(id);
    if (!v || v.type !== 'image' || v.locked) return;
    const full = uncroppedBox(v);
    this.crop = {
      id,
      box: { x: v.x, y: v.y, w: v.w, h: v.h },
      full: { x: full.x, y: full.y, w: full.w, h: full.h },
      mode: 'idle',
      start: { x: 0, y: 0 },
      origBox: { x: v.x, y: v.y, w: v.w, h: v.h },
    };
    this.setCursor('default');
    this.events.onCrop?.(true);
    this.dirty = true;
  }

  cancelCrop(): void {
    this.crop = null;
    this.setCursor(this.toolCursor());
    this.events.onCrop?.(false);
    this.dirty = true;
  }

  applyCrop(): void {
    const c = this.crop;
    if (!c) return;
    if (c.box.w < 1 || c.box.h < 1) {
      this.cancelCrop();
      return;
    }
    const cropX = (c.box.x - c.full.x) / c.full.w;
    const cropY = (c.box.y - c.full.y) / c.full.h;
    const cropW = c.box.w / c.full.w;
    const cropH = c.box.h / c.full.h;
    const v = this.views.get(c.id);
    if (!v || v.type !== 'image') {
      this.cancelCrop();
      return;
    }
    const placed = reanchorCroppedBox(v, c.box);
    const orig = { x: v.x, y: v.y, w: v.w, h: v.h, rotation: v.rotation };
    const next = { x: placed.x, y: placed.y, w: placed.w, h: placed.h, rotation: v.rotation };
    this.patchHostAndRiders(c.id, orig, next, {
      x: placed.x,
      y: placed.y,
      w: placed.w,
      h: placed.h,
      cropX,
      cropY,
      cropW,
      cropH,
    });
    this.crop = null;
    this.setCursor(this.toolCursor());
    this.events.onCrop?.(false);
    this.dirty = true;
  }

  resetCropSelected(): void {
    if (!this.selection.size) return;
    const touched: string[] = [];
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (!v || v.type !== 'image' || v.locked) continue;
      if (v.cropW === undefined && v.cropH === undefined) continue;
      const full = restoreUncroppedBox(v);
      const orig = { x: v.x, y: v.y, w: v.w, h: v.h, rotation: v.rotation };
      const next = { x: full.x, y: full.y, w: full.w, h: full.h, rotation: v.rotation };
      this.patchHostAndRiders(
        id,
        orig,
        next,
        { x: full.x, y: full.y, w: full.w, h: full.h },
        ['cropX', 'cropY', 'cropW', 'cropH']
      );
      touched.push(id);
    }
    if (touched.length) this.updateConnectedArrows(new Set(touched));
    this.dirty = true;
  }

  private patchHostAndRiders(
    id: string,
    orig: { x: number; y: number; w: number; h: number; rotation?: number },
    next: { x: number; y: number; w: number; h: number; rotation?: number },
    hostPatch: Partial<ShapeView>,
    clearHostKeys?: readonly string[]
  ): void {
    const batch: Array<[string, Partial<ShapeView>]> = [[id, hostPatch]];
    const touched = new Set([id]);
    for (const rid of this.ridersOfHosts([id])) {
      if (touched.has(rid)) continue;
      const rv = this.views.get(rid);
      if (!rv || rv.locked) continue;
      const mapped = mapShapeThroughHostResize(rv, orig, next, 1);
      if (!mapped) continue;
      touched.add(rid);
      batch.push([rid, rv.type === 'arrow' && mapped.points ? withArrowVisualBounds(rv, mapped) : mapped]);
    }
    if (clearHostKeys?.length) store.patchShapesClearingKeys(batch, [[id, clearHostKeys]]);
    else store.patchShapes(batch);
    this.updateConnectedArrows(touched);
  }

  private onPaste = (e: ClipboardEvent): void => {
    if (this.editing) return;
    const at = this.consumePasteAnchor() ?? undefined;
    const pageId = store.currentPageId();
    const boardId = store.getCurrentBoardId();
    const items = e.clipboardData?.items;
    if (items) {
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            this.insertImageFile(file, at, pageId);
            return;
          }
        }
        if (item.type.startsWith('video/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            this.insertVideoFile(file, at, pageId);
            return;
          }
        }
      }
      for (const item of items) {
        if (item.type === 'text/plain') {
          e.preventDefault();
          item.getAsString((text) => {
            if (!this.alive || store.getCurrentBoardId() !== boardId) return;
            const trimmed = text.replace(/\r\n/g, '\n').trim();
            if (!trimmed) {
              this.pasteSelection(at, pageId);
              return;
            }
            const fromMarker = shapesFromClipboardText(trimmed);
            if (fromMarker) {
              this.clipboard = fromMarker.map((v) => structuredClone(v as ShapeView));
              this.pasteSelection(at, pageId);
              return;
            }
            this.insertPlainText(trimmed, at, pageId);
          });
          return;
        }
      }
    }
    e.preventDefault();
    this.pasteSelection(at, pageId);
  };

  private insertPlainText(text: string, at?: { x: number; y: number }, pageId?: string): void {
    const fontSize = settings.text.size;
    const color = settings.text.color;
    const measured = this.measureTextWrapped(text, fontSize, TEXT_TOOL_WRAP_W, {
      bold: settings.text.bold,
      italic: settings.text.italic,
    });
    const pos = this.resolvePastePos(at);
    const id = store.addShape(
      {
        type: 'text',
        x: pos.x - measured.w / 2,
        y: pos.y - measured.h / 2,
        w: measured.w,
        h: measured.h,
        fill: 'transparent',
        stroke: 'transparent',
        strokeWidth: 0,
        text,
        fontSize,
        textColor: color,
        bold: settings.text.bold,
        italic: settings.text.italic,
        underline: settings.text.underline,
        strike: settings.text.strike,
        textAlign: settings.text.align,
        highlight: settings.text.highlight,
      },
      pageId
    );
    this.setSelection([id]);
    this.setTool('select');
  }

  async pasteFromClipboard(): Promise<void> {
    const at = this.consumePasteAnchor() ?? undefined;
    const pageId = store.currentPageId();
    const boardId = store.getCurrentBoardId();
    const stillHere = () => this.alive && store.getCurrentBoardId() === boardId;
    // ponytail: system clipboard wins — PrintScreen image, then a shape marker or
    // plain text, then the in-memory buffer (writeText can fail on http).
    try {
      const items = await Promise.race([
        (navigator.clipboard as unknown as { read?: () => Promise<ClipboardItem[]> }).read
          ? (navigator.clipboard as unknown as { read: () => Promise<ClipboardItem[]> }).read()
          : Promise.resolve(null as ClipboardItem[] | null),
        new Promise<ClipboardItem[] | null>((resolve) => setTimeout(() => resolve(null), 220)),
      ]);
      if (!stillHere()) return;
      if (items) {
        for (const item of items) {
          const type = [...item.types].find((t) => t.startsWith('image/'));
          if (type) {
            const blob = await item.getType(type);
            if (!stillHere()) return;
            this.insertImageFile(new File([blob], 'clipboard.png', { type }), at, pageId);
            return;
          }
          const vtype = [...item.types].find((t) => t.startsWith('video/'));
          if (vtype) {
            const blob = await item.getType(vtype);
            if (!stillHere()) return;
            this.insertVideoFile(new File([blob], 'clipboard.mp4', { type: vtype }), at, pageId);
            return;
          }
        }
        for (const item of items) {
          if (![...item.types].includes('text/plain')) continue;
          const blob = await item.getType('text/plain');
          const trimmed = (await blob.text()).replace(/\r\n/g, '\n').trim();
          if (!stillHere()) return;
          if (!trimmed) continue;
          const fromMarker = shapesFromClipboardText(trimmed);
          if (fromMarker) {
            this.clipboard = fromMarker.map((v) => structuredClone(v as ShapeView));
            this.pasteSelection(at, pageId);
            return;
          }
          this.insertPlainText(trimmed, at, pageId);
          return;
        }
      }
    } catch {
      /* no permission or not a secure context — fall through to internal */
    }
    if (!stillHere()) return;
    if (this.clipboard.length) {
      this.pasteSelection(at, pageId);
      return;
    }
    try {
      const txt = await navigator.clipboard.readText();
      if (!stillHere()) return;
      const trimmed = txt.replace(/\r\n/g, '\n').trim();
      if (trimmed) {
        const fromMarker = shapesFromClipboardText(trimmed);
        if (fromMarker) {
          this.clipboard = fromMarker.map((v) => structuredClone(v as ShapeView));
          this.pasteSelection(at, pageId);
          return;
        }
        this.insertPlainText(trimmed, at, pageId);
        return;
      }
    } catch {}
    this.pasteSelection(at, pageId);
  }

  resetZoom(): void {
    this.camera.setZoom(1);
  }

  /** Viewport size in CSS px (minimap, overlays). */
  viewportSize(): { w: number; h: number } {
    return { w: this.w, h: this.h };
  }

  /** Instantly center the camera (minimap jump/drag). */
  panCameraTo(x: number, y: number): void {
    this.camera.jumpTo(x, y);
    this.dirty = true;
  }

  /**
   * Text matches on the active page for board search (texts, stickies,
   * table cells, media file names). Capped; current page only.
   */
  searchBoard(query: string): Array<{ id: string; kind: string; snippet: string; box: ShapeBox }> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: Array<{ id: string; kind: string; snippet: string; box: ShapeBox }> = [];
    for (const [id, v] of this.views) {
      if (!store.isOnActivePage(id)) continue;
      const texts: string[] = [];
      if (v.type === 'text' || v.type === 'sticky') {
        if (v.text) texts.push(v.text);
      } else if (v.type === 'comment') {
        for (const m of parseThread(v.thread)) if (m.text) texts.push(m.text);
      } else if (v.type === 'flashcard') {
        if (v.text) texts.push(v.text);
        if (v.textBack) texts.push(v.textBack);
      } else if (v.type === 'table') {
        try {
          for (const c of tableGrid(v).cells) if (c) texts.push(c);
        } catch {
          /* ignore */
        }
      } else if (v.type === 'image' || v.type === 'video' || v.type === 'audio' || v.type === 'doc') {
        if (v.mediaName) texts.push(v.mediaName);
      }
      if (!texts.length) continue;
      const hit = texts.find((t) => t.toLowerCase().includes(q));
      if (hit === undefined) continue;
      const at = hit.toLowerCase().indexOf(q);
      const from = Math.max(0, at - 24);
      const snippet =
        (from > 0 ? '…' : '') + hit.slice(from, at + q.length + 24) + (at + q.length + 24 < hit.length ? '…' : '');
      out.push({ id, kind: v.type, snippet, box: this.spatialBox(v) });
      if (out.length >= 50) break;
    }
    return out;
  }

  /** Fly the camera to a shape box (search jump, summon follow). Smooth via targets; any input overrides. */
  focusBox(box: ShapeBox): void {
    this.camera.fitView(
      { x: box.x - 60, y: box.y - 60, w: box.w + 120, h: box.h + 120 },
      this.w,
      this.h,
      80
    );
    this.dirty = true;
  }

  fitContent(): void {
    let box: ShapeBox | null = null;
    for (const v of this.views.values()) {
      const b = this.spatialBox(v);
      box = box
        ? {
            x: Math.min(box.x, b.x),
            y: Math.min(box.y, b.y),
            w: Math.max(box.x + box.w, b.x + b.w) - Math.min(box.x, b.x),
            h: Math.max(box.y + box.h, b.y + b.h) - Math.min(box.y, b.y),
          }
        : { ...b };
    }
    const target = box ?? { x: -600, y: -400, w: 1200, h: 800 };
    this.camera.fitView(
      { x: target.x - 60, y: target.y - 60, w: target.w + 120, h: target.h + 120 },
      this.w,
      this.h,
      80
    );
    this.dirty = true;
  }

  /** Open a comment thread popup (pin click, new pin, Enter on a pin). */
  openComment(id: string): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'comment') return;
    this.setSelection([id]);
    this.events.onComment?.(id);
    this.dirty = true;
  }

  /** Close the comment thread popup (the pin stays on the board). */
  closeComment(): void {
    this.events.onComment?.(null);
  }

  /**
   * Card flip (squash-stretch) + dice shuffle. Change detection lives in
   * the shape observer; this just plays and drives frames while alive.
   */
  private paintShapeFx(
    ctx: CanvasRenderingContext2D,
    v: ShapeView,
    textColor: string,
    paperBg: string,
    hideText: boolean,
    hideCell: { row: number; col: number } | undefined,
    mediaLod?: MediaPaintLod
  ): void {
    const now = this.frameNow;
    const draw = (view: ShapeView): void => drawShape(ctx, view, textColor, paperBg, hideText, hideCell, false, mediaLod);
    if (this.reduceMotion) {
      this.flipAnims.delete(v.id);
      this.dieAnims.delete(v.id);
      draw(v);
      return;
    }
    const flipStart = v.type === 'flashcard' ? this.flipAnims.get(v.id) : undefined;
    if (flipStart !== undefined) {
      const t = (now - flipStart) / FLIP_MS;
      if (t >= 1 || now < flipStart) {
        this.flipAnims.delete(v.id);
        draw(v);
        return;
      }
      const sx = Math.max(0.03, Math.abs(Math.cos(t * Math.PI)));
      const cx = v.x + v.w / 2;
      ctx.save();
      ctx.translate(cx, 0);
      ctx.scale(sx, 1);
      ctx.translate(-cx, 0);
      draw(v);
      ctx.restore();
      this.peersAnimating = true;
      this.dirty = true;
      return;
    }
    const dieStart = v.type === 'die' ? this.dieAnims.get(v.id) : undefined;
    if (dieStart !== undefined) {
      const t = (now - dieStart) / DIE_MS;
      if (t >= 1 || now < dieStart) {
        this.dieAnims.delete(v.id);
        draw(v);
        return;
      }
      const sides = v.sides ?? 6;
      const fake = 1 + (Math.floor(now / 80) % sides);
      draw({ ...v, dieValue: fake });
      this.peersAnimating = true;
      this.dirty = true;
      return;
    }
    draw(v);
  }

  openTextEditor(id: string): void {
    const v = this.views.get(id);
    if (!v || v.locked || v.type === 'pen' || v.type === 'arrow' || v.type === 'image' || v.type === 'video' || v.type === 'audio' || v.type === 'doc' || v.type === 'graph' || v.type === 'calculator' || v.type === 'die' || v.type === 'star' || v.type === 'pentagon' || v.type === 'octagon' || v.type === 'cross' || v.type === 'comment') return;
    // Tables edit one cell at a time — route to the cell editor.
    if (v.type === 'table') {
      const a = this.tableActive.get(id) ?? { r: 0, c: 0 };
      this.openTableCellEditor(id, a.r, a.c);
      return;
    }
    // ponytail: replacing the open editor (e.g. dblclick another sticky while
    // typing) must commit the current text first — otherwise the new target
    // overwrites the overlay content and typed text is lost without a commit.
    if (this.editing && this.editId !== id) this.events.onRequestCommitText?.();
    const centered = v.type === 'rect' || v.type === 'ellipse' || v.type === 'diamond' || v.type === 'triangle' || v.type === 'parallelogram' || v.type === 'hexagon' || v.type === 'cylinder' || v.type === 'terminator' || v.type === 'subroutine' || v.type === 'display' || v.type === 'frame';
    let color: string;
    if (v.type === 'sticky') {
      color = v.textColor ?? '#3a2f00';
    } else {
      // ponytail: stored color never mutates — TextOverlay will displayInk per viewer paper
      color = v.textColor ?? themeFor(store.viewPaperBg()).text;
    }
    const tl = localToWorld(v, 0, 0);
    this.editing = true;
    this.editId = id;
    this.editPageId = store.currentPageId();
    this.events.onEditText?.({
      id,
      x: tl.x,
      y: tl.y,
      w: v.w,
      h: v.type === 'frame' ? frameHeaderHeight(v.h) : v.h,
      text: v.type === 'frame' ? frameTitleLine(v.text) : v.type === 'flashcard' ? flashcardSideText(v) : (v.text ?? ''),
      richHtml: v.type === 'frame' || v.type === 'flashcard' ? undefined : v.richHtml,
      fontSize: v.fontSize ?? defaultFontSizeFor(v.type),
      color,
      type: v.type,
      centered,
      bold: !!v.bold,
      italic: !!v.italic,
      underline: !!v.underline,
      strike: !!v.strike,
      textAlign: v.textAlign ?? (v.type === 'frame' ? 'left' : centered ? 'center' : 'left'),
      highlight: !!v.highlight,
      rotation: shapeRotation(v),
    });
  }

  /** Open the text overlay over a single table cell (plain text). */
  openTableCellEditor(id: string, row: number, col: number): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return;
    // ponytail: same-table cell switch must commit the current cell first —
    // the editId guard below only fires across shapes, so check the cell too.
    if (this.editing && this.editId !== id) this.events.onRequestCommitText?.();
    else if (this.editing && this.editId === id) {
      const cur = this.tableActive.get(id);
      if (!cur || cur.r !== row || cur.c !== col) this.events.onRequestCommitText?.();
    }
    const grid = tableGrid(v);
    const r = Math.min(grid.rows - 1, Math.max(0, row));
    const c = Math.min(grid.cols - 1, Math.max(0, col));
    this.tableActive.set(id, { r, c });
    const rect = tableCellRect(v, r, c);
    const localX = rect.x - v.x;
    const localY = rect.y - v.y;
    const tl = localToWorld(v, localX, localY);
    const size = v.fontSize ?? TABLE_FONT;
    // ponytail: the overlay sits on the cell fill, not the board — contrast against it
    const paper = store.viewPaperBg();
    const base = v.textColor ?? themeFor(paper).text;
    const color = hasFill(v.fill) ? readableTextOn(base, v.fill) : base;
    const style = tableCellStyle(v, r, grid.header);
    this.editing = true;
    this.editId = id;
    this.editPageId = store.currentPageId();
    this.events.onEditText?.({
      id,
      x: tl.x,
      y: tl.y,
      w: rect.w,
      h: rect.h,
      text: grid.cells[r * grid.cols + c] ?? '',
      fontSize: size,
      color,
      type: 'table',
      centered: false,
      bold: style.bold,
      italic: style.italic,
      underline: style.underline,
      strike: style.strike,
      textAlign: style.textAlign,
      highlight: false,
      tableCell: { row: r, col: c },
      rotation: shapeRotation(v),
    });
  }

  /** Spreadsheet nav: Enter commits and moves down, Tab commits and moves right. */
  advanceTableCell(id: string, row: number, col: number, dir: 'down' | 'right'): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table') return;
    const grid = tableGrid(v);
    let r = row;
    let c = col;
    if (dir === 'down') r = (r + 1) % grid.rows;
    else {
      c += 1;
      if (c >= grid.cols) {
        c = 0;
        r = (r + 1) % grid.rows;
      }
    }
    this.openTableCellEditor(id, r, c);
  }

  /** Write overlay text into one cell (plain text, no rich markup). */
  commitTableCell(id: string, row: number, col: number, text: string): void {
    this.editing = false;
    this.editId = null;
    this.editPageId = null;
    const v = this.views.get(id);
    if (!v || v.type !== 'table') return;
    const grid = tableGrid(v);
    const r = Math.min(grid.rows - 1, Math.max(0, row));
    const c = Math.min(grid.cols - 1, Math.max(0, col));
    const cells = [...grid.cells];
    cells[r * grid.cols + c] = text.replace(/\n+$/, '');
    store.patchShape(id, { cols: grid.cols, rows: grid.rows, cells });
    this.dirty = true;
  }

  /** Active cell for row/col ops (clamped to the live grid). */
  tableActiveCell(id: string): { r: number; c: number } {
    const v = this.views.get(id);
    const grid = v && v.type === 'table' ? tableGrid(v) : { rows: 1, cols: 1 };
    const a = this.tableActive.get(id) ?? { r: grid.rows - 1, c: grid.cols - 1 };
    return {
      r: Math.min(grid.rows - 1, Math.max(0, a.r)),
      c: Math.min(grid.cols - 1, Math.max(0, a.c)),
    };
  }

  /** Remap glued riders through a table's old→new local frame, then patch the table. */
  private patchTableStructure(
    id: string,
    tablePatch: Partial<ShapeView>,
    mapLocal: (lx: number, ly: number) => { x: number; y: number }
  ): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table') return;
    const orig = { x: v.x, y: v.y, w: v.w, h: v.h, rotation: v.rotation };
    const next = {
      x: tablePatch.x ?? v.x,
      y: tablePatch.y ?? v.y,
      w: tablePatch.w ?? v.w,
      h: tablePatch.h ?? v.h,
      rotation: v.rotation,
    };
    const batch: Array<[string, Partial<ShapeView>]> = [[id, tablePatch]];
    const moved = new Set<string>([id]);
    for (const rid of this.ridersOfHosts([id])) {
      const rv = this.views.get(rid);
      if (!rv || rv.locked) continue;
      const mapped = mapShapeThroughLocalMap(rv, orig, next, mapLocal, 1);
      if (!mapped) continue;
      batch.push([rid, mapped]);
      moved.add(rid);
    }
    store.patchShapes(batch);
    this.updateConnectedArrows(moved);
    this.dirty = true;
  }

  /** Insert a row: the table grows by one donor-height row (no cell shrinking). */
  tableInsertRow(id: string, at?: number): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return;
    const grid = tableGrid(v);
    if (grid.rows >= 64) return;
    const row = Math.min(grid.rows, Math.max(0, at ?? Math.min(grid.rows, this.tableActiveCell(id).r + 1)));
    const donor = Math.min(row, grid.rows - 1);
    const donorH = grid.rowH[donor] * v.h;
    const cells = [...grid.cells];
    for (let i = 0; i < grid.cols; i++) cells.splice(row * grid.cols + i, 0, '');
    const abs = grid.rowH.map((f) => f * v.h);
    abs.splice(row, 0, donorH);
    const total = v.h + donorH;
    this.tableActive.set(id, { r: row, c: this.tableActiveCell(id).c });
    this.patchTableStructure(id, { rows: grid.rows + 1, cells, rowH: abs.map((a) => a / total), h: total }, (lx, ly) => {
      const idx = tableAxisIndex(grid.rowH, v.h ? ly / v.h : 0);
      return { x: lx, y: idx >= row ? ly + donorH : ly };
    });
  }

  /** Insert a column: the table grows by one donor-width column. */
  tableInsertCol(id: string, at?: number): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return;
    const grid = tableGrid(v);
    if (grid.cols >= 24) return;
    const col = Math.min(grid.cols, Math.max(0, at ?? Math.min(grid.cols, this.tableActiveCell(id).c + 1)));
    const donor = Math.min(col, grid.cols - 1);
    const donorW = grid.colW[donor] * v.w;
    const cells: string[] = [];
    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.cols; c++) cells.push(grid.cells[r * grid.cols + c] ?? '');
      cells.splice(r * (grid.cols + 1) + col, 0, '');
    }
    const abs = grid.colW.map((f) => f * v.w);
    abs.splice(col, 0, donorW);
    const total = v.w + donorW;
    this.tableActive.set(id, { r: this.tableActiveCell(id).r, c: col });
    this.patchTableStructure(id, { cols: grid.cols + 1, cells, colW: abs.map((a) => a / total), w: total }, (lx, ly) => {
      const idx = tableAxisIndex(grid.colW, v.w ? lx / v.w : 0);
      return { x: idx >= col ? lx + donorW : lx, y: ly };
    });
  }

  /** Delete a row: the table shrinks by the removed height. */
  tableRemoveRow(id: string, at?: number): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return;
    const grid = tableGrid(v);
    if (grid.rows <= 1) return;
    const row = Math.min(grid.rows - 1, Math.max(0, at ?? this.tableActiveCell(id).r));
    const removedH = grid.rowH[row] * v.h;
    const cells = grid.cells.filter((_, i) => Math.floor(i / grid.cols) !== row);
    const total = Math.max(1, v.h - removedH);
    const fracs = grid.rowH
      .filter((_, i) => i !== row)
      .map((f) => (f * v.h) / total);
    this.tableActive.set(id, { r: Math.min(row, grid.rows - 2), c: this.tableActiveCell(id).c });
    this.patchTableStructure(id, { rows: grid.rows - 1, cells, rowH: fracs, h: total }, (lx, ly) => {
      const idx = tableAxisIndex(grid.rowH, v.h ? ly / v.h : 0);
      return { x: lx, y: idx > row ? ly - removedH : ly };
    });
  }

  /** Delete a column: the table shrinks by the removed width. */
  tableRemoveCol(id: string, at?: number): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return;
    const grid = tableGrid(v);
    if (grid.cols <= 1) return;
    const col = Math.min(grid.cols - 1, Math.max(0, at ?? this.tableActiveCell(id).c));
    const removedW = grid.colW[col] * v.w;
    const cells = grid.cells.filter((_, i) => i % grid.cols !== col);
    const total = Math.max(1, v.w - removedW);
    const fracs = grid.colW
      .filter((_, i) => i !== col)
      .map((f) => (f * v.w) / total);
    this.tableActive.set(id, { r: this.tableActiveCell(id).r, c: Math.min(col, grid.cols - 2) });
    this.patchTableStructure(id, { cols: grid.cols - 1, cells, colW: fracs, w: total }, (lx, ly) => {
      const idx = tableAxisIndex(grid.colW, v.w ? lx / v.w : 0);
      return { x: idx > col ? lx - removedW : lx, y: ly };
    });
  }

  tableToggleHeader(id: string): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return;
    store.patchShape(id, { header: tableGrid(v).header ? false : true });
    this.dirty = true;
  }

  /** [+]/[−] pills around the single selected table (push/pop row / column at the end). Local frame. */
  private tablePlusPills(
    v: ShapeView
  ): Array<{ kind: 'row' | 'col' | 'delRow' | 'delCol'; lx: number; ly: number; r: number }> {
    const s = 1 / this.camera.zoom;
    const out = TABLE_PILL_OUT * s;
    const split = TABLE_PILL_SPLIT * s;
    const r = TABLE_PILL_R * s;
    return [
      { kind: 'col', lx: v.w + out, ly: v.h / 2 - split, r },
      { kind: 'delCol', lx: v.w + out, ly: v.h / 2 + split, r },
      { kind: 'row', lx: v.w / 2 - split, ly: v.h + out, r },
      { kind: 'delRow', lx: v.w / 2 + split, ly: v.h + out, r },
    ];
  }

  /** Hit the selected table's [+]/[−] chrome (add must not share a disk with the east port). */
  hitTablePlus(wx: number, wy: number): { id: string; kind: 'row' | 'col' | 'delRow' | 'delCol' } | null {
    if (this.active !== 'select' || this.override) return null;
    if (this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return null;
    const slop = 4 / this.camera.zoom;
    for (const p of this.tablePlusPills(v)) {
      const world = localToWorld(v, p.lx, p.ly);
      if (Math.hypot(wx - world.x, wy - world.y) <= p.r + slop) return { id, kind: p.kind };
    }
    return null;
  }

  /** Interior grid divider under the pointer (single selected table): { divider index }. */
  hitTableDivider(
    wx: number,
    wy: number
  ): { shapeId: string; kind: 'col' | 'row'; index: number } | null {
    if (this.editing || this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return null;
    const g = tableGrid(v);
    const p = worldToLocal(v, wx, wy);
    const slop = 6 / this.camera.zoom;
    if (p.y < -slop || p.y > v.h + slop || p.x < -slop || p.x > v.w + slop) return null;
    let acc = 0;
    for (let i = 1; i < g.cols; i++) {
      acc += g.colW[i - 1]!;
      if (Math.abs(p.x - acc * v.w) <= slop) return { shapeId: id, kind: 'col', index: i };
    }
    acc = 0;
    for (let i = 1; i < g.rows; i++) {
      acc += g.rowH[i - 1]!;
      if (Math.abs(p.y - acc * v.h) <= slop) return { shapeId: id, kind: 'row', index: i };
    }
    return null;
  }

  /**
   * Outer border of the single selected table (drag resizes the edge row/column;
   * the center dots keep whole-table resize since handles hit-test first).
   */
  hitTableEdge(wx: number, wy: number): { shapeId: string; edge: 'n' | 's' | 'w' | 'e' } | null {
    if (this.editing || this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    const v = this.views.get(id);
    if (!v || v.type !== 'table' || v.locked) return null;
    const p = worldToLocal(v, wx, wy);
    const slop = 6 / this.camera.zoom;
    if (p.x < -slop || p.x > v.w + slop || p.y < -slop || p.y > v.h + slop) return null;
    const onW = Math.abs(p.x) <= slop;
    const onE = Math.abs(p.x - v.w) <= slop;
    const onN = Math.abs(p.y) <= slop;
    const onS = Math.abs(p.y - v.h) <= slop;
    // vertical edges win the corner overlap (deterministic); dots cover true corners first.
    if (onE) return { shapeId: id, edge: 'e' };
    if (onW) return { shapeId: id, edge: 'w' };
    if (onS) return { shapeId: id, edge: 's' };
    if (onN) return { shapeId: id, edge: 'n' };
    return null;
  }

  openTextEditorAt(x: number, y: number, fontSize: number, color: string): void {
    // ponytail: never mutate stored color — editor shows displayInk via TextOverlay
    const editorColor = color;
    // Document mode: new text starts fully on the sheet, not hanging past it.
    if (this.docMode && this.docClip) {
      const c = this.docClip;
      const w = Math.min(TEXT_TOOL_WRAP_W, c.w);
      x = Math.min(Math.max(x, c.x), c.x + c.w - w);
      y = Math.min(Math.max(y, c.y), c.y + c.h);
    }
    // ponytail: same replace-guard as openTextEditor — commit current text first.
    if (this.editing) this.events.onRequestCommitText?.();
    const fmt = settings.text;
    this.editing = true;
    this.editId = null;
    this.editPageId = store.currentPageId();
    this.events.onEditText?.({
      id: null,
      x,
      y,
      w: TEXT_TOOL_WRAP_W,
      h: 30,
      text: '',
      fontSize,
      color: editorColor,
      type: 'text',
      centered: false,
      bold: fmt.bold,
      italic: fmt.italic,
      underline: fmt.underline,
      strike: fmt.strike,
      textAlign: fmt.align,
      highlight: fmt.highlight,
    });
  }

  cancelTextEdit(): void {
    const id = this.editId;
    this.editing = false;
    this.editId = null;
    this.editPageId = null;
    if (id) this.remeasureTextShapes([id]);
  }

  openGraphEditor(id: string): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'graph' || v.locked) return;
    this.editing = true;
    this.graphEditId = id;
    this.graphEditOrig = v.expr ?? 'sin(x)';
    store.beginGesture();
    const bottomLeft = localToWorld(v, 0, v.h);
    this.events.onEditGraph?.({
      id,
      x: bottomLeft.x,
      y: bottomLeft.y,
      w: v.w,
      h: v.h,
      expr: v.expr ?? 'sin(x)',
    });
  }

  /** Write the locally previewed formula into the doc (export / clone / copy). */
  commitOpenGraphEditor(): boolean {
    const id = this.graphEditId;
    if (!id) return false;
    const live = this.views.get(id);
    this.commitGraph(id, live?.expr ?? this.graphEditOrig);
    this.events.onEditGraph?.(null);
    return true;
  }

  commitGraph(id: string, expr: string): void {
    if (this.graphEditId !== id) return;
    const live = this.views.get(id);
    this.editing = false;
    this.graphEditId = null;
    this.graphEditOrig = '';
    if (live && !live.locked) {
      store.patchShape(id, { expr: expr.trim() || 'sin(x)' });
    }
    store.endGesture();
    this.dirty = true;
  }

  commitGraphPreview(id: string, expr: string): void {
    if (this.graphEditId !== id) return;
    const live = this.views.get(id);
    if (!live || live.locked) return;
    // Local paint only — a doc write would be undoable and would leak a cancelled
    // formula back in on Ctrl+Z. Remotes see the curve on commit.
    this.views.set(id, { ...live, expr: expr.trim() || 'sin(x)' });
    this.dirty = true;
  }

  cancelGraphEditor(): void {
    if (this.graphEditId) {
      const live = this.views.get(this.graphEditId);
      if (live) this.views.set(this.graphEditId, { ...live, expr: this.graphEditOrig || 'sin(x)' });
    }
    this.graphEditId = null;
    this.graphEditOrig = '';
    this.editing = false;
    store.endGesture();
    this.dirty = true;
  }

  openCalculator(id: string): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'calculator' || v.locked) return;
    if (this.graphEditId) this.cancelGraphEditor();
    if (this.editId) this.events.onRequestCommitText?.();
    if (this.calcEditId && this.calcEditId !== id) this.closeCalculator();
    this.editing = true;
    this.calcEditId = id;
    // Select + select-tool so resize/rotate handles are available under the
    // on-object keypad (matches “board object” geometry, not a modal dialog).
    this.setSelection([id]);
    if (this.active !== 'select' && this.active !== 'pan' && this.active !== 'lasso') {
      this.setTool('select');
    }
    store.beginGesture();
    publishFocus(id);
    this.emitCalculatorTarget(v);
    this.dirty = true;
  }

  private emitCalculatorTarget(v: ShapeView): void {
    this.events.onEditCalculator?.({
      id: v.id,
      x: v.x,
      y: v.y,
      w: v.w,
      h: v.h,
      fill: v.fill,
      stroke: v.stroke,
      strokeWidth: v.strokeWidth,
      rotation: shapeRotation(v) || undefined,
    });
  }

  /** True when the only open editor is the on-object calculator keypad. */
  private calcGeometryInteractive(): boolean {
    return Boolean(this.calcEditId && !this.editId && !this.graphEditId);
  }

  /** Keep overlay geometry in sync when the shape is moved/resized while open. */
  refreshCalculatorTarget(): void {
    if (!this.calcEditId) return;
    const v = this.views.get(this.calcEditId);
    if (!v || v.type !== 'calculator') {
      this.closeCalculator();
      return;
    }
    this.emitCalculatorTarget(v);
  }

  patchCalculator(id: string, patch: Partial<ShapeView>): void {
    if (this.calcEditId !== id) return;
    const live = this.views.get(id);
    if (!live || live.locked) return;
    store.patchShape(id, patch);
    this.dirty = true;
  }

  closeCalculator(): void {
    if (!this.calcEditId) return;
    this.calcEditId = null;
    this.editing = false;
    store.endGesture();
    publishFocus(null);
    this.events.onEditCalculator?.(null);
    this.dirty = true;
  }

  stampCalculatorResult(id: string, as: 'result' | 'expression'): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'calculator' || v.locked) return;
    const display = (v.calcDisplay ?? '0').trim() || '0';
    const expr = (v.calcExpr ?? '').trim();
    const text =
      as === 'expression' && expr ? `${expr} = ${display}` : display;
    const gap = 24 / this.camera.zoom;
    // End the keypad session first so stamp is its own undo item and text
    // edit does not stack under a live calcEditId / dual overlay.
    if (this.calcEditId === id) this.closeCalculator();
    if (as === 'result') {
      const w = 160;
      const h = 100;
      const sid = store.addShape({
        type: 'sticky',
        x: v.x + v.w + gap,
        y: v.y,
        w,
        h,
        fill: COLORS.sticky,
        stroke: COLORS.stickyStroke,
        strokeWidth: 2,
        text,
        textColor: '#3a2f00',
        fontSize: defaultFontSizeFor('sticky'),
      });
      this.setSelection([sid]);
      this.setTool('select');
      this.openTextEditor(sid);
      this.events.onToast?.(t(readLocale(), 'calcStampResult'));
      return;
    }
    const fontSize = settings.text.size;
    const measured = this.measureTextWrapped(text, fontSize, TEXT_TOOL_WRAP_W, {
      bold: settings.text.bold,
      italic: settings.text.italic,
    });
    const tid = store.addShape({
      type: 'text',
      x: v.x,
      y: v.y + v.h + gap,
      w: measured.w,
      h: measured.h,
      fill: 'transparent',
      stroke: 'transparent',
      strokeWidth: 0,
      text,
      fontSize,
      textColor: settings.text.color,
      bold: settings.text.bold,
      italic: settings.text.italic,
      underline: settings.text.underline,
      strike: settings.text.strike,
      textAlign: settings.text.align,
      highlight: settings.text.highlight,
    });
    this.setSelection([tid]);
    this.setTool('select');
    this.events.onToast?.(t(readLocale(), 'calcStampExpr'));
  }

  copyCalculatorDisplay(id: string): void {
    const v = this.views.get(id);
    if (!v || v.type !== 'calculator') return;
    const text = (v.calcDisplay ?? '0').trim() || '0';
    void navigator.clipboard?.writeText(text).then(
      () => this.events.onToast?.(t(readLocale(), 'calcCopied')),
      () => this.events.onToast?.(t(readLocale(), 'calcCopyFailed'))
    );
  }

  commitText(id: string | null, text: string, target: EditTarget, richHtml?: string): void {
    if (target.tableCell && id) {
      this.commitTableCell(id, target.tableCell.row, target.tableCell.col, text);
      return;
    }
    this.editing = false;
    this.editId = null;
    const pageId = this.editPageId;
    this.editPageId = null;
    // ponytail: stored color never mutates — display adapts per viewer paper
    const color = target.color;
    const baseStyle = {
      bold: target.bold,
      italic: target.italic,
      underline: target.underline,
      strike: target.strike,
      highlight: target.highlight,
      color: color,
    };
    const cleanHtml = richHtml ? sanitizeRichHtml(richHtml) : undefined;
    const spans = cleanHtml ? htmlToSpans(cleanHtml) : parseStoredRich(text, undefined, baseStyle);
    const plain = spansToPlain(spans).replace(/\n+$/, '');
    const storeRich =
      cleanHtml && htmlStoresRichMarkup(cleanHtml, spans, baseStyle) ? cleanHtml : undefined;
    if (id === null) {
      const trimmed = plain.trim();
      if (!trimmed) return;
      const newId = store.addShape({
        type: 'text',
        x: target.x,
        y: target.y,
        w: 0,
        h: 0,
        fill: 'transparent',
        stroke: 'transparent',
        strokeWidth: 0,
        text: trimmed,
        richHtml: storeRich,
        fontSize: target.fontSize,
        textColor: color,
        bold: target.bold || undefined,
        italic: target.italic || undefined,
        underline: target.underline || undefined,
        strike: target.strike || undefined,
        textAlign: target.textAlign !== 'left' ? target.textAlign : undefined,
        highlight: target.highlight || undefined,
      }, pageId ?? undefined);
      const fontSize = target.fontSize ?? TEXT_FONT;
      const wrapW = Math.max(target.w || TEXT_TOOL_WRAP_W, fontSize * 2);
      const size = this.measureTextWrapped(trimmed, fontSize, wrapW, measureStyleFromSpans(spans, target));
      store.patchShape(newId, { w: size.w, h: size.h });
      this.setSelection([]);
    } else {
      const v = this.views.get(id);
      if (!v) return;
      if (v.type === 'flashcard') {
        // Plain sides only; the card keeps its box and overflow clips.
        // Empty side is fine — the Q/A tag still shows.
        store.patchShape(id, v.flipped === true ? { textBack: plain } : { text: plain });
        if (target.fontSize !== undefined) store.patchShape(id, { fontSize: target.fontSize });
        this.dirty = true;
        return;
      }
      if (!plain.trim() && v.type === 'text') {
        store.removeShapes([id]);
        this.setSelection([]);
        return;
      }
      const patch: Partial<ShapeView> = {
        text: v.type === 'frame' ? frameTitleLine(plain) : plain,
        richHtml: v.type === 'frame' ? '' : storeRich ?? '',
        // ponytail: persist the size the overlay edited with — shapes created
        // before fontSize existed (or imported) would otherwise drift from it.
        ...(target.fontSize !== undefined ? { fontSize: target.fontSize } : {}),
        textColor: color,
        bold: target.bold,
        italic: target.italic,
        underline: target.underline,
        strike: target.strike,
        textAlign: target.textAlign,
        highlight: target.highlight,
      };
      if (v.type === 'text') {
        // keep the user's frame width; recompute height from wrapped lines.
        // Keyboard B/I/U updates the HTML without flipping target.bold — wrap
        // from the rich spans so fully bolded text is not measured as regular.
        const fontSize = target.fontSize ?? v.fontSize ?? TEXT_FONT;
        const measure = measureStyleFromSpans(spans, target);
        const size = this.measureTextWrapped(
          plain,
          fontSize,
          Math.max(v.w, fontSize * 2),
          { bold: measure.bold, italic: measure.italic }
        );
        patch.w = Math.max(v.w, size.w);
        patch.h = size.h;
      }
      store.patchShape(id, patch);
    }
    this.dirty = true;
  }

  measureText(
    text: string,
    fontSize: number,
    fmt: { bold?: boolean; italic?: boolean } = {}
  ): { w: number; h: number } {
    this.ctx.font = boardFont(fontSize, fmt);
    const lines = text.split('\n');
    let maxW = 0;
    for (const line of lines) {
      maxW = Math.max(maxW, measureMixedLine(this.ctx, line, fontSize));
    }
    return { w: maxW + 4, h: lines.length * fontSize * TEXT_LINE_HEIGHT };
  }

  /** Height of `text` when wrapped to `maxW`, plus the widest wrapped line. */
  measureTextWrapped(
    text: string,
    fontSize: number,
    maxW: number,
    fmt: { bold?: boolean; italic?: boolean } = {}
  ): { w: number; h: number } {
    this.ctx.font = boardFont(fontSize, fmt);
    const measure = (s: string) => measureMixedLine(this.ctx, s, fontSize);
    const lines = wrapLinesByWidth(text, maxW, measure);
    let w = 0;
    for (const line of lines) w = Math.max(w, measure(line));
    return { w: w + 4, h: Math.max(1, lines.length) * fontSize * TEXT_LINE_HEIGHT };
  }

  /** Reflow bounds after font / wrap changes on existing text shapes. */
  remeasureTextShapes(ids: string[], recordUndo = true): void {
    const patches: Array<[string, Partial<ShapeView>]> = [];
    for (const id of ids) {
      const v = this.views.get(id);
      if (!v || v.type !== 'text') continue;
      const fontSize = v.fontSize ?? TEXT_FONT;
      const spans = parseStoredRich(v.text ?? '', v.richHtml, {
        bold: v.bold,
        italic: v.italic,
        underline: v.underline,
        strike: v.strike,
        highlight: v.highlight,
        color: v.textColor,
      });
      const measure = measureStyleFromSpans(spans, v);
      const size = this.measureTextWrapped(v.text ?? '', fontSize, Math.max(v.w, fontSize * 2), {
        bold: measure.bold,
        italic: measure.italic,
      });
      const nextW = Math.max(v.w, size.w);
      const nextH = size.h;
      if (Math.abs(nextW - v.w) < 0.51 && Math.abs(nextH - v.h) < 0.51) continue;
      patches.push([id, { w: nextW, h: nextH }]);
    }
    if (patches.length) {
      if (recordUndo) store.patchShapes(patches);
      else store.patchShapesUntracked(patches);
    }
    this.dirty = true;
  }

  /** After undo/redo: reflow text to the restored font without adding another undo step. */
  remeasureAfterHistory(): void {
    this.remeasureTextShapes([...this.views.keys()], false);
  }

  /** World point under a client (viewport) coordinate — used by App file drops. */
  worldAtClient(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return this.clipDocPoint(
      this.camera.screenToWorld(clientX - rect.left, clientY - rect.top, this.w / 2, this.h / 2)
    );
  }

  private onMeta = (): void => {
    this.dirty = true;
  };

  private onOrder = (): void => {
    this.orderIndexDirty = true;
    this.dirty = true;
  };

  private ensureOrderIndex(): void {
    if (!this.orderIndexDirty) return;
    this.orderIndex.clear();
    const ord = store.order;
    for (let i = 0; i < ord.length; i++) {
      this.orderIndex.set(ord.get(i), i);
    }
    this.orderIndexDirty = false;
  }

  /** Photo/PDF/frame/table riders for hosts; photo notes only when above in z-order. */
  private ridersOfHosts(hostIds: Set<string> | string[]): string[] {
    this.ensureOrderIndex();
    return hostRiderIds([...this.views.values()], hostIds, this.orderIndex);
  }

  private onStore = (ev: Y.YMapEvent<Y.Map<unknown>>): void => {
    if (this.docMode) this.docClipStale = true;
    const deleted: string[] = [];
    const fx = !this.orbitFxMuted && this.orbitFxOn();
    let sparks = 0;
    ev.changes.keys.forEach((change, key) => {
      if (change.action === 'delete') {
        const gone = this.views.get(key);
        // Deleting a player shape silences it (the cached element outlives
        // the shape); scheduled shared starts die with it too.
        if (gone && (gone.type === 'audio' || gone.type === 'video')) {
          this.cancelPendingMedia(key);
          try {
            this.mediaElement(gone)?.pause();
          } catch {
            /* ignore */
          }
        }
        if (fx && gone) this.orbitFx.burnUp(gone, this.camera.zoom);
        this.detachShape(key);
        this.views.delete(key);
        this.grid.remove(key);
        if (this.selection.delete(key)) this.events.onSelection?.([...this.selection]);
        deleted.push(key);
      } else if (store.isOnActivePage(key)) {
        const m = store.board.get(key);
        if (m) {
          // Updates are already handled by the per-shape observer from
          // attachShape (same transaction) — re-reading here did every
          // patch twice. Only adds / re-attaches go through the full path.
          const obs = this.shapeObs.get(key);
          if (change.action === 'update' && obs && obs.m === m && this.views.has(key)) return;
          const v = this.migrateLegacyAudio(key, { ...store.readShape(m), id: key });
          this.views.set(key, v);
          this.grid.upsert(key, this.spatialBox(v));
          this.attachShape(key, m);
          // Local creations only (not sync / load); pen ink already sprinkles.
          if (fx && change.action === 'add' && ev.transaction.local && v.type !== 'pen' && sparks++ < 8) {
            this.orbitFx.spark(v, this.camera.zoom);
          }
        }
      }
    });
    if (deleted.length) {
      const gone = new Set(deleted);
      const toDelete: string[] = [];
      const seen = new Set<string>();
      for (const g of gone) {
        const set = this.arrowsByHost.get(g);
        if (!set) continue;
        for (const aid of set) {
          if (seen.has(aid)) continue;
          seen.add(aid);
          const av = this.views.get(aid);
          if (av && av.type === 'arrow' && ((av.fromId && gone.has(av.fromId)) || (av.toId && gone.has(av.toId)))) {
            toDelete.push(aid);
          }
        }
      }
      if (toDelete.length) store.removeShapes(toDelete);
    }
    this.dirty = true;
  };

  private shapeObs = new Map<string, { un: () => void; m: Y.Map<unknown> }>();
  /**
   * Host → connected-arrow index: drags, deletes and re-glues must touch
   * only arrows glued to moved hosts, not scan every view per pointermove.
   * Maintained in lockstep with views (attach/detach/live patch/reset).
   */
  private arrowsByHost = new Map<string, Set<string>>();
  private arrowHosts = new Map<string, [string, string]>();

  /** Geometry-only keys — updating these must not poke React selection (StyleBar). */
  private static readonly GEOM_KEYS = new Set([
    'x',
    'y',
    'w',
    'h',
    'points',
    'pressures',
    'rotation',
    'groupId',
    'fromId',
    'fromPort',
    'toId',
    'toPort',
  ]);

  private attachShape(key: string, m: Y.Map<unknown>): void {
    // Views are set by the caller before attaching; keep the arrow index in
    // step even on the same-map early return below (hosts may have changed).
    // Fresh attaches re-index after observing: detachShape wipes the entry.
    const existing = this.shapeObs.get(key);
    if (existing && existing.m === m) {
      this.indexArrow(key, this.views.get(key));
      return;
    }
    this.detachShape(key);
    const cb = (ev: Y.YMapEvent<unknown>) => {
      const old = this.views.get(key);
      // Move fast path: drags patch only x/y at pointer rate — patch the
      // cached view in place instead of re-reading (and copying) the whole
      // shape, points arrays included, on every flush.
      const changed = ev?.keysChanged;
      if (old && changed && changed.size > 0) {
        let moveOnly = true;
        changed.forEach((k) => {
          if (k !== 'x' && k !== 'y') moveOnly = false;
        });
        if (moveOnly) {
          const nx = m.get('x');
          const ny = m.get('y');
          if (typeof nx === 'number') old.x = nx;
          if (typeof ny === 'number') old.y = ny;
          this.grid.upsert(key, this.spatialBox(old));
          this.followMediaState(key, old);
          this.dirty = true;
          return;
        }
      }
      const v = this.migrateLegacyAudio(key, { ...store.readShape(m), id: key });
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      // Card flip / dice roll: (re)start the local animation on any change,
      // local or synced — peers see the same flourish.
      if (old && v.type === 'flashcard' && (old.flipped ?? false) !== (v.flipped ?? false)) {
        this.flipAnims.set(key, nowMs);
      }
      if (old && v.type === 'die' && old.dieValue !== v.dieValue && v.dieValue !== undefined) {
        this.dieAnims.set(key, nowMs);
      }
      this.views.set(key, v);
      this.grid.upsert(key, this.spatialBox(v));
      this.followMediaState(key, v);
      this.indexArrow(key, v);
      this.dirty = true;
      if (!this.selection.has(key)) return;
      let styleish = false;
      if (!changed || changed.size === 0) {
        styleish = true;
      } else {
        changed.forEach((k) => {
          if (!Engine.GEOM_KEYS.has(k)) styleish = true;
        });
      }
      if (styleish) this.events.onSelection?.([...this.selection]);
    };
    m.observe(cb);
    this.shapeObs.set(key, { un: () => m.unobserve(cb), m });
    this.indexArrow(key, this.views.get(key));
  }

  private detachShape(key: string): void {
    this.indexArrow(key, undefined);
    const existing = this.shapeObs.get(key);
    if (existing) {
      existing.un();
      this.shapeObs.delete(key);
    }
  }

  /** Keep the host→arrow index in step with views (exact: same membership). */
  private indexArrow(key: string, v: ShapeView | undefined): void {
    const prev = this.arrowHosts.get(key);
    if (prev) {
      for (const h of prev) {
        const s = this.arrowsByHost.get(h);
        if (s) {
          s.delete(key);
          if (!s.size) this.arrowsByHost.delete(h);
        }
      }
      this.arrowHosts.delete(key);
    }
    if (v && v.type === 'arrow' && v.fromId && v.toId) {
      this.arrowHosts.set(key, [v.fromId, v.toId]);
      for (const h of [v.fromId, v.toId]) {
        let s = this.arrowsByHost.get(h);
        if (!s) {
          s = new Set();
          this.arrowsByHost.set(h, s);
        }
        s.add(key);
      }
    }
  }

  /** Connected arrows glued to any of these hosts (deduped). */
  connectedArrowsOf(hostIds: Set<string>): ShapeView[] {
    const out: ShapeView[] = [];
    const seen = new Set<string>();
    for (const h of hostIds) {
      const set = this.arrowsByHost.get(h);
      if (!set) continue;
      for (const aid of set) {
        if (seen.has(aid)) continue;
        seen.add(aid);
        const av = this.views.get(aid);
        if (av && av.type === 'arrow' && av.fromId && av.toId) out.push(av);
      }
    }
    return out;
  }

  private resize = (): void => {
    const rect = this.canvas.getBoundingClientRect();
    this.w = rect.width;
    this.h = rect.height;
    // Restore real device pixel ratio. `dpr = 1` (perf shortcut from 2026-08-30)
    // undersampled the backing store and produced crunchy / “CD pixel” aliasing,
    // especially when zoomed far out where strokes fall to sub-CSS-pixel sizes.
    // Soft-cap at 3 so extreme DPR phones do not explode GPU memory.
    const raw = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.dpr = Math.max(1, Math.min(3, raw));
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    if (this.cursorCanvas) {
      this.cursorCanvas.width = Math.round(this.w * this.dpr);
      this.cursorCanvas.height = Math.round(this.h * this.dpr);
    }
    this.dirty = true;
  };

  private pointerInfo(e: PointerEvent | MouseEvent): PointerInfo {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    return {
      screen: { x: sx, y: sy },
      world: this.clipDocPoint(this.camera.screenToWorld(sx, sy, this.w / 2, this.h / 2)),
      shift: e.shiftKey,
      alt: (e as PointerEvent).altKey ?? (e as MouseEvent).altKey ?? false,
      pressure: 'pressure' in e ? (e as PointerEvent).pressure : undefined,
      pointerType: 'pointerType' in e ? (e as PointerEvent).pointerType : 'mouse',
    };
  }

  private hasPenPointer(): boolean {
    for (const p of this.pointers.values()) if (p.type === 'pen') return true;
    return false;
  }

  private clearStylusEraserOverride(): void {
    if (!this.stylusEraserOverride) return;
    this.stylusEraserOverride = false;
    if (this.override === 'eraser') this.override = null;
    this.setCursor(this.toolCursor());
  }

  private clearLongPress(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
    this.longPressOrigin = null;
  }

  private armLongPress(e: PointerEvent): void {
    this.clearLongPress();
    if (e.pointerType !== 'touch' || e.button !== 0) return;
    this.longPressFired = false;
    this.longPressOrigin = { x: e.clientX, y: e.clientY, clientX: e.clientX, clientY: e.clientY };
    this.longPressTimer = setTimeout(() => {
      this.longPressTimer = null;
      if (!this.longPressOrigin || this.pointers.size !== 1 || this.editing) return;
      this.longPressFired = true;
      this.suppressToolUp = true;
      this.abortConnecting();
      if (this.pointerDown) {
        this.cancelToolDrag();
        this.pointerDown = false;
        this.toolArmed = false;
      }
      this.openContextMenuAt(this.longPressOrigin.clientX, this.longPressOrigin.clientY);
      this.longPressOrigin = null;
      this.lastTap = null;
      this.dirty = true;
    }, 500);
  }

  private onPointerDown = (e: PointerEvent): void => {
    this.ensureStoreBound();
    const pType = e.pointerType || 'mouse';
    // Palm reject: ignore touch while a stylus contact is already active.
    if (pType === 'touch' && this.hasPenPointer()) {
      e.preventDefault();
      return;
    }
    // Stylus arrives while a non-pen contact is down — drop palm/finger contacts
    // so we do not cancel into pinch-zoom; abort the non-pen tool drag first.
    if (pType === 'pen' && this.pointers.size >= 1 && !this.hasPenPointer()) {
      this.clearLongPress();
      this.lastTap = null;
      this.abortConnecting();
      this.cancelToolDrag();
      this.pointerDown = false;
      this.toolArmed = false;
      this.pointers.clear();
      this.gesture = null;
    }
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: pType });
    if (this.pointers.size >= 2) {
      this.clearLongPress();
      this.lastTap = null;
      // Never pinch-cancel an active stylus stroke (belt-and-suspenders vs palm filter).
      if (this.hasPenPointer()) {
        for (const [id, p] of [...this.pointers.entries()]) {
          if (p.type !== 'pen') this.pointers.delete(id);
        }
        if (this.pointers.size >= 2) {
          this.abortConnecting();
          this.cancelToolDrag();
          this.pointerDown = false;
          this.toolArmed = false;
          this.updateGesture();
          return;
        }
        // Single remaining pen — continue as a normal tool press below.
      } else {
        this.abortConnecting();
        this.cancelToolDrag();
        this.pointerDown = false;
        this.toolArmed = false;
        this.updateGesture();
        return;
      }
    }
    this.pointerDown = true;
    this.toolArmed = false;
    this.suppressToolUp = false;
    this.longPressFired = false;
    this.downClient = { x: e.clientX, y: e.clientY };

    // Touch double-tap → edit (same as dblclick). Detect before arming tools.
    if (pType === 'touch' && e.button === 0 && this.lastTap && !this.editing) {
      const dt = performance.now() - this.lastTap.t;
      const dist = Math.hypot(e.clientX - this.lastTap.x, e.clientY - this.lastTap.y);
      if (dt < 350 && dist < 28) {
        this.lastTap = null;
        this.clearLongPress();
        this.pointerDown = false;
        this.suppressToolUp = true;
        this.activateAtPoint(this.pointerInfo(e));
        this.dirty = true;
        return;
      }
    }

    if (this.exportPick) {
      if (e.button === 0) {
        const p = this.pointerInfo(e);
        this.exportAnchor = p.world;
        this.exportRect = { x: p.world.x, y: p.world.y, w: 0, h: 0 };
      }
      return;
    }
    if (this.crop) {
      const p = this.pointerInfo(e);
      const grabbed = this.cropHitHandle(p.screen.x, p.screen.y);
      const f = this.crop.full;
      const lp = this.cropWorldToBox(p.world.x, p.world.y);
      const eps = 1e-4;
      const farOutside =
        !grabbed &&
        e.button === 0 &&
        (lp.x < f.x - eps || lp.x > f.x + f.w + eps || lp.y < f.y - eps || lp.y > f.y + f.h + eps);
      if (farOutside) {
        // Clicking empty space finishes the crop (Esc still bails out).
        // Untouched box = silent exit, no junk undo step.
        const b = this.crop.box;
        const o = this.crop.origBox;
        const same =
          Math.abs(b.x - o.x) < 1e-6 &&
          Math.abs(b.y - o.y) < 1e-6 &&
          Math.abs(b.w - o.w) < 1e-6 &&
          Math.abs(b.h - o.h) < 1e-6;
        if (same) this.cancelCrop();
        else this.applyCrop();
        return;
      }
      this.cropPointerDown(e);
      return;
    }
    if (e.button === 1 || e.button === 2 || e.button === 4) {
      this.panDrag = true;
      this.panStart = { x: e.clientX, y: e.clientY };
      this.panLast = { x: e.clientX, y: e.clientY };
      this.camera.instant = true;
      this.setCursor('grabbing');
      e.preventDefault();      return;
    }
    // Stylus eraser tip (W3C button 5) — temporary eraser without setTool abort.
    if (pType === 'pen' && e.button === 5) {
      this.override = 'eraser';
      this.stylusEraserOverride = true;
      this.setCursor(this.toolCursor());
    }
    this.armLongPress(e);
    try {
      const info = this.pointerInfo(e);
      if (e.button === 0) {
        const plus = this.hitTablePlus(info.world.x, info.world.y);
        if (plus) {
          this.clearLongPress();
          if (this.editing) this.events.onRequestCommitText?.();
          const gv = this.views.get(plus.id);
          const grid = gv && gv.type === 'table' ? tableGrid(gv) : null;
          if (plus.kind === 'row') this.tableInsertRow(plus.id, grid ? grid.rows : undefined);
          else if (plus.kind === 'col') this.tableInsertCol(plus.id, grid ? grid.cols : undefined);
          else if (plus.kind === 'delRow') this.tableRemoveRow(plus.id, grid ? grid.rows - 1 : undefined);
          else this.tableRemoveCol(plus.id, grid ? grid.cols - 1 : undefined);
          this.pointerDown = false;
          this.dirty = true;
          return;
        }
      }
      if (this.editing) {
        // On-object calculator: allow select handles / rotate / move so the
        // frame can resize like other board shapes while the keypad is open.
        // Text/graph editors keep the hard lock (overlay is not the body).
        if (!this.calcGeometryInteractive()) {
          this.clearLongPress();
          return;
        }
        const onRotate = this.hitRotateHandle(info.screen.x, info.screen.y);
        const onHandle = onRotate ? null : this.hitHandle(info.screen.x, info.screen.y);
        const hit = this.hitTest(info.world.x, info.world.y);
        const onCalcBody = Boolean(hit && hit === this.calcEditId);
        if (onRotate || onHandle || onCalcBody) {
          this.clearLongPress();
          const target = this.tools.select;
          this.dragTool = target;
          this.toolArmed = true;
          target.onDown(this, info);
          return;
        }
        // Clicked empty board / another shape — end keypad, then handle normally.
        this.closeCalculator();
      }
      if (e.button === 0 && this.tryDocArrow(info.screen.x, info.screen.y)) {
        this.clearLongPress();
        this.pointerDown = false;
        return;
      }
      // Rotate knob wins over connect ports (north port sits near the stem).
      const onRotate = this.hitRotateHandle(info.screen.x, info.screen.y);
      const onHandle = onRotate ? null : this.hitHandle(info.screen.x, info.screen.y);
      if (!onRotate && !onHandle) {
        const portHit = this.hitPort(info.screen.x, info.screen.y);
        if (portHit && this.selection.has(portHit.shapeId) && e.button === 0) {
          this.clearLongPress();
          this.connecting = { fromId: portHit.shapeId, fromPort: portHit.port, cur: info.world };
          this.hoverPort = null;
          this.setCursor('crosshair');
          this.dirty = true;
          return;
        }
      }
      let target = this.tool;
      this.dragTool = target;
      this.toolArmed = true;
      target.onDown(this, info);
    } catch (err) {
      console.error('[review] pointerdown error:', err);
      this.events.onError?.(err instanceof Error ? err.message : String(err));
    }
    this.dirty = true;
  };

  private onPointerLeave = (): void => {
    // Keep the last world cursor in awareness — alt-tab and canvas exit must not wipe presence.
  };

  private onPointerMove = (e: PointerEvent): void => {
    const p = this.pointers.get(e.pointerId);
    if (p) {
      p.x = e.clientX;
      p.y = e.clientY;
    } else if ((e.pointerType || 'mouse') === 'touch' && this.hasPenPointer()) {
      // Untracked palm contact while inking — ignore.
      return;
    }
    if (this.longPressOrigin) {
      // Coarse fingers jitter more during a still hold — keep slop above dragThresholdPx (10).
      const moveSlop = isCoarsePointer() ? 18 : 10;
      if (Math.hypot(e.clientX - this.longPressOrigin.x, e.clientY - this.longPressOrigin.y) > moveSlop) {
        this.clearLongPress();
        this.lastTap = null;
      }
    }
    if (this.pointers.size >= 2 && this.gesture) {
      this.clearLongPress();
      this.updateGesture();
      return;
    }
    sendCursor(this.pointerInfo(e).world);
    if (this.exportPick) {
      if (this.exportAnchor) {
        const p = this.pointerInfo(e);
        this.exportRect = normalizeBox(this.exportAnchor, p.world);
        this.dirty = true;
      }
      return;
    }
    if (this.crop) {
      this.cropPointerMove(e);
      if (!this.pointerDown) {
        const p = this.pointerInfo(e);
        const h = this.cropHitHandle(p.screen.x, p.screen.y);
        if (h) {
          this.setCursor(CROP_CURSORS[h]);
        } else {
          const c = this.crop;
          const lp = this.cropWorldToBox(p.world.x, p.world.y);
          const inside =
            lp.x >= c.box.x &&
            lp.x <= c.box.x + c.box.w &&
            lp.y >= c.box.y &&
            lp.y <= c.box.y + c.box.h;
          this.setCursor(inside ? 'move' : 'default');
        }
      }
      return;
    }
    if (this.connecting) {
      const info = this.pointerInfo(e);
      this.connecting.cur = info.world;
      const hp = this.hitPort(info.screen.x, info.screen.y);
      if (hp && hp.shapeId !== this.connecting.fromId) this.hoverPort = hp;
      else if (hp && hp.shapeId === this.connecting.fromId) this.hoverPort = null;
      else {
        const hit = this.hitTest(info.world.x, info.world.y);
        if (hit && hit !== this.connecting.fromId) {
          const v = this.views.get(hit);
          if (v) {
            let best: PortId | null = null;
            let bestD = Infinity;
            for (const port of EDGE_PORTS) {
              const pp = portPos(v, port as PortId, 0);
              const d = Math.hypot(pp.x - info.world.x, pp.y - info.world.y);
              if (d < bestD) { bestD = d; best = port as PortId; }
            }
            if (best && bestD < 40 / this.camera.zoom) this.hoverPort = { shapeId: hit, port: best };
            else this.hoverPort = null;
          } else this.hoverPort = null;
        } else this.hoverPort = null;
      }
      this.dirty = true;
      return;
    }
    if (this.panDrag) {
      // Deltas from clientX, not movementX: some engines round movementX to
      // whole CSS px, which at fractional display scales makes the pan stutter.
      this.camera.panBy(e.clientX - this.panLast.x, e.clientY - this.panLast.y);
      this.panLast = { x: e.clientX, y: e.clientY };
      this.clampPending = true;
      return;
    }
    if (!this.pointerDown && !this.connecting && this.selection.size) {
      const info = this.pointerInfo(e);
      // Keep connect ports quiet while the pointer is on resize, rotate, or table [+]/[−].
      if (
        this.hitTablePlus(info.world.x, info.world.y) ||
        this.hitRotateHandle(info.screen.x, info.screen.y) ||
        this.hitHandle(info.screen.x, info.screen.y)
      ) {
        if (this.hoverPort) {
          this.hoverPort = null;
          this.dirty = true;
        }
      } else {
        const hp = this.hitPort(info.screen.x, info.screen.y);
        if (hp && this.selection.has(hp.shapeId)) {
          if (!this.hoverPort || this.hoverPort.shapeId !== hp.shapeId || this.hoverPort.port !== hp.port) {
            this.hoverPort = hp;
            this.setCursor('crosshair');
            this.dirty = true;
          }
        } else if (this.hoverPort) {
          this.hoverPort = null;
          this.setCursor(this.toolCursor());
          this.dirty = true;
        }
      }
    }
    if (this.editing) {
      // Keep pointer routing alive for an open calculator resize/move gesture.
      if (!this.calcGeometryInteractive() && !this.pointerDown) return;
      if (!this.calcGeometryInteractive() && this.pointerDown && this.dragTool !== this.tools.select) return;
    }
    try {
      if (this.pointerDown) {
        // Coalesced samples for EVERY pointer kind (mouse too, not just
        // stylus): without them fast moves arrive sparse and the line
        // degrades into straight chords. The live event is always newest —
        // coalesced lists exclude it, so append (trailing ink otherwise).
        // No cap: a backlog burst is cheap per sample (filter + push +
        // queue), while dropping its middle bakes a chord into the ink.
        let batch: PointerEvent[];
        if (typeof e.getCoalescedEvents === 'function') {
          try {
            const raw = e.getCoalescedEvents();
            batch = raw.length > 0 ? [...raw, e] : [e];
          } catch {
            batch = [e];
          }
        } else {
          batch = [e];
        }
        for (const ce of batch) this.dragTool.onMove(this, this.pointerInfo(ce));
      } else {
        this.tool.onHover(this, this.pointerInfo(e));
        // Document hyperlinks get a pointer cursor on hover.
        this.syncDocLinkCursor(e);
      }
    } catch (err) {
      console.error('[review] pointermove error:', err);
      this.events.onError?.(err instanceof Error ? err.message : String(err));
    }
    if (this.pointerDown || this.panDrag || this.crop || this.gesture) this.dirty = true;
  };

  private onPointerUp = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) {
      this.gesture = null;
      if (!this.panDrag) this.camera.instant = false;
    }
    const suppress = this.suppressToolUp || this.longPressFired;
    const tapOrigin = this.longPressOrigin;
    this.clearLongPress();
    this.pointerDown = false;
    this.suppressToolUp = false;

    if (suppress) {
      this.toolArmed = false;
      this.longPressFired = false;
      this.lastTap = null;
      this.clearStylusEraserOverride();
      this.dirty = true;
      return;
    }

    if (this.connecting) {
      const info = this.pointerInfo(e);
      const target = this.hoverPort || this.hitPort(info.screen.x, info.screen.y);
      let toId: string | null = null;
      let toPort: PortId | null = null;
      if (target && target.shapeId !== this.connecting.fromId) {
        toId = target.shapeId;
        toPort = target.port;
      } else {
        const hit = this.hitTest(info.world.x, info.world.y);
        if (hit && hit !== this.connecting.fromId) {
          const v = this.views.get(hit);
          if (v) {
            let best: PortId | null = null;
            let bestD = Infinity;
            for (const port of EDGE_PORTS) {
              const pp = portPos(v, port as PortId, 0);
              const d = Math.hypot(pp.x - info.world.x, pp.y - info.world.y);
              if (d < bestD) { bestD = d; best = port as PortId; }
            }
            if (best) { toId = hit; toPort = best; }
          }
        }
      }
      const fromId = this.connecting.fromId;
      const fromPort = this.connecting.fromPort;
      if (toId && toPort) {
        const fromV = this.views.get(fromId);
        const toV = this.views.get(toId);
        if (fromV && toV) {
          const geom = connectedArrowGeometry(fromV, toV, fromPort, toPort, {
            strokeWidth: settings.shape.strokeWidth,
            arrowHead: settings.shape.arrowHead,
          });
          const draft = {
            type: 'arrow' as const,
            ...geom,
            fill: 'transparent',
            stroke: shapeStrokeValue(),
            strokeWidth: settings.shape.strokeWidth,
            arrowHead: settings.shape.arrowHead,
            fromId,
            fromPort,
            toId,
            toPort,
          };
          const box = arrowBounds(draft as ShapeView);
          const id = store.addShape({ ...draft, ...box } as ShapeView);
          this.setSelection([id]);
        }
      } else {
        const fromV = this.views.get(fromId);
        if (fromV) {
          const a = portPos(fromV, fromPort, 0);
          const b = info.world;
          const draft = {
            type: 'arrow' as const,
            fill: 'transparent',
            stroke: shapeStrokeValue(),
            strokeWidth: settings.shape.strokeWidth,
            arrowHead: settings.shape.arrowHead,
            points: [a.x, a.y, b.x, b.y],
            x: 0,
            y: 0,
            w: 1,
            h: 1,
          };
          const box = arrowBounds(draft as ShapeView);
          const id = store.addShape({ ...draft, ...box } as ShapeView);
          this.setSelection([id]);
        }
      }
      this.connecting = null;
      this.hoverPort = null;
      this.setCursor(this.toolCursor());
      this.lastTap = null;
      this.clearStylusEraserOverride();
      this.dirty = true;
      return;
    }
    if (this.exportPick) {
      const rect = this.exportRect;
      const min = 6 / this.camera.zoom;
      this.exportAnchor = null;
      if (rect && (rect.w < min || rect.h < min)) {
        this.cancelExportPick();
        return;
      }
      this.exportPick = false;
      this.setCursor(this.toolCursor());
      this.lastTap = null;
      this.clearStylusEraserOverride();
      this.dirty = true;
      this.events.onExportRegion?.(rect);
      return;
    }
    if (this.crop) {
      this.cropPointerUp();
      this.lastTap = null;
      this.clearStylusEraserOverride();
      return;
    }
    if (this.panDrag) {
      this.panDrag = false;
      this.camera.instant = false;
      this.clampCameraToContent();
      this.setCursor(this.toolCursor());
      if (e.button === 4) e.preventDefault();
      if (
        e.button === 2 &&
        Math.hypot(e.clientX - this.panStart.x, e.clientY - this.panStart.y) < 5 &&
        !this.editing
      ) {
        this.openContextMenu(e);
      }
      this.lastTap = null;
      this.clearStylusEraserOverride();
      return;
    }
    if (this.editing) {
      this.toolArmed = false;
      this.lastTap = null;
      this.clearStylusEraserOverride();
      return;
    }
    // Document hyperlinks open on a clean click; the tool still runs below.
    this.tryOpenDocLink(e);
    if (!this.toolArmed) {
      this.lastTap = null;
      this.clearStylusEraserOverride();
      return;
    }
    this.toolArmed = false;
    try {
      this.dragTool.onUp(this, this.pointerInfo(e));
    } catch (err) {
      console.error('[review] pointerup error:', err);
      this.events.onError?.(err instanceof Error ? err.message : String(err));
    }
    this.clearStylusEraserOverride();
    // Short touch tap → candidate for double-tap edit.
    if (
      e.pointerType === 'touch' &&
      e.button === 0 &&
      tapOrigin &&
      Math.hypot(e.clientX - tapOrigin.x, e.clientY - tapOrigin.y) < (isCoarsePointer() ? 12 : 10)
    ) {
      this.lastTap = { t: performance.now(), x: e.clientX, y: e.clientY };
    } else if (e.pointerType === 'touch') {
      this.lastTap = null;
    }
    this.downClient = null;
    this.dirty = true;
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    // Wheel / trackpad scroll always zooms (pan is Space/MMB/hand only).
    const dy = e.deltaY !== 0 ? e.deltaY : e.deltaX;
    this.wheelZoom(e.clientX, e.clientY, dy);
  };

  /**
   * Same zoom the canvas gets, for wheel events over DOM overlays (player
   * cards): buttons/sliders must not swallow board zoom. Public so the
   * overlay can forward with a non-passive listener.
   */
  wheelZoom(clientX: number, clientY: number, dy: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    this.camera.zoomAt(sx, sy, this.w / 2, this.h / 2, Math.exp(-dy * 0.0022));
    this.clampPending = true;
    this.dirty = true;
  }

  private onDblClick = (e: MouseEvent): void => {
    if (this.editing) return;
    const p = this.pointerInfo(e);
    // Arrow waypoints (single-selected free arrow): a double-click on a
    // middle dot deletes it — unless the pair just dragged/planted it
    // (drags never delete, fresh dots survive their own double-click).
    // Clicks already plant+drag points, so shaft double-clicks swallow here
    // and never reset the tool under the cursor. Glued/grouped arrows skip.
    if (this.selection.size === 1 && !this.exportPick && !this.crop) {
      const sv = this.views.get([...this.selection][0]);
      if (sv && sv.type === 'arrow' && !sv.locked && !sv.fromId && !sv.toId && !sv.groupId) {
        const vh = this.hitArrowVertex(p.screen.x, p.screen.y);
        if (vh) {
          const wps = arrowWaypoints(sv);
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const lv = this.tools.select.lastVertexUp;
          const dragged = lv ? lv.moved > 6 : false;
          const fresh = now - this.tools.select.lastInsertAt < 600;
          if (wps && vh.index > 0 && vh.index < wps.length - 1 && !dragged && !fresh) {
            const next = removeArrowWaypoint(sv, vh.index);
            if (next) {
              const box = arrowBounds({ ...sv, points: next });
              store.patchShapes([[sv.id, { points: next, x: box.x, y: box.y, w: box.w, h: box.h }]]);
              this.setDirty();
            }
          }
          return;
        }
        // On/near the shaft: the two clicks already did their work.
        const z = this.camera.zoom;
        if (projectArrowInsert(sv, p.world.x, p.world.y, 12 / z, 0)) return;
      }
    }
    this.activateAtPoint(p);
  };

  /** Shared edit entry for dblclick (mouse) and double-tap (touch). */
  private activateAtPoint(p: PointerInfo): void {
    // The rotate knob is not a shape: double-clicking it must not count as
    // empty space (that would clear the selection and kill the triple-click
    // confetti easter egg — the third press would find no knob at all).
    // The knob has no double-click action; single presses drive it.
    if (this.hitRotateHandle(p.screen.x, p.screen.y)) return;
    const id = this.hitTest(p.world.x, p.world.y);
    // Empty board: no free-text spawn. Place text with the Text tool only.
    if (!id) {
      // Double-click empty space resets to the select tool (crop and export
      // region picking keep their flow).
      if (!this.exportPick && !this.crop) {
        this.setTool('select');
        this.setSelection([]);
        this.dirty = true;
      }
      return;
    }
    const type = this.views.get(id)?.type;
    if (type === 'image') {
      this.setSelection([id]);
      this.startCropSelected();
      return;
    }
    if (type === 'video') {
      this.setSelection([id]);
      this.toggleVideoSelected(id);
      return;
    }
    if (type === 'audio') {
      // Tap the on-canvas player instead (dblclick would toggle twice).
      this.setSelection([id]);
      return;
    }
    if (type === 'graph') {
      this.openGraphEditor(id);
      return;
    }
    if (type === 'calculator') {
      this.openCalculator(id);
      return;
    }
    if (type === 'table' && id) {
      const tv = this.views.get(id);
      if (tv) {
        const cell = tableCellAt(tv, p.world.x, p.world.y);
        this.openTableCellEditor(id, cell.row, cell.col);
      }
      return;
    }
    if (type === 'die') {
      // Double-click re-rolls the die for everyone (plain synced scalar).
      const dv = this.views.get(id);
      if (dv && !dv.locked) {
        this.setSelection([id]);
        store.patchShape(id, { dieValue: rollDieValue(dv.sides ?? 6) });
        this.dirty = true;
      }
      return;
    }
    const TEXT_TYPES = new Set([
      'text',
      'sticky',
      'rect',
      'ellipse',
      'diamond',
      'frame',
      'triangle',
      'parallelogram',
      'hexagon',
      'cylinder',
      'terminator',
      'subroutine',
      'display',
      // Flashcards edit the visible side on double-click; flipping lives on
      // the StyleBar button so the two never fight.
      'flashcard',
      // Comment pins open the thread popup instead (branch below).
    ]);
    if (type === 'comment') {
      this.openComment(id);
      return;
    }
    if (type && TEXT_TYPES.has(type)) this.openTextEditor(id);
  };

  private cancelToolDrag(): void {
    this.dragTool.cancel(this);
  }

  /** Abort connector + in-progress tool pointer without touching crop / export pick. */
  private abortConnecting(): void {
    if (!this.connecting) return;
    this.connecting = null;
    this.hoverPort = null;
    this.setCursor(this.toolCursor());
  }

  private abortPointerGesture(): void {
    this.abortConnecting();
    if (this.pointerDown) {
      this.cancelToolDrag();
      this.pointerDown = false;
      this.toolArmed = false;
      this.pointers.clear();
      this.gesture = null;
    }
    this.clearStylusEraserOverride();
  }

  /** Palm reject / capture loss must not commit a connector or export region. */
  private onPointerCancel = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    this.clearLongPress();
    this.lastTap = null;
    this.suppressToolUp = false;
    this.longPressFired = false;
    if (this.pointers.size < 2) {
      this.gesture = null;
      if (!this.panDrag) this.camera.instant = false;
    }
    this.abortConnecting();
    if (this.pointerDown) {
      this.cancelToolDrag();
      this.pointerDown = false;
      this.toolArmed = false;
    }
    if (this.exportPick) {
      this.exportAnchor = null;
      this.exportRect = null;
    }
    if (this.panDrag) {
      this.panDrag = false;
      this.camera.instant = false;
    }
    this.clearStylusEraserOverride();
    this.setCursor(this.toolCursor());
    this.dirty = true;
  };

  /** Drop crop, export pick, connector, and in-progress tool without committing. */
  private cancelTransientUi(): void {
    if (this.crop) this.cancelCrop();
    if (this.exportPick) this.cancelExportPick();
    this.abortPointerGesture();
    this.dirty = true;
  }

  private updateGesture(): void {
    const pts = [...this.pointers.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const rect = this.canvas.getBoundingClientRect();
    const mx = mid.x - rect.left;
    const my = mid.y - rect.top;
    if (this.gesture) {
      this.camera.instant = true;
      if (this.gesture.dist > 1 && dist > 1) {
        this.camera.zoomAt(mx, my, this.w / 2, this.h / 2, dist / this.gesture.dist);
      }
      this.camera.panBy(mid.x - this.gesture.mid.x, mid.y - this.gesture.mid.y);
      this.clampCameraToContent();
    }
    this.gesture = { dist, mid };
    this.dirty = true;
  }

  setErasePreview(whole: Set<string>, partial: Map<string, Set<number>>): void {
    this.erasing = whole;
    this.partialErase = partial;
    this.dirty = true;
  }

  noteEraseAt(world: { x: number; y: number }): void {
    this.lastEraseAt = world;
  }

  commitErase(): void {
    if (settings.eraser.mode === 'partial') this.applyPartialErase();
    else if (this.erasing.size) store.removeShapes([...this.erasing]);
    this.erasing = new Set();
    this.partialErase = new Map();
    this.lastEraseAt = null;
    this.dirty = true;
  }

  private applyPartialErase(): void {
    if (!this.partialErase.size && !this.erasing.size) return;
    if (this.orbitFxOn()) {
      for (const id of this.erasing) {
        const v = this.views.get(id);
        if (v) this.orbitFx.burnUp(v, this.camera.zoom);
      }
      for (const [id, indices] of this.partialErase) {
        const v = this.views.get(id);
        const pts = v?.points;
        if (!v || !pts) continue;
        const cut: number[] = [];
        for (const i of indices) if (i * 2 + 1 < pts.length) cut.push(pts[i * 2], pts[i * 2 + 1]);
        if (cut.length >= 2) this.orbitFx.burnUp({ ...v, points: cut }, this.camera.zoom);
      }
    }
    this.orbitFxMuted = true;
    try {
      this.applyPartialEraseNow();
    } finally {
      this.orbitFxMuted = false;
    }
  }

  private applyPartialEraseNow(): void {
    store.transact(() => {
      for (const id of this.erasing) {
        if (store.board.has(id)) store.removeShapes([id]);
      }
      for (const [id, indices] of this.partialErase) {
        const m = store.board.get(id);
        if (!m) continue;
        const v = store.readShape(m);
        const pts = v.points ?? [];
        if (pts.length < 2) {
          store.removeShapes([id]);
          continue;
        }
        // Two-point straight line: mid-hit marks both ends — split around the brush.
        if (pts.length === 4 && indices.has(0) && indices.has(1)) {
          const ax = pts[0];
          const ay = pts[1];
          const bx = pts[2];
          const by = pts[3];
          const len = Math.hypot(bx - ax, by - ay) || 1;
          const ux = (bx - ax) / len;
          const uy = (by - ay) / len;
          let mx = (ax + bx) / 2;
          let my = (ay + by) / 2;
          const brush = this.lastEraseAt;
          if (brush) {
            const t = Math.max(0, Math.min(1, ((brush.x - ax) * ux + (brush.y - ay) * uy) / len));
            mx = ax + ux * t * len;
            my = ay + uy * t * len;
          }
          const gap = Math.max(v.strokeWidth, 8);
          const a2x = mx - ux * gap;
          const a2y = my - uy * gap;
          const b1x = mx + ux * gap;
          const b1y = my + uy * gap;
          const style = {
            fill: 'transparent',
            stroke: v.stroke,
            strokeWidth: v.strokeWidth,
            alpha: v.alpha,
          };
          const seg0 = [ax, ay, a2x, a2y];
          const seg1 = [b1x, b1y, bx, by];
          const p0 = v.pressures?.[0];
          const p1 = v.pressures?.[1] ?? p0;
          store.patchShape(id, {
            points: seg0,
            pressures: p0 !== undefined ? [p0, p0] : [],
            ...this.penBox(seg0, v.strokeWidth),
          });
          store.addShape({
            type: 'pen',
            ...style,
            points: seg1,
            pressures: p1 !== undefined ? [p1, p1] : undefined,
            ...this.penBox(seg1, v.strokeWidth),
          });
          continue;
        }
        const segments = splitStrokeByErasedIndices(pts, v.pressures, indices);
        if (!segments.length) {
          store.removeShapes([id]);
          continue;
        }
        const style = {
          fill: 'transparent',
          stroke: v.stroke,
          strokeWidth: v.strokeWidth,
          alpha: v.alpha,
        };
        store.patchShape(id, {
          points: segments[0]!.points,
          pressures: segments[0]!.pressures ?? [],
          ...this.penBox(segments[0]!.points, v.strokeWidth),
        });
        for (let s = 1; s < segments.length; s++) {
          store.addShape({
            type: 'pen',
            ...style,
            points: segments[s]!.points,
            pressures: segments[s]!.pressures,
            ...this.penBox(segments[s]!.points, v.strokeWidth),
          });
        }
      }
    });
  }

  private penBox(points: number[], width: number): ShapeBox {
    const pad = width / 2 + 2;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < points.length; i += 2) {
      minX = Math.min(minX, points[i]);
      maxX = Math.max(maxX, points[i]);
      minY = Math.min(minY, points[i + 1]);
      maxY = Math.max(maxY, points[i + 1]);
    }
    return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
  }

  selectByPolygon(pts: Array<{ x: number; y: number }>): string[] {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    const ids: string[] = [];
    for (const id of this.grid.query({ x: minX, y: minY, w: maxX - minX, h: maxY - minY })) {
      if (!store.isOnActivePage(id)) continue;
      const v = this.views.get(id);
      if (!v) continue;
      // Document mode: the locked paper is background — lassos gather
      // annotations only, never the sheet itself.
      if (this.docMode && v.locked && v.type === 'doc') continue;
      if (v.type === 'pen' && v.points && v.points.length >= 2) {
        if (polylineHitsPolygon(v.points, pts)) ids.push(id);
        continue;
      }
      if (v.type === 'arrow') {
        const poly = arrowHitPolyline(v);
        if (poly.length >= 2 && polylineHitsPolygon(poly, pts)) ids.push(id);
        continue;
      }
      const probes = shapeLassoProbes(v);
      if (probes.some((p) => pointInPolygon(p.x, p.y, pts))) {
        ids.push(id);
        continue;
      }
      if (pts.some((p) => pointInShape(v, p.x, p.y))) ids.push(id);
    }
    return ids;
  }

  private cropHost(): ShapeView | null {
    return this.crop ? this.views.get(this.crop.id) ?? null : null;
  }

  /** Pointer in the crop box's unrotated frame (same space as `crop.box`). */
  private cropWorldToBox(wx: number, wy: number): { x: number; y: number } {
    const v = this.cropHost();
    if (!v || !shapeRotation(v)) return { x: wx, y: wy };
    const p = worldToLocal(v, wx, wy);
    return { x: v.x + p.x, y: v.y + p.y };
  }

  private cropLocalDelta(from: { x: number; y: number }, to: { x: number; y: number }): { dx: number; dy: number } {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const v = this.cropHost();
    const rot = v ? shapeRotation(v) : 0;
    if (!rot) return { dx, dy };
    const rad = -degToRad(rot);
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return { dx: dx * cos - dy * sin, dy: dx * sin + dy * cos };
  }

  private cropPointerDown(e: PointerEvent): void {
    const c = this.crop;
    if (!c) return;
    const p = this.pointerInfo(e);
    const h = this.cropHitHandle(p.screen.x, p.screen.y);
    const lp = this.cropWorldToBox(p.world.x, p.world.y);
    if (h) {
      c.mode = h;
    } else if (lp.x >= c.box.x && lp.x <= c.box.x + c.box.w && lp.y >= c.box.y && lp.y <= c.box.y + c.box.h) {
      c.mode = 'move';
    } else {
      return;
    }
    c.start = p.world;
    c.origBox = { ...c.box };
    this.dirty = true;
  }

  private cropPointerMove(e: PointerEvent): void {
    const c = this.crop;
    if (!c || c.mode === 'idle') return;
    const p = this.pointerInfo(e);
    const minX = c.full.x;
    const minY = c.full.y;
    const maxX = c.full.x + c.full.w;
    const maxY = c.full.y + c.full.h;
    const minSize = 8 / this.camera.zoom;
    const { dx, dy } = this.cropLocalDelta(c.start, p.world);
    if (c.mode === 'move') {
      let x = c.origBox.x + dx;
      let y = c.origBox.y + dy;
      x = Math.max(minX, Math.min(x, maxX - c.origBox.w));
      y = Math.max(minY, Math.min(y, maxY - c.origBox.h));
      c.box = { x, y, w: c.origBox.w, h: c.origBox.h };
    } else {
      let x = c.origBox.x;
      let y = c.origBox.y;
      let w = c.origBox.w;
      let h = c.origBox.h;
      if (c.mode.includes('e')) w = Math.max(minSize, Math.min(c.origBox.w + dx, maxX - x));
      if (c.mode.includes('w')) {
        w = Math.max(minSize, Math.min(c.origBox.w - dx, maxX - minX));
        x = Math.min(c.origBox.x + c.origBox.w - minSize, c.origBox.x + c.origBox.w - w);
      }
      if (c.mode.includes('s')) h = Math.max(minSize, Math.min(c.origBox.h + dy, maxY - y));
      if (c.mode.includes('n')) {
        h = Math.max(minSize, Math.min(c.origBox.h - dy, maxY - minY));
        y = Math.min(c.origBox.y + c.origBox.h - minSize, c.origBox.y + c.origBox.h - h);
      }
      if (x < minX) {
        w = Math.max(minSize, w - (minX - x));
        x = minX;
      }
      if (y < minY) {
        h = Math.max(minSize, h - (minY - y));
        y = minY;
      }
      c.box = { x, y, w, h };
    }
    this.dirty = true;
  }

  private cropPointerUp(): void {
    const c = this.crop;
    if (c) c.mode = 'idle';
    this.dirty = true;
  }

  private cropHitHandle(sx: number, sy: number): HandleId | null {
    const c = this.crop;
    if (!c) return null;
    const v = this.cropHost();
    const z = this.camera.zoom;
    const ox = this.w / 2 - this.camera.x * z;
    const oy = this.h / 2 - this.camera.y * z;
    const wx = (sx - ox) / z;
    const wy = (sy - oy) / z;
    let best: HandleId | null = null;
    let bestD = Infinity;
    for (const handle of HANDLES) {
      const [fx, fy] = HANDLE_POS[handle];
      const localX = c.box.x - (v?.x ?? 0) + fx * c.box.w;
      const localY = c.box.y - (v?.y ?? 0) + fy * c.box.h;
      const world = v ? localToWorld(v, localX, localY) : { x: c.box.x + fx * c.box.w, y: c.box.y + fy * c.box.h };
      const hx = world.x * z + ox;
      const hy = world.y * z + oy;
      const d = Math.hypot(hx - sx, hy - sy);
      if (d < bestD) {
        bestD = d;
        best = handle;
      }
    }
    if (bestD <= 22) return best;
    const lp = this.cropWorldToBox(wx, wy);
    const slop = 16 / z;
    const nearL = Math.abs(lp.x - c.box.x) <= slop;
    const nearR = Math.abs(lp.x - (c.box.x + c.box.w)) <= slop;
    const nearT = Math.abs(lp.y - c.box.y) <= slop;
    const nearB = Math.abs(lp.y - (c.box.y + c.box.h)) <= slop;
    const inX = lp.x >= c.box.x - slop && lp.x <= c.box.x + c.box.w + slop;
    const inY = lp.y >= c.box.y - slop && lp.y <= c.box.y + c.box.h + slop;
    let h = '';
    if (nearT && inX) h += 'n';
    else if (nearB && inX) h += 's';
    if (nearL && inY) h += 'w';
    else if (nearR && inY) h += 'e';
    return (h || null) as HandleId | null;
  }

  private drawCropOverlay(ctx: CanvasRenderingContext2D): void {
    const c = this.crop;
    if (!c) return;
    const v = this.views.get(c.id);
    if (!v) return;
    const s = 1 / this.camera.zoom;
    ctx.save();
    withShapeRotation(ctx, v, () => {
    const img = getImage(mediaUrl(v));
    if (img && img.complete && img.naturalWidth > 0) {
      ctx.globalAlpha = 0.35;
      ctx.drawImage(img, c.full.x, c.full.y, c.full.w, c.full.h);
      ctx.globalAlpha = 1;
      const fx = ((c.box.x - c.full.x) / c.full.w) * img.naturalWidth;
      const fy = ((c.box.y - c.full.y) / c.full.h) * img.naturalHeight;
      const fw = (c.box.w / c.full.w) * img.naturalWidth;
      const fh = (c.box.h / c.full.h) * img.naturalHeight;
      if (fw > 0 && fh > 0) {
        ctx.drawImage(img, fx, fy, fw, fh, c.box.x, c.box.y, c.box.w, c.box.h);
      }
    }
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(c.full.x, c.full.y, c.full.w, c.box.y - c.full.y);
    ctx.fillRect(c.full.x, c.box.y + c.box.h, c.full.w, c.full.y + c.full.h - c.box.y - c.box.h);
    ctx.fillRect(c.full.x, c.box.y, c.box.x - c.full.x, c.box.h);
    ctx.fillRect(c.box.x + c.box.w, c.box.y, c.full.x + c.full.w - c.box.x - c.box.w, c.box.h);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1 * s;
    ctx.beginPath();
    for (let i = 1; i <= 2; i++) {
      ctx.moveTo(c.box.x + (c.box.w * i) / 3, c.box.y);
      ctx.lineTo(c.box.x + (c.box.w * i) / 3, c.box.y + c.box.h);
      ctx.moveTo(c.box.x, c.box.y + (c.box.h * i) / 3);
      ctx.lineTo(c.box.x + c.box.w, c.box.y + (c.box.h * i) / 3);
    }
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2 * s;
    ctx.setLineDash([10 * s, 7 * s]);
    ctx.strokeRect(c.box.x, c.box.y, c.box.w, c.box.h);
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 1.5 * s;
    const hr = 4.5 * s;
    for (const [fx, fy] of Object.values(HANDLE_POS)) {
      const hx = c.box.x + fx * c.box.w;
      const hy = c.box.y + fy * c.box.h;
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    });
    ctx.restore();
  }

  private onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  /** Block browser back/forward / middle-click defaults while using those buttons to pan. */
  private onAuxClick = (e: MouseEvent): void => {
    if (e.button === 1 || e.button === 4) e.preventDefault();
  };

  private openContextMenu(e: PointerEvent): void {
    this.openContextMenuAt(e.clientX, e.clientY);
  }

  private openContextMenuAt(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const world = this.clipDocPoint(this.camera.screenToWorld(sx, sy, this.w / 2, this.h / 2));
    this.pasteAt = world;
    let id = this.hitTest(world.x, world.y);
    if (!id) id = this.hitSelectedBounds(world.x, world.y);
    const sp = this.worldToScreen(world.x, world.y);
    if (id) {
      if (!this.selection.has(id)) this.setSelection([id]);
      const v = this.views.get(id);
      this.events.onContextMenu?.({
        x: sp.x,
        y: sp.y,
        shapeId: id,
        type: v?.type ?? null,
        locked: v?.locked ?? false,
      });
    } else {
      this.events.onContextMenu?.({ x: sp.x, y: sp.y, shapeId: null, type: null, locked: false });
    }
  }
  private onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target;
    if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
    }
    if (document.querySelector('.sheet-root:not(.is-leaving), .ctx-menu, .info-modal, .export-root, .join-prompt-root')) return;
    if (this.crop) {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.cancelTransientUi();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this.applyCrop();
      }
      return;
    }
    if (this.exportPick) {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.cancelTransientUi();
      }
      return;
    }
    if (this.editing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === ' ') {
      // Always arm temp pan (except inputs / open sheets above). Do not skip when
      // focus is still on a toolbar button after picking a tool — that early
      // return made the first Space hold keep the prior tool until a second press.
      e.preventDefault();
      this.spaceHeld = true;
      if (this.override !== 'pan') {
        this.override = 'pan';
        this.setCursor(this.toolCursor());
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      const picking = this.exportPick;
      this.cancelTransientUi();
      if (!picking) this.setSelection([]);
      return;
    }
    if (mod && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) store.undoManager.redo();
      else store.undoManager.undo();
      this.remeasureAfterHistory();
      this.events.onSelection?.([...this.selection]);
      return;
    }
    if (mod && e.code === 'KeyY') {
      e.preventDefault();
      store.undoManager.redo();
      this.remeasureAfterHistory();
      this.events.onSelection?.([...this.selection]);
      return;
    }
    if (mod && e.code === 'KeyA') {
      e.preventDefault();
      this.setSelection([...this.views.keys()]);
      return;
    }
    if (mod && e.code === 'KeyF') {
      e.preventDefault();
      this.events.onSearch?.();
      return;
    }
    if (mod && e.code === 'KeyC') {
      e.preventDefault();
      if (e.shiftKey) this.copySelectionAsImage();
      else this.copySelection();
      return;
    }
    if (mod && e.code === 'KeyV') {
      // ponytail: let native 'paste' handle system images (Discord, screenshot) and shapes marker
      // internal fallback is in onPaste → pasteSelection()
      return;
    }
    if (mod && e.shiftKey && e.code === 'KeyL') {
      e.preventDefault();
      this.toggleLockSelection();
      return;
    }
    if (mod && e.code === 'KeyG') {
      e.preventDefault();
      if (e.shiftKey) this.ungroupSelection();
      else this.groupSelection();
      return;
    }
    if (mod && e.code === 'KeyX') {
      e.preventDefault();
      this.cutSelection();
      return;
    }
    if (mod && e.code === 'KeyD') {
      e.preventDefault();
      this.duplicateSelection();
      return;
    }
    if (mod && (e.code === 'Equal' || e.code === 'NumpadAdd')) {
      e.preventDefault();
      this.zoomBy(1.2);
      return;
    }
    if (mod && (e.code === 'Minus' || e.code === 'NumpadSubtract')) {
      e.preventDefault();
      this.zoomBy(1 / 1.2);
      return;
    }
    if (mod && (e.code === 'Digit0' || e.code === 'Numpad0')) {
      e.preventDefault();
      this.resetZoom();
      return;
    }
    if (mod && e.code === 'Digit1') {
      e.preventDefault();
      this.fitContent();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (this.selection.size) {
        e.preventDefault();
        this.deleteSelection();
      }
      return;
    }
    if (e.key === 'Enter' && this.selection.size === 1) {
      const id = [...this.selection][0];
      const type = this.views.get(id)?.type;
      if (type === 'graph') this.openGraphEditor(id);
      else if (type === 'calculator') this.openCalculator(id);
      else if (type === 'image') this.startCropSelected();
      else if (type === 'comment') this.openComment(id);
      else this.openTextEditor(id);
      return;
    }
    if (e.key.startsWith('Arrow') && this.selection.size) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      let dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      let dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      if (this.docMode) {
        const shapes: ShapeView[] = [];
        for (const id of this.selection) {
          const v = this.views.get(id);
          if (v && !v.locked) shapes.push(v);
        }
        [dx, dy] = this.clampDeltaToDoc(dx, dy, shapes);
      }
      this.translateSelection(dx, dy);
      return;
    }
    if (!mod && !e.altKey) {
      // ponytail: KeyH hides the UI chrome (never a tool bind — see keybindings)
      if (e.code === 'KeyH') {
        this.events.onToggleUi?.();
        return;
      }
      const toolBinds = getToolBinds();
      for (const [tool, bind] of Object.entries(toolBinds) as Array<[ToolId, string]>) {
        if (bind && bind === e.code) {
          this.setTool(tool);
          return;
        }
      }
      // Fallback defaults only when the user has not cleared that tool's bind.
      const fallback = TOOL_KEYS_FALLBACK[e.code];
      if (fallback && !toolBindExplicitlyCleared(fallback, toolBinds)) {
        const owned = (Object.entries(toolBinds) as Array<[ToolId, string]>).some(
          ([tool, bind]) => bind === e.code && tool !== fallback
        );
        if (!owned) {
          this.setTool(fallback);
          return;
        }
      }
      // color binds — Digit1..5 = color №1..5 (slot index -> pen slot color)
      const colorBinds = getColorBinds();
      for (const [slot, bind] of Object.entries(colorBinds)) {
        if (bind === e.code) {
          const slots = readPenSlots();
          const idx = Number(slot);
          const color = slots[idx] ?? slots[0];
          if (!color) return;
          // Same as slot click: every color carries its remembered size.
          const remembered = readPenSize(color);
          updatePenSettings(remembered !== undefined ? { color, size: remembered } : { color });
          updateShapeSettings({ stroke: color, fill: color });
          // also patch selected shapes
          const patches: Array<[string, Partial<import('../core/shapes').ShapeView>]> = [];
          for (const id of this.selection) {
            const v = this.views.get(id);
            if (!v || v.locked) continue;
            if (v.type === 'pen') {
              patches.push([
                id,
                remembered !== undefined
                  ? { stroke: color, strokeWidth: penStrokeWidthForSize(v, remembered) }
                  : { stroke: color },
              ]);
            }
            else if (['rect','ellipse','diamond','frame','triangle','parallelogram','hexagon','cylinder','terminator','subroutine','display','table'].includes(v.type)) patches.push([id, { fill: color, stroke: color }]);
            else if (v.type === 'sticky') patches.push([id, { fill: color }]);
            else if (v.type === 'text' || v.type === 'arrow') patches.push([id, { stroke: color, textColor: color }]);
          }
          if (patches.length) store.patchShapes(patches);
          return;
        }
      }
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === ' ') this.clearSpacePan();
  };

  /** Space-to-pan and middle-button pan stick if keyup/pointerup never arrives (alt-tab). */
  private clearSpacePan(): void {
    this.spaceHeld = false;
    if (this.override === 'pan') {
      this.override = null;
      this.setCursor(this.toolCursor());
      this.dirty = true;
    }
  }

  private onWindowBlur = (): void => {
    this.clearHeldPan();
  };

  private onVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') this.clearHeldPan();
  };

  private clearHeldPan(): void {
    this.clearSpacePan();
    if (this.panDrag) {
      this.panDrag = false;
      this.camera.instant = false;
      this.setCursor(this.toolCursor());
      this.dirty = true;
    }
  }

  private loop = (t: number): void => {
    try {
      const dt = Math.min((t - this.lastT) / 1000 || 0.016, 0.05);
      this.lastT = t;
      this.frameDt = dt;
      this.frameNow = t;
      this.loopFrames += 1;
      if (!this.loopWindowStart) this.loopWindowStart = t;
      if (t - this.loopWindowStart >= 1000) {
        const span = t - this.loopWindowStart;
        lastLoopStats = {
          fps: Math.round((this.loopFrames * 1000) / Math.max(1, span)),
          paintAvgMs: Math.round((this.loopPaintTotal / Math.max(1, this.loopPaintCount)) * 10) / 10,
          paintMaxMs: Math.round(this.loopPaintMax * 10) / 10,
        };
        this.loopFrames = 0;
        this.loopPaintCount = 0;
        this.loopPaintTotal = 0;
        this.loopPaintMax = 0;
        this.loopWindowStart = t;
      }
      // Pan / wheel input can arrive many times per frame (1000 Hz mice,
      // smooth wheels); bounding the board once per frame is enough.
      if (this.clampPending) {
        this.clampPending = false;
        this.clampCameraToContent();
      }
      this.camera.update(dt);
      this.updateConfetti(dt);
      this.orbitFx.update(dt);
      const moved =
        Math.abs(this.camera.x - this.lastCam.x) > 0.0005 ||
        Math.abs(this.camera.y - this.lastCam.y) > 0.0005 ||
        Math.abs(this.camera.zoom - this.lastCam.z) > 0.00001;
      // Orbit ambience (stars, nebula, vignette) lives in the OrbitSpace shader,
      // so an idle Orbit board never repaints on a timer.
      // Media scan walks every view — throttle it; GIF/video keep-alive
      // tolerates a quarter-second staleness either way.
      let needsMediaPaint = this.mediaPaintNeeds;
      if (t - this.mediaPaintAt >= Engine.MEDIA_SCAN_MS) {
        this.mediaPaintAt = t;
        needsMediaPaint = this.views.size > 0 && boardNeedsMediaPaint(this.views.values());
        this.mediaPaintNeeds = needsMediaPaint;
      }
      if (moved || this.dirty || this.peersAnimating || this.orbitFx.alive || needsMediaPaint) {
        const paintPeers = this.peersAnimating;
        const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
        this.render();
        const t1 = typeof performance !== 'undefined' ? performance.now() : t0;
        const pdt = t1 - t0;
        this.loopPaintCount += 1;
        this.loopPaintTotal += pdt;
        if (pdt > this.loopPaintMax) this.loopPaintMax = pdt;
        perfHook()?.render(pdt);
        if (paintPeers && typeof performance !== 'undefined') {
          notePeerRenderDt((performance.now() - t0) / 1000, {
            peersAnimating: paintPeers,
            dirty: this.dirty,
            peerCount: this.remotePeers.length,
            shapeCount: this.views.size,
          });
        }
        // Keep RAF dirty while GIF / playing video need continuous frames.
        if (needsMediaPaint) this.dirty = true;
      }
      this.emitStats();
    } catch (err) {
      console.error('[review] render loop error:', err);
      this.events.onError?.(err instanceof Error ? err.message : String(err));
    }
    this.rafId = requestAnimationFrame(this.loop);
  };

  private render(): void {
    // order is global across pages, views is per-page — don't auto-ensure here
    // ensureOrder is handled on sync/board events; avoid spurious resize
    const { ctx, dpr, w, h } = this;
    const { x: cx, y: cy, zoom: z } = this.camera;
    const target = store.viewPaperBg();
    if (!this.paperTo) {
      this.paperFrom = target;
      this.paperTo = target;
      this.paperFill = target;
    } else if (target !== this.paperTo) {
      this.paperFrom = this.paperFill || this.paperTo;
      this.paperTo = target;
      this.paperT0 = performance.now();
      clearToolCursorCache();
      this.setCursor(this.toolCursor());
    }
    const reduce = this.reduceMotion;
    const u = reduce ? 1 : Math.min(1, (performance.now() - this.paperT0) / PAPER_MS);
    this.paperFill = u >= 1 ? this.paperTo : mixHex(this.paperFrom, this.paperTo, u);
    const paperBg = this.paperFill;
    const theme = themeFor(paperBg);
    if (this.docMode && this.docClipStale) {
      this.refreshDocClip();
      this.docClipStale = false;
    }
    const docClip = this.docMode ? this.docClip : null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const orbitPaper = !docClip && orbitPaperActive(this.paperTo, paperBg);
    // Orbit paper shows the space shader under a transparent canvas, with any
    // interface theme; solid paper covers it (and pauses it).
    this.syncOrbitBoard(orbitPaper);
    if (orbitPaper) {
      ctx.clearRect(0, 0, w, h);
      setOrbitView(cx, cy, z);
    } else if (docClip) {
      // Document mode: neutral backdrop, the sheet floats as a paper card.
      clearOrbitView();
      ctx.fillStyle = '#232321';
      ctx.fillRect(0, 0, w, h);
    } else {
      clearOrbitView();
      ctx.fillStyle = paperBg;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(z, z);
    ctx.translate(-cx, -cy);
    if (docClip) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(docClip.x, docClip.y, docClip.w, docClip.h);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
      ctx.lineWidth = 1 / z;
      ctx.strokeRect(docClip.x, docClip.y, docClip.w, docClip.h);
    }
    // Grid stays optional via meta — Orbit paper swaps lines for a dot lattice.
    // Document mode never shows the grid: the sheet is the whole world.
    if (store.viewGridOn() && !docClip) {
      if (orbitPaper) this.drawOrbitGrid(ctx);
      else this.drawGrid(ctx, theme.grid);
    }
    setPaintZoom(z);
    // Slight pad so AA / stroke caps at the viewport edge are not clipped by cull.
    const pad = 4 / z;
    const vis: ShapeBox = {
      x: cx - w / 2 / z - pad,
      y: cy - h / 2 / z - pad,
      w: w / z + pad * 2,
      h: h / z + pad * 2,
    };
    const visible = this.grid.query(vis);
    const pageId = store.currentPageId();
    const peerWhole = new Set<string>();
    const peerPartial = new Map<string, Set<number>>();
    for (const peer of this.remotePeers) {
      if (peer.page != null && peer.page !== pageId) continue;
      const ep = peer.erasePreview;
      if (!ep) continue;
      for (const id of ep.whole) {
        if (!this.erasing.has(id)) peerWhole.add(id);
      }
      if (ep.partial) {
        for (const [id, indices] of Object.entries(ep.partial)) {
          if (this.erasing.has(id) || this.partialErase.has(id)) continue;
          let set = peerPartial.get(id);
          if (!set) {
            set = new Set<number>();
            peerPartial.set(id, set);
          }
          for (const i of indices) set.add(i);
        }
      }
    }
    const zInv = 1 / this.camera.zoom;
    const draw = (v: ShapeView) => {
      // Media LOD follows the same screen-size rule as the fetch warmer:
      // thumbnails for tiny-on-screen shapes, full bytes otherwise.
      const mediaLod =
        v.type === 'image' || v.type === 'video' || v.type === 'doc'
          ? mediaLodForScreenPx(Math.max(v.w, v.h) * this.camera.zoom)
          : undefined;
      // Stage 2 read path: warm blob bytes for the LOD resolution this view needs.
      if (v.type === 'image' || v.type === 'video' || v.type === 'audio' || v.type === 'doc') {
        const screenPx = Math.max(v.w, v.h) * this.camera.zoom;
        const pageIndex =
          v.type === 'doc' ? docPageIndex(v.page, docPageCount(v)) : undefined;
        warmVisibleBlobMedia(v, screenPx, pageIndex);
      }
      // hide canvas text of the shape being edited — the overlay renders it.
      // Calculator: keep display+keys on canvas; hide only overlay-owned header
      // chrome (≡ + mode title) so open nav does not ghost a second mode label.
      const hideText =
        (this.editing && this.editId === v.id) ||
        (v.type === 'calculator' && this.calcEditId === v.id);
      // tables hide only the edited cell so the rest stays visible while typing
      const active = hideText && v.type === 'table' ? this.tableActive.get(v.id) : undefined;
      const hideCell = active ? { row: active.r, col: active.c } : undefined;
      const partial = this.partialErase.get(v.id) ?? peerPartial.get(v.id);
      const wholeErase = this.erasing.has(v.id) || peerWhole.has(v.id);
      if (partial && partial.size && !wholeErase) {
        const pts = v.points ?? [];
        const segments: number[][] = [];
        let cur: number[] = [];
        for (let i = 0; i < pts.length; i += 2) {
          if (partial.has(i / 2)) {
            if (cur.length >= 2) segments.push(cur);
            cur = [];
          } else {
            cur.push(pts[i], pts[i + 1]);
          }
        }
        if (cur.length >= 2) segments.push(cur);
        for (const seg of segments) {
          if (seg.length >= 2) {
            drawPenStroke(ctx, seg, v.strokeWidth, displayInk(v.stroke, paperBg), v.alpha ?? 1, undefined, v.dash);
          }
        }
        return;
      }
      if (wholeErase && orbitPaper) {
        ctx.save();
        ctx.globalAlpha = 0.28;
        drawShape(ctx, v, theme.text, paperBg, hideText, hideCell, false, mediaLod);
        ctx.restore();
        withShapeRotation(ctx, v, () => drawOrbitEraseMark(ctx, v, zInv));
      } else if (wholeErase) {
        ctx.save();
        ctx.globalAlpha = 0.32;
        drawShape(ctx, v, theme.text, paperBg, hideText, hideCell, false, mediaLod);
        ctx.restore();
        ctx.save();
        ctx.strokeStyle = '#c96a62';
        ctx.lineWidth = 2.2 * zInv;
        ctx.setLineDash([7 * zInv, 5 * zInv]);
        withShapeRotation(ctx, v, () => {
          ctx.strokeRect(v.x - 3 * zInv, v.y - 3 * zInv, v.w + 6 * zInv, v.h + 6 * zInv);
          ctx.fillStyle = 'rgba(201,106,98,0.14)';
          ctx.fillRect(v.x - 3 * zInv, v.y - 3 * zInv, v.w + 6 * zInv, v.h + 6 * zInv);
        });
        ctx.restore();
      } else {
        this.paintShapeFx(ctx, v, theme.text, paperBg, hideText, hideCell, mediaLod);
      }
    };
    // Paint in stacking order without scanning the whole board order when most
    // shapes are off-screen. Cell query + AABB refine → sort by order index.
    this.ensureOrderIndex();
    const drawList: ShapeView[] = [];
    for (const id of visible) {
      if (!store.isOnActivePage(id)) continue;
      const box = this.grid.getBox(id);
      // Cell query is coarse (512²); drop true off-screen hits. Skip sub-pixel blobs.
      if (box) {
        if (!intersects(box, vis)) continue;
        if (box.w * z < 0.55 && box.h * z < 0.55) continue;
      }
      const v = this.views.get(id);
      if (v) drawList.push(v);
    }
    drawList.sort(
      (a, b) => (this.orderIndex.get(a.id) ?? 0) - (this.orderIndex.get(b.id) ?? 0)
    );
    for (const v of drawList) draw(v);
    this.drawLinkHover(ctx);
    this.drawSelection(ctx);
    this.drawAlignGuides(ctx);
    this.drawPorts(ctx);
    this.drawDocControls(ctx);
    this.drawConnecting(ctx);
    this.tool.render(this, ctx);
    this.drawPeers(ctx);
    this.paintPeerCursors();
    if (this.crop) this.drawCropOverlay(ctx);
    if (this.exportPick && this.exportRect) {
      const s = 1 / this.camera.zoom;
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      const r = this.exportRect;
      const BIG = 1e6;
      ctx.fillRect(r.x - BIG, r.y - BIG, BIG, r.h + 2 * BIG);
      ctx.fillRect(r.x + r.w, r.y - BIG, BIG, r.h + 2 * BIG);
      ctx.fillRect(r.x - BIG, r.y - BIG, r.w + 2 * BIG, BIG);
      ctx.fillRect(r.x - BIG, r.y + r.h, r.w + 2 * BIG, BIG);
      ctx.strokeStyle = COLORS.selection;
      ctx.lineWidth = 2 * s;
      ctx.setLineDash([8 * s, 6 * s]);
      ctx.strokeRect(this.exportRect.x, this.exportRect.y, this.exportRect.w, this.exportRect.h);
      ctx.restore();
    }
    this.drawConfetti(ctx);
    if (orbitPaper) this.orbitFx.draw(ctx);
    ctx.restore();
    this.drawPeerMirrors(ctx);
    this.lastCam = { x: cx, y: cy, z };
    // Opaque paper fill covers the shader; Orbit paper clears and must keep it running.
    this.syncOrbitCovered(!orbitPaper);
    this.dirty = u < 1 || this.peersAnimating || this.orbitLockLive;
  }

  /**
   * Draft-tip dead-reckon for sparse links (F4). The stroke tip rides the same
   * motion machine as cursors: on fast links samples arrive dense, the aim
   * equals the sample and the render is identical to raw points; on slow links
   * (relay batches) the tip glides forward between packets instead of jumping
   * at packet rate. Teleports (new stroke) hard-snap; the lead is screen-
   * bounded so a stop can never fling the tip across the board.
   */
  private draftTipPoints(peer: PeerCursor, d: PeerDraft, now: number, s: number): number[] {
    const pts = d.points;
    const n = pts.length;
    const tx = pts[n - 2] ?? 0;
    const ty = pts[n - 1] ?? 0;
    let st = this.peerDraftTip.get(peer.id);
    if (!st) {
      this.peerDraftTip.set(peer.id, initPeerMotion(tx, ty, now));
      return pts;
    }
    // Push every frame, not just on change: identical samples zero the velocity
    // so a held pen stops gliding instead of coasting on stale speed.
    if (Math.hypot(tx - st.tx, ty - st.ty) > 256 * s) {
      this.peerDraftTip.set(peer.id, initPeerMotion(tx, ty, now));
      return pts;
    }
    pushPeerSample(st, tx, ty, now);
    const age = Math.max(0, (now - st.sampleAt) / 1000);
    if (age < 1 / 120 || age > DRAFT_TIP_LEAD_SEC) return pts;
    const aim = aimPeerMotion(st, now, { leadSec: DRAFT_TIP_LEAD_SEC, maxLead: 48 * s });
    if (aim.x === tx && aim.y === ty) return pts;
    this.peersAnimating = true;
    return [...pts.slice(0, n - 2), aim.x, aim.y];
  }

  /**
   * Hovered PDF hyperlink regions glow softly so the hotspot is visible
   * (and geometry bugs show themselves instead of hiding).
   */
  private drawLinkHover(ctx: CanvasRenderingContext2D): void {
    const rects = this.docMode ? this.linkHoverRects : null;
    if (!rects?.length) return;
    ctx.save();
    ctx.fillStyle = 'rgba(90, 150, 255, 0.22)';
    for (const r of rects) ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.restore();
  }

  private drawPeers(ctx: CanvasRenderingContext2D): void {
    this.peersAnimating = false;
    if (!this.remotePeers.length) return;
    const s = 1 / this.camera.zoom;
    const dt = this.frameDt;
    const reduce = this.reduceMotion;
    const smooth = this.smoothPeerCursors && !reduce;
    // Softer catch-up so a prediction miss on a new sample does not pop.
    const smoothTime = 0.1;
    // Dead-reckon: realtime uses a longer bridge for occasional WS/main-thread stalls.
    const leadSec = smooth ? 0.04 : REALTIME_LEAD_SEC;
    // Realtime pose is already snapped past leadSec — no need for the longer
    // spring-trail hold (0.14s) that kept full-board paints hot on a frozen glyph.
    const holdSec = smooth ? PEER_MOTION_HOLD_SEC : PEER_MOTION_REALTIME_HOLD_SEC;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const myPage = store.currentPageId();
    const boardBg = this.paperFill || store.viewPaperBg();

    for (const peer of this.remotePeers) {
      // Hide cursors of people on another sub-page (missing page → show everywhere).
      if (peer.page != null && peer.page !== myPage) continue;
      // Away (alt-tab, home, minimized): connection alive but not on the board — hide the frozen cursor.
      // Missing flag (old clients) means viewing, so this stays backward compatible.
      if (peer.viewing === false) continue;

      if (peer.draft && peer.draft.points.length >= 4) {
        const d = peer.draft;
        const pts = smooth ? this.draftTipPoints(peer, d, now, s) : d.points;
        if (d.laser) {
          ctx.save();
          ctx.shadowColor = d.stroke;
          ctx.shadowBlur = 18;
          drawPenStroke(ctx, pts, d.strokeWidth, displayInk(d.stroke, boardBg), 1);
          ctx.restore();
        } else {
          drawPenStroke(
            ctx,
            pts,
            d.strokeWidth,
            displayInk(d.stroke, boardBg),
            d.alpha ?? 0.85,
            undefined,
            d.dashed
          );
        }
        // Do not set peersAnimating from a static draft — setPeers already
        // dirties when tip/geometry changes (peerDraftPaintDirty). Keeping the
        // flag hot forced full-board paints after the tip went stable.
        // (draftTipPoints sets it only while dead-reckoning between packets.)
      }

      if (peer.erasePreview) {
        const ep = peer.erasePreview;
        ctx.save();
        ctx.strokeStyle = peer.color;
        ctx.lineWidth = 2 * s;
        ctx.setLineDash([4 * s, 3 * s]);
        ctx.beginPath();
        ctx.arc(ep.x, ep.y, ep.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        // Same as drafts: erase motion dirties via setPeers / samePeerErasePreview.
      }

      if (peer.focus) {
        const fv = this.views.get(peer.focus);
        if (fv && fv.type === 'calculator') {
          ctx.save();
          ctx.strokeStyle = peer.color || '#7c8cff';
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 2.5 * s;
          ctx.setLineDash([]);
          const pad = 4 * s;
          ctx.beginPath();
          ctx.roundRect(fv.x - pad, fv.y - pad, fv.w + pad * 2, fv.h + pad * 2, 14);
          ctx.stroke();
          ctx.restore();
        }
      }

      if (peer.selection?.length) {
        const color = peer.color || '#7c8cff';
        const focusId = peer.focus;
        for (const sid of peer.selection) {
          // Calc focus already draws a soft ring — skip duplicate on that id.
          if (focusId && sid === focusId) {
            const fv = this.views.get(sid);
            if (fv?.type === 'calculator') continue;
          }
          const v = this.views.get(sid);
          if (!v) continue;
          ctx.save();
          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.5;
          ctx.lineWidth = 2.25 * s;
          ctx.setLineDash([]);
          const pad = 3 * s;
          if (v.type === 'pen' || v.type === 'arrow') {
            ctx.strokeRect(v.x - pad, v.y - pad, v.w + pad * 2, v.h + pad * 2);
          } else {
            withShapeRotation(ctx, v, () => {
              ctx.beginPath();
              ctx.roundRect(v.x - pad, v.y - pad, v.w + pad * 2, v.h + pad * 2, 8 * s);
              ctx.stroke();
            });
          }
          ctx.restore();
        }
      }

      if (peer.x === null || peer.y === null) continue;
      let pos = this.peerLerp.get(peer.id);
      if (!pos) {
        pos = initPeerMotion(peer.x, peer.y, now);
        this.peerLerp.set(peer.id, pos);
      }

      if (smooth) {
        // Age-based dead-reckon (no between-packet retract) + soft spring.
        const aim = aimPeerMotion(pos, now, { leadSec, maxLead: 14 * s });
        stepPeerMotion(pos, aim.x, aim.y, now, dt, smoothTime);
      } else if (reduce) {
        snapPeerMotionToSample(pos);
      } else {
        // Realtime: short dead-reckon, no spring trail — bridges WS gaps
        // without the laggy smooth-follow delay.
        applyRealtimePeerPose(pos, now, { leadSec, maxLead: 14 * s });
      }

      const screen = this.worldToScreen(pos.x, pos.y);
      const edgePad = 40;
      const onScreen =
        screen.x >= edgePad &&
        screen.x <= this.w - edgePad &&
        screen.y >= edgePad &&
        screen.y <= this.h - edgePad;
      if (!onScreen) continue;

      // Hold frames between awareness packets so brief gaps do not freeze the
      // glyph at packet rate (realtime uses dead-reckon; smooth uses spring).
      if (!reduce && peerMotionShouldAnimate(pos, now, holdSec)) this.peersAnimating = true;
      // Glyph + name paint on the cursor layer (paintPeerCursors) — above DOM
      // player cards. Drafts/selections above stay here (board content).
    }

    // Laser-pointer trails (own + peers whose draft just cleared): glowing,
    // fading, never shapes. Expired entries drop; live ones keep frames hot.
    if (this.laserFades.size) {
      for (const [k, f] of [...this.laserFades]) {
        const left = f.until - now;
        if (left <= 0 || f.points.length < 4) {
          this.laserFades.delete(k);
          continue;
        }
        const a = Math.max(0, Math.min(1, left / LASER_FADE_MS));
        ctx.save();
        ctx.shadowColor = f.stroke;
        ctx.shadowBlur = 18;
        drawPenStroke(ctx, f.points, f.strokeWidth, displayInk(f.stroke, boardBg), a);
        ctx.restore();
        this.peersAnimating = true;
      }
      this.dirty = true;
    }
  }

  /**
   * Peer cursor glyphs on the transparent top layer (screen px, constant
   * size). Reads the poses drawPeers stepped this frame — never steps twice.
   * Same visibility rules (page, away, viewport) so both layers agree.
   */
  private paintPeerCursors(): void {
    const cc = this.cursorCanvas;
    const cctx = this.cursorCtx;
    if (!cc || !cctx) return;
    try {
      cctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      cctx.clearRect(0, 0, this.w, this.h);
      if (!this.remotePeers.length) return;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const myPage = store.currentPageId();
      const outline = peerToolOutline(this.paperFill || store.viewPaperBg());
      const glyph = 20;
      for (const peer of this.remotePeers) {
        if (peer.page != null && peer.page !== myPage) continue;
        if (peer.viewing === false) continue;
        if (peer.x === null || peer.y === null) continue;
        let pos = this.peerLerp.get(peer.id);
        if (!pos) {
          pos = initPeerMotion(peer.x, peer.y, now);
          this.peerLerp.set(peer.id, pos);
        }
        const screen = this.worldToScreen(pos.x, pos.y);
        const edgePad = 40;
        if (screen.x < edgePad || screen.x > this.w - edgePad || screen.y < edgePad || screen.y > this.h - edgePad) {
          continue;
        }
        const fill = peer.color || '#7c8cff';
        const icon = peerToolIcon(peer.tool);
        cctx.save();
        cctx.translate(screen.x, screen.y);
        paintPeerToolGlyph(cctx, icon, glyph, fill, outline, 1.4);
        cctx.font = `500 11px ${BOARD_TYPEFACE}`;
        cctx.textAlign = 'left';
        cctx.textBaseline = 'bottom';
        cctx.fillStyle = fill;
        cctx.fillText(peer.name, glyph * 0.62, -glyph * 0.48);
        cctx.restore();
      }
    } catch {
      /* cursor layer never breaks paint */
    }
  }

  /** Edge name pills for peers off-screen or on another sub-page. */
  private drawPeerMirrors(ctx: CanvasRenderingContext2D): void {
    if (!this.remotePeers.length) return;
    const { w, h } = this;
    const edgePad = 36;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const myPage = store.currentPageId();
    const pages = store.listPages();
    const reduce = this.reduceMotion;
    const smooth = this.smoothPeerCursors && !reduce;
    const holdSec = smooth ? PEER_MOTION_HOLD_SEC : PEER_MOTION_REALTIME_HOLD_SEC;

    for (const peer of this.remotePeers) {
      if (peer.x === null || peer.y === null) continue;
      // ponytail: other page → no mirror pill, only PageBar dot
      if (peer.page != null && peer.page !== myPage) continue;
      const samePage = peer.page == null || peer.page === myPage;

      // Prefer the pose drawPeers already stepped this frame. Stepping again
      // ran the spring at 2× and made remote cursors look choppy. Only advance
      // here for away peers (drawPeers skips them before the spring).
      let pos = this.peerLerp.get(peer.id);
      if (!pos) {
        pos = initPeerMotion(peer.x, peer.y, now);
        this.peerLerp.set(peer.id, pos);
      }
      if (peer.viewing === false) {
        if (smooth) {
          const aim = aimPeerMotion(pos, now, { leadSec: 0.04, maxLead: 14 / this.camera.zoom });
          stepPeerMotion(pos, aim.x, aim.y, now, this.frameDt, 0.1);
        } else if (reduce) {
          snapPeerMotionToSample(pos);
        } else {
          applyRealtimePeerPose(pos, now, {
            leadSec: REALTIME_LEAD_SEC,
            maxLead: 14 / this.camera.zoom,
          });
        }
      }

      const screen = this.worldToScreen(pos.x, pos.y);
      const onScreen =
        screen.x >= edgePad &&
        screen.x <= w - edgePad &&
        screen.y >= edgePad &&
        screen.y <= h - edgePad;
      if (samePage && onScreen) continue;

      const cx = w / 2;
      const cy = h / 2;
      const dx = screen.x - cx;
      const dy = screen.y - cy;
      let edgeX = screen.x;
      let edgeY = screen.y;
      if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) {
        const halfW = w / 2 - edgePad;
        const halfH = h / 2 - edgePad;
        const scale = Math.min(halfW / Math.abs(dx), halfH / Math.abs(dy));
        edgeX = cx + dx * scale;
        edgeY = cy + dy * scale;
      } else {
        edgeX = w - edgePad;
        edgeY = cy;
      }

      const fill = peer.color || '#7c8cff';
      const alpha = peer.viewing === false ? 0.72 : 1;
      const pageIdx = peer.page ? pages.indexOf(peer.page) + 1 : 1;
      const pageSuffix = !samePage && pageIdx > 0 ? ` · ${pageIdx}` : '';
      const label = peer.name + pageSuffix;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(edgeX, edgeY);
      ctx.font = `600 11px ${BOARD_TYPEFACE}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tw = ctx.measureText(label).width;
      const pillPadX = 8;
      const pillH = 22;
      const pillW = tw + pillPadX * 2;
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(-pillW / 2, -pillH / 2, pillW, pillH, pillH / 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(label, 0, 0);
      ctx.restore();
      // Only keep the loop alive while the pill still needs motion frames —
      // static away/off-screen labels must not force full-board paints forever.
      if (!reduce && peerMotionShouldAnimate(pos, now, holdSec)) this.peersAnimating = true;
    }
  }

  private drawGrid(ctx: CanvasRenderingContext2D, color: string): void {
    const { x: cx, y: cy, zoom: z } = this.camera;
    const w = this.w / z;
    const h = this.h / z;
    const x0 = cx - w / 2;
    const y0 = cy - h / 2;
    let step = 50;
    while (step * z < 48) step *= 5;
    while (step * z > 240) step /= 5;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1 / z;
    ctx.beginPath();
    for (let x = Math.floor(x0 / step) * step; x <= x0 + w; x += step) {
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y0 + h);
    }
    for (let y = Math.floor(y0 / step) * step; y <= y0 + h; y += step) {
      ctx.moveTo(x0, y);
      ctx.lineTo(x0 + w, y);
    }
    ctx.stroke();
  }

  /** Orbit look for tool overlays (lasso, marquee): live Orbit paper, motion or not. */
  orbitStyleOn(): boolean {
    const paper = this.paperTo || store.viewPaperBg();
    return orbitPaperActive(paper, paper);
  }

  /** Orbit board effects run only on live Orbit paper and never under reduced motion. */
  orbitFxOn(): boolean {
    const paper = this.paperTo || store.viewPaperBg();
    return !this.reduceMotion && orbitPaperActive(paper, paper);
  }

  /** Pen tip moved: shed a little stardust (Orbit only). */
  orbitSprinkle(x0: number, y0: number, x1: number, y1: number, color: string): void {
    if (!this.orbitFxOn()) return;
    this.orbitFx.sprinkle(x0, y0, x1, y1, this.camera.zoom, color);
    this.dirty = true;
  }

  private drawOrbitGrid(ctx: CanvasRenderingContext2D): void {
    const { x: cx, y: cy, zoom: z } = this.camera;
    drawOrbitDotGrid(ctx, { cx, cy, zoom: z, viewW: this.w, viewH: this.h });
  }

  /**
   * Orbit: when the selection changes, corner brackets lock onto it with a size
   * readout (ORBIT_LOCK_MS), then fade. Keeps the RAF dirty only while it runs.
   */
  private drawSelectionLock(ctx: CanvasRenderingContext2D, orbit: boolean): void {
    this.orbitLockLive = false;
    const key = this.selection.size ? [...this.selection].join('|') : '';
    const now = performance.now();
    if (key !== this.orbitSelKey) {
      this.orbitSelKey = key;
      this.orbitSelT0 = now;
    }
    if (!orbit || !key || this.reduceMotion) return;
    const t = (now - this.orbitSelT0) / ORBIT_LOCK_MS;
    if (t >= 1) return;
    const s = 1 / this.camera.zoom;
    const pad = 6 * s;
    const label = (w: number, h: number, n: number) =>
      `${n > 1 ? `${n} OBJ \u00b7 ` : ''}${Math.round(w)} \u00d7 ${Math.round(h)}`;
    const box = this.selection.size > 1 ? this.selectionBounds() : null;
    const one = this.selection.size === 1 ? this.views.get(key) : undefined;
    if (box) {
      drawOrbitLock(
        ctx,
        { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 },
        t,
        s,
        label(box.w, box.h, this.selection.size)
      );
    } else if (one) {
      withShapeRotation(ctx, one, () => {
        drawOrbitLock(
          ctx,
          { x: one.x - pad, y: one.y - pad, w: one.w + pad * 2, h: one.h + pad * 2 },
          t,
          s,
          label(one.w, one.h, 1)
        );
      });
    } else {
      return;
    }
    this.orbitLockLive = true;
  }

  private drawSelection(ctx: CanvasRenderingContext2D): void {
    const orbit = orbitPaperActive(this.paperTo || store.viewPaperBg(), this.paperFill || store.viewPaperBg());
    // Text/graph editors hide selection chrome; calculator keeps it so the
    // on-object keypad can still be resized/rotated like other board shapes.
    if (this.editing && !this.calcGeometryInteractive()) {
      this.orbitLockLive = false;
      return;
    }
    if (this.active !== 'select' && this.override !== 'select') {
      this.orbitLockLive = false;
      return;
    }
    this.drawSelectionLock(ctx, orbit);
    const s = 1 / this.camera.zoom;
    const pad = 2 * s;
    const line = 1.5 * s;
    const hr = handleDrawRadiusScale() * s;
    const handleFill = orbit ? ORBIT_DRAW.handleFill : '#ffffff';
    ctx.save();
    ctx.lineJoin = 'round';
    // ponytail: multi-select → thick group + thin solid per-object, same color, zoom-stable
    if (this.selection.size > 1) {
      // thin per-object — solid, same color as group, zoom-stable
      for (const id of this.selection) {
        const v = this.views.get(id);
        if (!v) continue;
        const aabb = v.type === 'pen' || v.type === 'arrow' ? { x: v.x, y: v.y, w: v.w, h: v.h } : rotatedAabb(v);
        const x = aabb.x - pad * 0.7;
        const y = aabb.y - pad * 0.7;
        const w = aabb.w + pad * 1.4;
        const h = aabb.h + pad * 1.4;
        ctx.strokeStyle = COLORS.selection;
        ctx.lineWidth = 1.15 * s;
        ctx.strokeRect(x, y, w, h);
      }
      const box = this.selectionBounds();
      if (box) {
        const x = box.x - pad;
        const y = box.y - pad;
        const w = box.w + pad * 2;
        const h = box.h + pad * 2;
        ctx.strokeStyle = orbit ? ORBIT_DRAW.selectionUnder : 'rgba(28, 28, 26, 0.7)';
        ctx.lineWidth = 3.2 * s;
        ctx.strokeRect(x, y, w, h);
        ctx.strokeStyle = COLORS.selection;
        ctx.lineWidth = 2.4 * s;
        ctx.strokeRect(x, y, w, h);
        const hasUnlocked = [...this.selection].some((id) => !this.views.get(id)?.locked);
        if (hasUnlocked) {
          for (const [fx, fy] of Object.values(HANDLE_POS)) {
            const hx = box.x + fx * box.w;
            const hy = box.y + fy * box.h;
            ctx.beginPath();
            ctx.arc(hx, hy, hr, 0, Math.PI * 2);
            ctx.fillStyle = handleFill;
            ctx.fill();
            ctx.strokeStyle = COLORS.selection;
            ctx.lineWidth = 1.5 * s;
            ctx.stroke();
          }
          // group rotation handle
          const topMid = readPrefs().rotateHandleTop;
          const rp = rotateHandleOnBox(box, ROTATE_HANDLE_OFFSET_PX * s, topMid);
          this.paintRotateKnob(ctx, rp.x, rp.y, hr, s, topMid);
        }
      }
      ctx.restore();
      return;
    }
    for (const id of this.selection) {
      const v = this.views.get(id);
      if (!v) continue;
      withShapeRotation(ctx, v, () => {
        const x = v.x - pad;
        const y = v.y - pad;
        const w = v.w + pad * 2;
        const h = v.h + pad * 2;
        ctx.strokeStyle = orbit ? ORBIT_DRAW.selectionUnder : 'rgba(28, 28, 26, 0.5)';
        ctx.lineWidth = line + 1.25 * s;
        ctx.strokeRect(x, y, w, h);
        ctx.strokeStyle = COLORS.selection;
        ctx.lineWidth = line;
        ctx.strokeRect(x, y, w, h);

        if (this.selection.size === 1 && !v.locked) {
          for (const [fx, fy] of Object.values(HANDLE_POS)) {
            const hx = v.x + fx * v.w;
            const hy = v.y + fy * v.h;
            ctx.beginPath();
            ctx.arc(hx, hy, hr, 0, Math.PI * 2);
            ctx.fillStyle = handleFill;
            ctx.fill();
            ctx.strokeStyle = COLORS.selection;
            ctx.lineWidth = 1.5 * s;
            ctx.stroke();
          }
          // Rotation handle — top-middle (default) or legacy corner.
          // Audio has none (the DOM card stays axis-aligned, not hittable).
          if (v.type !== 'audio') {
            const topMid = readPrefs().rotateHandleTop;
            const local = rotateHandleLocal(v.w, v.h, ROTATE_HANDLE_OFFSET_PX * s, topMid);
            this.paintRotateKnob(ctx, v.x + local.x, v.y + local.y, hr, s, topMid);
          }
          // ponytail: tables get FigJam-style [+]/[−] pills (push/pop row / column) + active-cell frame
          if (v.type === 'table') {            for (const p of this.tablePlusPills(v)) {
              const px = v.x + p.lx;
              const py = v.y + p.ly;
              ctx.beginPath();
              ctx.arc(px, py, p.r, 0, Math.PI * 2);
              ctx.fillStyle = handleFill;
              ctx.fill();
              ctx.strokeStyle = COLORS.selection;
              ctx.lineWidth = 1.5 * s;
              ctx.stroke();
              const g = p.r * 0.45;
              ctx.strokeStyle = COLORS.selection;
              ctx.lineWidth = 2 * s;
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(px - g, py);
              ctx.lineTo(px + g, py);
              if (p.kind === 'row' || p.kind === 'col') {
                ctx.moveTo(px, py - g);
                ctx.lineTo(px, py + g);
              }
              ctx.stroke();
            }
            const a = this.tableActive.get(id);
            if (a) {
              const cr = tableCellRect(v, a.r, a.c);
              ctx.strokeStyle = COLORS.selection;
              ctx.lineWidth = 2 * s;
              ctx.strokeRect(cr.x + 1, cr.y + 1, cr.w - 2, cr.h - 2);
            }
          }
          // Free arrows: waypoint dots for reshape (glued arrows keep auto
          // curve; grouped arrows are rigid — whole-group ops only).
          if (v.type === 'arrow' && !v.fromId && !v.toId && !v.groupId) {
            const wps = arrowWaypoints(v);
            if (wps) {
              for (const p of wps) {
                ctx.beginPath();
                ctx.arc(p.x, p.y, hr * 0.8, 0, Math.PI * 2);
                ctx.fillStyle = handleFill;
                ctx.fill();
                ctx.strokeStyle = COLORS.selection;
                ctx.lineWidth = 1.5 * s;
                ctx.stroke();
              }
            }
            // Hovering the shaft previews the insert point (ring, no fill).
            const prev = this.arrowInsertPreview;
            if (prev && prev.shapeId === id && arrowWaypoints(v)) {
              ctx.beginPath();
              ctx.arc(prev.x, prev.y, hr, 0, Math.PI * 2);
              ctx.strokeStyle = COLORS.selection;
              ctx.lineWidth = 1.5 * s;
              ctx.stroke();
            }
          }
        }
      });
    }
    ctx.restore();
  }

  /**
   * Paint selection rotate affordance at world (x,y).
   * Brand-new Lucide-style rotate-cw SVG for BOTH top-middle and legacy corner —
   * legacy swirl / hand-arc paths abandoned (not morphed).
   */
  private paintRotateKnob(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    hr: number,
    s: number,
    _topMiddle: boolean
  ): void {
    const bg = store.viewPaperBg();
    const rotTheme = themeFor(bg);
    const rotStroke = rotTheme.text;
    const rotFill = withAlpha(bg, 0.94);
    ctx.save();
    ctx.translate(x, y);
    // Soft disc so the glyph stays readable on dark and light boards.
    ctx.fillStyle = rotFill;
    ctx.strokeStyle = withAlpha(rotStroke, 0.35);
    ctx.lineWidth = 1.35 * s;
    ctx.beginPath();
    ctx.arc(0, 0, hr * ROTATE_CW_DISC_RADIUS_SCALE, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    strokeRotateCwIcon(ctx, hr * ROTATE_CW_ICON_RADIUS_SCALE, rotStroke, s);
    ctx.restore();
  }

  private drawAlignGuides(ctx: CanvasRenderingContext2D): void {
    if (!this.snapGuides.length) return;
    const s = 1 / this.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 1 * s;
    ctx.setLineDash([4 * s, 4 * s]);
    for (const g of this.snapGuides) {
      ctx.beginPath();
      if (g.orientation === 'v') {
        ctx.moveTo(g.pos, g.a0);
        ctx.lineTo(g.pos, g.a1);
      } else {
        ctx.moveTo(g.a0, g.pos);
        ctx.lineTo(g.a1, g.pos);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    // small dots at ends
    ctx.fillStyle = COLORS.selection;
    for (const g of this.snapGuides) {
      ctx.beginPath();
      if (g.orientation === 'v') {
        ctx.arc(g.pos, g.a0, 2 * s, 0, Math.PI * 2);
        ctx.arc(g.pos, g.a1, 2 * s, 0, Math.PI * 2);
      } else {
        ctx.arc(g.a0, g.pos, 2 * s, 0, Math.PI * 2);
        ctx.arc(g.a1, g.pos, 2 * s, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    ctx.restore();
  }

  private drawPorts(ctx: CanvasRenderingContext2D): void {
    if (this.editing) return;
    const s = 1 / this.camera.zoom;
    const connectingActive = !!this.connecting;
    let showFor: string[] = [];
    if (connectingActive) {
      for (const [id, v] of this.views) {
        if (v.locked || v.type === 'pen' || v.type === 'arrow') continue;
        if (!store.isOnActivePage(id)) continue;
        showFor.push(id);
      }
    } else {
      if (this.active !== 'select' && this.override !== 'select') return;
      if (!this.selection.size) return;
      // ponytail: show arrow ports always for selected, not only on hover — smaller, different tone than frame handles
      showFor = [...this.selection];
    }
    const off = 18 * s;
    for (const id of showFor) {
      const v = this.views.get(id);
      if (!v || v.locked) continue;
      if (v.type === 'pen' || v.type === 'arrow') continue;
      for (const port of EDGE_PORTS) {
        const p = portPos(v, port as PortId, off);
        const isHover = this.hoverPort?.shapeId === id && this.hoverPort?.port === port;
        const isFrom = this.connecting?.fromId === id && this.connecting?.fromPort === port;
        const hot = isHover || isFrom;
        ctx.save();
        ctx.fillStyle = hot ? '#ffffff' : withAlpha(COLORS.selection, 0.62);
        ctx.strokeStyle = hot ? COLORS.selection : 'rgba(255,255,255,0.78)';
        ctx.lineWidth = 1.2 * s;
        const r = connectingActive ? (hot ? 4.2 * s : 3.1 * s) : hot ? 3.6 * s : 2.65 * s;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  private drawConnecting(ctx: CanvasRenderingContext2D): void {
    if (!this.connecting) return;
    const fromV = this.views.get(this.connecting.fromId);
    if (!fromV) return;
    const a = portPos(fromV, this.connecting.fromPort, 0);
    const b = this.connecting.cur;
    let bx = b.x, by = b.y;
    let toPort: PortId | null = null;
    if (this.hoverPort) {
      const hv = this.views.get(this.hoverPort.shapeId);
      if (hv) {
        const hp = portPos(hv, this.hoverPort.port, 0);
        bx = hp.x; by = hp.y;
        toPort = this.hoverPort.port;
      }
    }
    const s = 1 / this.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = COLORS.selection;
    ctx.lineWidth = 2 * s;
    ctx.setLineDash([6 * s, 4 * s]);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const fromDir = worldPortDir(this.connecting.fromPort, shapeRotation(fromV));
    const dist = Math.hypot(bx - a.x, by - a.y);
    const off = Math.min(80, dist * 0.35);
    let c1x = a.x + fromDir.x * off, c1y = a.y + fromDir.y * off;
    let c2x = bx, c2y = by;
    let endAng = Math.atan2(by - a.y, bx - a.x);
    if (toPort) {
      const hv = this.views.get(this.hoverPort!.shapeId);
      const toDir = worldPortDir(toPort, hv ? shapeRotation(hv) : 0);
      c2x = bx + toDir.x * off;
      c2y = by + toDir.y * off;
      endAng = Math.atan2(by - c2y, bx - c2x);
    } else {
      const mx = (a.x + bx) / 2, my = (a.y + by) / 2;
      const dx = bx - a.x, dy = by - a.y, len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len, ny = dx / len;
      const bend = Math.min(30, len * 0.15);
      c1x = mx + nx * bend * 0.5; c1y = my + ny * bend * 0.5;
      c2x = c1x; c2y = c1y;
      endAng = Math.atan2(by - c1y, bx - c1x);
    }
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    if (toPort) ctx.bezierCurveTo(c1x, c1y, c2x, c2y, bx, by);
    else ctx.quadraticCurveTo(c1x, c1y, bx, by);
    ctx.stroke();
    ctx.setLineDash([]);
    const head = 10 * s;
    const hx1f = bx - head * Math.cos(endAng - 0.42), hy1f = by - head * Math.sin(endAng - 0.42);
    const hx2f = bx - head * Math.cos(endAng + 0.42), hy2f = by - head * Math.sin(endAng + 0.42);
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(hx1f, hy1f);
    ctx.lineTo(hx2f, hy2f);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    if (this.hoverPort) {
      const hv = this.views.get(this.hoverPort.shapeId);
      if (hv) {
        const hp = portPos(hv, this.hoverPort.port, 0);
        ctx.fillStyle = withAlpha(COLORS.selection, 0.25);
        ctx.beginPath();
        ctx.arc(hp.x, hp.y, 10 * s, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  private emitStats(): void {
    const z = Math.round(this.camera.zoom * 100);
    const n = this.views.size;
    const key = z + ':' + n;
    if (key !== this.lastStats) {
      this.lastStats = key;
      this.events.onStats?.({ zoom: this.camera.zoom, shapes: n });
    }
  }
}
