import type { Engine } from './Engine';
import * as store from '../core/store';
import { COLORS, displayInk, withAlpha, hasFill, type PortId, connectedArrowGeometry, arrowBounds, withArrowVisualBounds } from '../core/shapes';
import { drawPenStroke, intersects, normalizeBox, pointInShape, polylineDistance, pressureVaries, rollDieValue, figurePolygon,
 NON_ERASABLE_TYPES, AUDIO_MIN_W, AUDIO_MIN_H, projectArrowInsert, insertArrowWaypoint } from '../core/shapes';
import type { FigureKind } from '../core/shapes';
import { TABLE_CELL_H, TABLE_CELL_W, TABLE_DEFAULT_COLS, TABLE_DEFAULT_ROWS, normalizeTableCells, shiftTableDivider, hostRiderIds, stackOrderIndex, tableGrid, mapAlongTableFractions, RIDER_HOST_TYPES } from '../core/shapes';
import type { ShapeBox, ShapeView } from '../core/shapes';
import { isOrbitPaper } from '../core/orbit';
import { ORBIT_DRAW } from '../core/orbitDraw';
import { drawOrbitEraser, drawOrbitLasso, drawOrbitMarquee } from './orbitField';
import { effectivePen, RECT_CORNER_RADIUS, settings, shapeFillValue, shapeStrokeValue } from '../core/settings';
import { createStrokeSmoother, type StrokeSmoother } from '../core/strokeSmooth';
import { simplifyStroke, quantizePoints } from '../core/pointsSpace';
import { readPrefs } from '../core/prefs';
import { readLocale } from '../core/locale';
import { t } from '../ui/i18n';
import { recognizeStroke } from '../core/recognize';
import { degToRad, groupResizeMember, mapShapeThroughHostResize, mapShapeThroughLocalMap, reanchorRotatedResize, rotateShapeAround, shapeRotation, snapRotationDeg, worldToLocal, localToWorld, AngleDwell, ANGLE_DWELL_MS } from '../core/transform';
import { visualBox } from '../core/align';
import { publishDraft, publishErasePreview } from '../net';
import { clampCalcSize, CALC_REF_W, CALC_REF_H } from '../core/calcGeometry';
import { defaultCalcPersisted, shapeFieldsFromPersisted } from '../core/calcEngine';
import { dragThresholdPx } from '../core/pointerEnv';

/** Rebake free-arrow AABB from the painted curve whenever points change. */
function bakedArrowGeom<T extends { points?: number[] }>(
  style: Pick<ShapeView, 'type' | 'strokeWidth' | 'arrowHead'>,
  patch: T
): T | (T & { x: number; y: number; w: number; h: number }) {
  if (style.type !== 'arrow' || !patch.points || patch.points.length < 4) return patch;
  return withArrowVisualBounds(style, patch);
}

/** Square a drag box around the original anchor (handles upward / leftward Shift draws). */
function squareFromAnchor(start: { x: number; y: number }, cur: { x: number; y: number }): ShapeBox {
  const dx = cur.x - start.x;
  const dy = cur.y - start.y;
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return {
    x: dx < 0 ? start.x - side : start.x,
    y: dy < 0 ? start.y - side : start.y,
    w: side,
    h: side,
  };
}

export type ToolId =
  | 'select'
  | 'lasso'
  | 'pan'
  | 'pen'
  | 'rect'
  | 'ellipse'
  | 'sticky'
  | 'text'
  | 'arrow'
  | 'eraser'
  | 'graph'
  | 'calculator'
  | 'diamond'
  | 'frame'
  | 'triangle'
  | 'parallelogram'
  | 'hexagon'
  | 'cylinder'
  | 'terminator'
  | 'subroutine'
  | 'display'
  | 'table'
  | 'flashcard'
  | 'die'
  | 'star'
  | 'pentagon'
  | 'octagon'
  | 'cross'
  | 'comment'
  | 'stamp';

export interface PointerInfo {
  screen: { x: number; y: number };
  world: { x: number; y: number };
  shift: boolean;
  alt?: boolean;
  pressure?: number;
  /** `pen` / `touch` / `mouse` — only stylus gets variable-width strokes. */
  pointerType?: string;
}

export abstract class Tool {
  abstract readonly id: ToolId;
  cursor = 'crosshair';
  onHover(_engine: Engine, _p: PointerInfo): void {}
  onDown(_engine: Engine, _p: PointerInfo): void {}
  onMove(_engine: Engine, _p: PointerInfo): void {}
  onUp(_engine: Engine, _p: PointerInfo): void {}
  cancel(_engine: Engine): void {}
  render(_engine: Engine, _ctx: CanvasRenderingContext2D): void {}
}

export const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type HandleId = (typeof HANDLES)[number];

const HANDLE_CURSORS: Record<HandleId, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
};

/** Screen-space ring order (45° steps, clockwise from east). */
const HANDLE_RING: HandleId[] = ['e', 'se', 's', 'sw', 'w', 'nw', 'n', 'ne'];

function rotatedHandleCursor(handle: HandleId, rotDeg: number): string {
  const idx = HANDLE_RING.indexOf(handle);
  if (idx < 0) return HANDLE_CURSORS[handle];
  const steps = ((Math.round(rotDeg / 45) % 8) + 8) % 8;
  return HANDLE_CURSORS[HANDLE_RING[(idx + steps) % 8]];
}

export class SelectTool extends Tool {
  readonly id = 'select';
  cursor = 'default';
  private mode: 'idle' | 'move' | 'marquee' | 'rotate' | 'tablediv' | 'tableedge' | 'vertex' = 'idle';
  private resizing: { shapeId: string; handle: HandleId } | null = null;
  private groupResizing: HandleId | null = null;
  private groupOrigBox: ShapeBox | null = null;
  private start = { x: 0, y: 0 };
  private moved = 0;
  private originals = new Map<string, ShapeView>();
  /** annotations riding on a moved image, snapshotted at drag start */
  private stuck = new Map<string, ShapeView>();
  /**
   * Snap candidates for the current move gesture, indexed once at the first
   * move. Guides span the whole board, so per-move spatial filtering missed
   * far-away targets; the non-moving board is static mid-gesture, so one
   * full collection per drag is both exact and cheaper (O(log N) per move).
   */
  private snapBoxes: import('../core/align').EdgeIndex | null = null;
  private marquee: ShapeBox | null = null;
  private rotateStartAngle = 0;
  private rotateOrigDeg = 0;
  /** Hold-still dwell: 2s on one spot releases the axis magnet for this turn. */
  private rotateDwell = new AngleDwell();
  /** Fires the release even when a still pointer sends no moves (preview jumps at once). */
  private dwellTimer: ReturnType<typeof setTimeout> | null = null;
  private dwellEngine: Engine | null = null;
  private dwellLastP: PointerInfo | null = null;

  private clearDwellTimer(): void {
    if (this.dwellTimer !== null) {
      clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }
    this.dwellEngine = null;
    this.dwellLastP = null;
  }

  private restartRotateDwellTimer(engine: Engine, p: PointerInfo): void {
    this.clearDwellTimer();
    this.dwellEngine = engine;
    this.dwellLastP = p;
    this.dwellTimer = setTimeout(() => {
      this.dwellTimer = null;
      const eng = this.dwellEngine;
      const lp = this.dwellLastP;
      if (!eng || !lp || this.mode !== 'rotate') return;
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      if (this.rotateDwell.expire(nowMs)) {
        this.applyRotate(eng, lp, true);
        eng.setDirty();
      }
    }, ANGLE_DWELL_MS);
  }
  /** Dragging an interior table grid divider (resizes columns/rows by fractions). */
  private tableDiv: {
    shapeId: string;
    kind: 'col' | 'row';
    index: number;
    fracs: number[];
    span: number;
    startX: number;
    startY: number;
  } | null = null;
  /**
   * Dragging a table's outer border (resizes the edge row/column + the box;
   * other cells keep absolute size). Local frame is frozen at drag start.
   */
  private tableEdge: {
    shapeId: string;
    edge: 'n' | 's' | 'w' | 'e';
    orig: { x: number; y: number; w: number; h: number; rotation?: number };
    colW: number[];
    rowH: number[];
    startX: number;
    startY: number;
  } | null = null;
  /**
   * Press landed on an unselected tray host (table / photo / PDF / frame):
   * it got selected and the drag marquees — a tap must not clear the selection.
   */
  private downSelectedContainer = false;
  /**
   * Dragging an arrow waypoint dot (single-selected free arrow). BBox
   * corners win over endpoint dots (resize covers endpoints); middle
   * waypoints reshape here. `base` is the drag-start points (post-insert
   * when the press created the dot); originals keep the pre-gesture copy
   * so cancel also removes a just-inserted dot.
   */
  private vertexDrag: { shapeId: string; index: number; base: number[] } | null = null;
  /** Last vertex-drag release (double-click delete guard: drags don't delete). */
  lastVertexUp: { t: number; moved: number } | null = null;
  /** Last click-insert timestamp (a fresh dot's own double-click must not delete it). */
  lastInsertAt = 0;

  onHover(engine: Engine, p: PointerInfo): void {
    if (this.mode !== 'idle') return;
    // Insert preview is recomputed every idle frame; a transition either way
    // dirties exactly one repaint so the ring never lags or lingers.
    const hadPreview = engine.arrowInsertPreview !== null;
    engine.arrowInsertPreview = null;
    if (engine.hitTablePlus(p.world.x, p.world.y)) {
      engine.setCursor('pointer');
      return;
    }
    if (engine.hitRotateHandle(p.screen.x, p.screen.y)) {
      engine.setCursor('grab');
      return;
    }
    const h = engine.hitHandle(p.screen.x, p.screen.y);
    if (h) {
      const v = engine.views.get(h.shapeId);
      engine.setCursor(rotatedHandleCursor(h.handle, shapeRotation(v ?? {})));
      return;
    }
    if (engine.selection.size === 1 && engine.hitArrowVertex(p.screen.x, p.screen.y)) {
      engine.setCursor('grab');
      if (hadPreview) engine.setDirty();
      return;
    }
    // Hovering a free arrow shaft previews the insert point (system cursor
    // hides, ring dot shows); a press commits + drags it in one gesture.
    if (engine.selection.size === 1) {
      const sv = engine.views.get([...engine.selection][0]);
      if (sv && sv.type === 'arrow' && !sv.locked && !sv.fromId && !sv.toId && !sv.groupId) {
        const z = engine.camera.zoom;
        const found = projectArrowInsert(sv, p.world.x, p.world.y, 12 / z, 14 / z);
        if (found) {
          engine.arrowInsertPreview = { shapeId: sv.id, x: found.x, y: found.y };
          engine.setCursor('none');
          engine.setDirty();
          return;
        }
      }
    }
    if (hadPreview) engine.setDirty();
    const div = engine.hitTableDivider(p.world.x, p.world.y);
    if (div) {
      engine.setCursor(div.kind === 'col' ? 'ew-resize' : 'ns-resize');
      return;
    }
    const edge = engine.hitTableEdge(p.world.x, p.world.y);
    if (edge) {
      engine.setCursor(edge.edge === 'e' || edge.edge === 'w' ? 'ew-resize' : 'ns-resize');
      return;
    }
    const port = engine.hitPort(p.screen.x, p.screen.y);
    if (port && engine.selection.has(port.shapeId)) {
      engine.setCursor('crosshair');
      return;
    }
    const hit = engine.hitTest(p.world.x, p.world.y);
    const bounds = engine.selectionBounds();
    const inside =
      !!bounds &&
      p.world.x >= bounds.x &&
      p.world.x <= bounds.x + bounds.w &&
      p.world.y >= bounds.y &&
      p.world.y <= bounds.y + bounds.h;
    engine.setCursor(hit || inside ? 'move' : engine.toolCursor());
  }

  onDown(engine: Engine, p: PointerInfo): void {
    this.start = p.world;
    this.moved = 0;
    this.mode = 'idle';
    this.marquee = null;
    engine.arrowInsertPreview = null;
    this.originals.clear();
    this.stuck.clear();
    this.snapBoxes = null;
    store.beginGesture();
    const rotHit = engine.hitRotateHandle(p.screen.x, p.screen.y);
    if (rotHit) {
      // easter egg — triple click on rotation handle (spawn at live knob world pos)
      const origin = engine.rotateHandleWorldPos(rotHit) ?? p.world;
      engine.handleRotateClick(origin.x, origin.y);
      if (rotHit === '__group__') {
        const box = engine.selectionBounds();
        if (!box) return;
        this.mode = 'rotate';
        this.groupOrigBox = box;
        for (const id of engine.selection) {
          const vv = engine.views.get(id);
          if (vv) this.originals.set(id, { ...vv, points: vv.points ? [...vv.points] : undefined });
        }
        this.snapshotRiders(engine);
        const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
        this.rotateStartAngle = Math.atan2(p.world.y - c.y, p.world.x - c.x);
        this.rotateOrigDeg = 0;
        this.rotateDwell.reset();
        this.clearDwellTimer();
        return;
      }
      const v = engine.views.get(rotHit);
      if (v && !v.locked) {
        this.mode = 'rotate';
        this.originals.set(rotHit, { ...v, points: v.points ? [...v.points] : undefined });
        this.snapshotRiders(engine);
        const c = { x: v.x + v.w / 2, y: v.y + v.h / 2 };
        this.rotateStartAngle = Math.atan2(p.world.y - c.y, p.world.x - c.x);
        this.rotateOrigDeg = shapeRotation(v);
        this.rotateDwell.reset();
        this.clearDwellTimer();
        engine.setSelection([rotHit]);
        return;
      }
    }
    const h = engine.hitHandle(p.screen.x, p.screen.y);
    if (h) {
      if (h.shapeId === '__group__') {
        this.groupResizing = h.handle;
        this.groupOrigBox = engine.selectionBounds();
        for (const id of engine.selection) {
          const v = engine.views.get(id);
          if (v) this.originals.set(id, { ...v, points: v.points ? [...v.points] : undefined });
        }
        this.snapshotRiders(engine);
        return;
      }
      this.resizing = h;
      const v = engine.views.get(h.shapeId);
      if (v) {
        this.originals.set(h.shapeId, { ...v, points: v.points ? [...v.points] : undefined });
      }
      this.snapshotRiders(engine);
      return;
    }
    // Arrow waypoint dots (single-selected free arrow; bbox handles above win).
    if (engine.selection.size === 1) {
      const av = engine.hitArrowVertex(p.screen.x, p.screen.y);
      if (av) {
        const v = engine.views.get(av.shapeId);
        if (v && v.type === 'arrow' && v.points && !v.locked) {
          this.vertexDrag = { shapeId: av.shapeId, index: av.index, base: [...v.points] };
          this.originals.set(av.shapeId, { ...v, points: [...v.points] });
          this.snapshotRiders(engine);
          this.mode = 'vertex';
          engine.setCursor('grabbing');
          return;
        }
      }
      // Shaft press: commit the previewed waypoint and drag it at once
      // (tap alone just plants it; MIN_D blocks double-planting).
      const sv = engine.views.get([...engine.selection][0]);
      if (sv && sv.type === 'arrow' && !sv.locked && !sv.fromId && !sv.toId && !sv.groupId && sv.points) {
        const z = engine.camera.zoom;
        const found = projectArrowInsert(sv, p.world.x, p.world.y, 12 / z, 14 / z);
        if (found) {
          const next = insertArrowWaypoint(sv, p.world.x, p.world.y, 12 / z, 14 / z);
          if (next) {
            const box = arrowBounds({ ...sv, points: next });
            const live = engine.views.get(sv.id);
            if (live) engine.views.set(sv.id, { ...live, points: next, x: box.x, y: box.y, w: box.w, h: box.h });
            store.patchShapes([[sv.id, { points: next, x: box.x, y: box.y, w: box.w, h: box.h }]]);
            // Base = post-insert points; originals keep the pre-gesture copy
            // so cancel also removes the just-planted dot.
            this.vertexDrag = { shapeId: sv.id, index: found.index, base: [...next] };
            this.originals.set(sv.id, { ...sv, points: [...sv.points] });
            this.snapshotRiders(engine);
            this.mode = 'vertex';
            this.lastInsertAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
            engine.setCursor('grabbing');
            engine.setDirty();
            return;
          }
        }
      }
    }
    // interior table dividers win over move/marquee (single selected table only)
    if (engine.selection.size === 1) {
      const div = engine.hitTableDivider(p.world.x, p.world.y);
      if (div) {
        const v = engine.views.get(div.shapeId);
        if (v && v.type === 'table' && !v.locked) {
          const grid = tableGrid(v);
          const local = worldToLocal(v, p.world.x, p.world.y);
          this.tableDiv = {
            shapeId: div.shapeId,
            kind: div.kind,
            index: div.index,
            fracs: div.kind === 'col' ? [...grid.colW] : [...grid.rowH],
            span: div.kind === 'col' ? v.w : v.h,
            startX: local.x,
            startY: local.y,
          };
          this.originals.set(div.shapeId, { ...v, points: v.points ? [...v.points] : undefined });
          this.snapshotRiders(engine);
          this.mode = 'tablediv';
          return;
        }
      }
      // outer table border (past the divider check): drag resizes the edge row/column
      const edge = engine.hitTableEdge(p.world.x, p.world.y);
      if (edge) {
        const v = engine.views.get(edge.shapeId);
        if (v && v.type === 'table' && !v.locked) {
          const grid = tableGrid(v);
          const local = worldToLocal(v, p.world.x, p.world.y);
          this.tableEdge = {
            shapeId: edge.shapeId,
            edge: edge.edge,
            orig: { x: v.x, y: v.y, w: v.w, h: v.h, rotation: v.rotation },
            colW: [...grid.colW],
            rowH: [...grid.rowH],
            startX: local.x,
            startY: local.y,
          };
          this.originals.set(edge.shapeId, { ...v, points: v.points ? [...v.points] : undefined });
          this.snapshotRiders(engine);
          this.mode = 'tableedge';
          return;
        }
      }
    }
    const rawHit = engine.hitTest(p.world.x, p.world.y);
    // Document mode: the locked paper is background, not a pick target —
    // plain clicks and drags pass straight through to annotations (or empty
    // canvas). Right-click menus and link clicks resolve the paper separately.
    let hit: string | null = rawHit;
    if (hit && engine.docModeOn()) {
      const hv = engine.views.get(hit);
      if (hv && hv.locked && hv.type === 'doc') hit = null;
    }
    const bounds = engine.selectionBounds();
    const insideBounds =
      !!bounds &&
      p.world.x >= bounds.x &&
      p.world.x <= bounds.x + bounds.w &&
      p.world.y >= bounds.y &&
      p.world.y <= bounds.y + bounds.h;
    // ponytail: click anywhere inside selection bbox drags the whole group
    const hitTarget = hit ?? (insideBounds && engine.selection.size ? [...engine.selection][0] : null);
    if (hit || insideBounds) {
      const wasSelected = hit ? engine.selection.has(hit) : false;
      if (hit) {
        // Groups are rigid: setSelection expands any member to its whole
        // group, so click selects groups and shift toggles whole groups.
        if (p.shift && engine.selection.has(hit)) {
          const drop = new Set(engine.groupMembers(hit));
          engine.setSelection([...engine.selection].filter((id) => !drop.has(id)));
        } else if (p.shift) {
          engine.setSelection([...engine.selection, hit]);
        } else if (!engine.selection.has(hit)) {
          engine.setSelection([hit]);
        }
      }
      // Tray hosts (tables / photos / PDFs / frames) select on first press and
      // marquee from there, so riders sitting on them stay selectable. Moving
      // a host needs it pre-selected — press again and drag.
      if (hit && !p.shift && !wasSelected) {
        const hv = engine.views.get(hit);
        if (hv && RIDER_HOST_TYPES.has(hv.type) && !hv.locked) {
          this.mode = 'marquee';
          this.marquee = { x: p.world.x, y: p.world.y, w: 0, h: 0 };
          this.downSelectedContainer = true;
          return;
        }
      }
      for (const id of engine.selection) {
        const v = engine.views.get(id);
        if (v) this.originals.set(id, { ...v, points: v.points ? [...v.points] : undefined });
      }
      const canMove = hit ? engine.selection.has(hit) && !this.originals.get(hit)?.locked : engine.selection.size > 0 && [...engine.selection].some((id) => !engine.views.get(id)?.locked);
      if (canMove) {
        this.mode = 'move';
        this.snapshotRiders(engine);
      }
      else if (hitTarget && engine.docModeOn()) {
        // Document mode: locked paper is the background, not a grab target —
        // drags starting on it marquee exactly like empty canvas does.
        this.mode = 'marquee';
        this.marquee = { x: p.world.x, y: p.world.y, w: 0, h: 0 };
      }
      else if (!hitTarget) {
        this.mode = 'marquee';
        this.marquee = { x: p.world.x, y: p.world.y, w: 0, h: 0 };
      }
    } else {
      this.mode = 'marquee';
      this.marquee = { x: p.world.x, y: p.world.y, w: 0, h: 0 };
    }
  }

  onMove(engine: Engine, p: PointerInfo): void {
    this.moved = Math.max(
      this.moved,
      Math.hypot(p.world.x - this.start.x, p.world.y - this.start.y) * engine.camera.zoom
    );
    if (this.mode === 'vertex' && this.vertexDrag) {
      const t = this.vertexDrag;
      const live = engine.views.get(t.shapeId);
      if (!live || live.type !== 'arrow') return;
      const dx = p.world.x - this.start.x;
      const dy = p.world.y - this.start.y;
      const points = [...t.base];
      let px = t.base[t.index * 2] + dx;
      let py = t.base[t.index * 2 + 1] + dy;
      // Waypoints keep a minimum gap (screen-constant): slide around the
      // neighbour instead of stacking.
      const minD = 14 / engine.camera.zoom;
      for (const j of [t.index - 1, t.index + 1]) {
        if (j < 0 || j * 2 + 1 >= points.length) continue;
        const nx = points[j * 2];
        const ny = points[j * 2 + 1];
        const d = Math.hypot(px - nx, py - ny);
        if (d < minD) {
          let vx = px - nx;
          let vy = py - ny;
          let vl = Math.hypot(vx, vy);
          if (vl < 1e-6) {
            vx = 1;
            vy = 0;
            vl = 1;
          }
          px = nx + (vx / vl) * minD;
          py = ny + (vy / vl) * minD;
        }
      }
      points[t.index * 2] = px;
      points[t.index * 2 + 1] = py;
      // World-space points: bbox follows the geometry (same pad as creation).
      const box = arrowBounds({ ...live, points });
      engine.views.set(t.shapeId, { ...live, points, x: box.x, y: box.y, w: box.w, h: box.h });
      store.patchShapes([[t.shapeId, { points, x: box.x, y: box.y, w: box.w, h: box.h }]]);
      engine.setDirty();
      return;
    }
    if (this.mode === 'tablediv' && this.tableDiv) {
      const t = this.tableDiv;
      const v = engine.views.get(t.shapeId);
      if (!v || v.type !== 'table') return;
      const local = worldToLocal(v, p.world.x, p.world.y);
      const at = t.kind === 'col' ? local.x : local.y;
      const from = t.kind === 'col' ? t.startX : t.startY;
      const minF = Math.min(0.2, 28 / Math.max(1, t.span));
      const next = shiftTableDivider(t.fracs, t.index, (at - from) / Math.max(1, t.span), minF);
      const host = this.originals.get(t.shapeId) ?? v;
      const mapLocal = (lx: number, ly: number) => {
        if (t.kind === 'col') {
          const fx = host.w ? lx / host.w : 0;
          return { x: mapAlongTableFractions(t.fracs, next, fx) * host.w, y: ly };
        }
        const fy = host.h ? ly / host.h : 0;
        return { x: lx, y: mapAlongTableFractions(t.fracs, next, fy) * host.h };
      };
      const batch: Array<[string, Partial<ShapeView>]> = [
        [t.shapeId, t.kind === 'col' ? { colW: next } : { rowH: next }],
      ];
      for (const [id, o] of this.stuck) {
        const mapped = mapShapeThroughLocalMap(o, host, host, mapLocal, 1);
        if (mapped) batch.push([id, mapped]);
      }
      store.patchShapes(batch);
      engine.updateConnectedArrows(new Set([t.shapeId, ...this.stuck.keys()]));
      return;
    }
    if (this.mode === 'tableedge' && this.tableEdge) {
      const t = this.tableEdge;
      const v = engine.views.get(t.shapeId);
      if (!v || v.type !== 'table') return;
      const o = t.orig;
      const local = worldToLocal(o, p.world.x, p.world.y);
      const dx = local.x - t.startX;
      const dy = local.y - t.startY;
      // same 28px floor as interior divider drags
      const MIN_E = 28;
      let patch: Partial<ShapeView>;
      let mapLocal: (lx: number, ly: number) => { x: number; y: number };
      if (t.edge === 'e' || t.edge === 'w') {
        const n = t.colW.length;
        const last = n - 1;
        if (t.edge === 'e') {
          const lastW = Math.max(1e-6, t.colW[last]! * o.w);
          const fixed = o.w - lastW;
          const newW = Math.max(fixed + MIN_E, o.w + dx);
          const newLastW = newW - fixed;
          const next = t.colW.map((f, i) => (i === last ? newLastW / newW : (f * o.w) / newW));
          patch = { w: newW, colW: next };
          mapLocal = (lx, ly) => ({
            x: lx <= fixed ? lx : fixed + ((lx - fixed) * newLastW) / lastW,
            y: ly,
          });
        } else {
          const firstW = Math.max(1e-6, t.colW[0]! * o.w);
          const d = Math.min(dx, firstW - MIN_E);
          const newW = Math.max(MIN_E, o.w - d);
          const newFirstW = Math.max(MIN_E, firstW - d);
          const next = t.colW.map((f, i) => (i === 0 ? newFirstW / newW : (f * o.w) / newW));
          // shift along the local x-axis (exact for rotated tables too)
          const a = localToWorld(o, d, 0);
          const b = localToWorld(o, 0, 0);
          patch = { x: o.x + (a.x - b.x), y: o.y + (a.y - b.y), w: newW, colW: next };
          mapLocal = (lx, ly) => ({
            x: lx <= firstW ? (lx * newFirstW) / firstW : lx - d,
            y: ly,
          });
        }
      } else {
        const n = t.rowH.length;
        const last = n - 1;
        if (t.edge === 's') {
          const lastH = Math.max(1e-6, t.rowH[last]! * o.h);
          const fixed = o.h - lastH;
          const newH = Math.max(fixed + MIN_E, o.h + dy);
          const newLastH = newH - fixed;
          const next = t.rowH.map((f, i) => (i === last ? newLastH / newH : (f * o.h) / newH));
          patch = { h: newH, rowH: next };
          mapLocal = (lx, ly) => ({
            x: lx,
            y: ly <= fixed ? ly : fixed + ((ly - fixed) * newLastH) / lastH,
          });
        } else {
          const firstH = Math.max(1e-6, t.rowH[0]! * o.h);
          const d = Math.min(dy, firstH - MIN_E);
          const newH = Math.max(MIN_E, o.h - d);
          const newFirstH = Math.max(MIN_E, firstH - d);
          const next = t.rowH.map((f, i) => (i === 0 ? newFirstH / newH : (f * o.h) / newH));
          const a = localToWorld(o, 0, d);
          const b = localToWorld(o, 0, 0);
          patch = { x: o.x + (a.x - b.x), y: o.y + (a.y - b.y), h: newH, rowH: next };
          mapLocal = (lx, ly) => ({
            x: lx,
            y: ly <= firstH ? (ly * newFirstH) / firstH : ly - d,
          });
        }
      }
      const host = this.originals.get(t.shapeId) ?? v;
      const nextBox = {
        x: (patch.x as number | undefined) ?? host.x,
        y: (patch.y as number | undefined) ?? host.y,
        w: (patch.w as number | undefined) ?? host.w,
        h: (patch.h as number | undefined) ?? host.h,
        rotation: host.rotation,
      };
      const batch: Array<[string, Partial<ShapeView>]> = [[t.shapeId, patch]];
      for (const [id, st] of this.stuck) {
        const mapped = mapShapeThroughLocalMap(st, host, nextBox, mapLocal, 1);
        if (mapped) batch.push([id, mapped]);
      }
      store.patchShapes(batch);
      engine.updateConnectedArrows(new Set([t.shapeId, ...this.stuck.keys()]));
      return;
    }
    if (this.mode === 'rotate') {
      // Dwelled hold slips the axis magnet for the rest of the turn.
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      const free = Boolean(p.shift) || !readPrefs().rotateSnap || this.rotateDwell.track(p.screen.x, p.screen.y, nowMs);
      this.applyRotate(engine, p, free);
      this.restartRotateDwellTimer(engine, p);
      return;
    }
    if (this.mode === 'move') {
      let dx = p.world.x - this.start.x;
      let dy = p.world.y - this.start.y;
      let guides: import('../core/align').AlignGuide[] = [];
      if (!p.alt) {
        if (!this.snapBoxes) this.snapBoxes = engine.collectSnapEdges(this.originals);
        const snapped = engine.computeSnapForMove(this.originals, dx, dy, this.snapBoxes);
        dx = snapped.dx;
        dy = snapped.dy;
        guides = snapped.guides;
        engine.setSnapGuides(guides);
      } else {
        engine.clearSnapGuides();
      }
      // Document mode: the paper is the world edge — shrink the delta so
      // dragged boxes stay on the sheet instead of sliding off it.
      [dx, dy] = engine.clampDeltaToDoc(dx, dy, [...this.originals.values(), ...this.stuck.values()]);
      const patches: Array<[string, Partial<ShapeView>]> = [];
      const movingHosts = new Set<string>();
      for (const [id, o] of [...this.originals, ...this.stuck]) {
        if (o.locked) continue;
        if (o.type === 'arrow' && o.fromId && o.toId) continue;
        movingHosts.add(id);
        patches.push([id, { x: o.x + dx, y: o.y + dy }]);
      }
      const unglue: string[] = [];
      for (const [id, o] of [...this.originals, ...this.stuck]) {
        if (o.locked || o.type !== 'arrow' || !o.fromId || !o.toId) continue;
        if (movingHosts.has(o.fromId) || movingHosts.has(o.toId)) continue;
        unglue.push(id);
        movingHosts.add(id);
        patches.push([id, { x: o.x + dx, y: o.y + dy }]);
      }
      const movedIds = movingHosts;
      for (const av of engine.connectedArrowsOf(movedIds)) {
        const aid = av.id;
        const fromId = av.fromId;
        const toId = av.toId;
        if (!fromId || !toId) continue;
        if (!movedIds.has(fromId) && !movedIds.has(toId)) continue;
        if (movedIds.has(aid)) continue;
        const from = engine.views.get(fromId);
        const to = engine.views.get(toId);
        if (!from || !to) continue;
        const fromOrig = this.originals.get(fromId) ?? this.stuck.get(fromId);
        const toOrig = this.originals.get(toId) ?? this.stuck.get(toId);
        const fx = fromOrig ? fromOrig.x + dx : from.x;
        const fy = fromOrig ? fromOrig.y + dy : from.y;
        const tx = toOrig ? toOrig.x + dx : to.x;
        const ty = toOrig ? toOrig.y + dy : to.y;
        const fromBox = { ...from, x: fx, y: fy } as ShapeView;
        const toBox = { ...to, x: tx, y: ty } as ShapeView;
        const geom = connectedArrowGeometry(fromBox, toBox, (av.fromPort as PortId) || 'e', (av.toPort as PortId) || 'w', av);
        patches.push([aid, geom]);
      }
      if (patches.length) {
        store.patchShapes(patches);
      }
      for (const id of unglue) store.clearShapeKeys(id, ['fromId', 'fromPort', 'toId', 'toPort']);
    } else if (this.mode === 'marquee' && this.marquee) {
      this.marquee = normalizeBox(this.start, p.world);
    } else if (this.groupResizing && this.groupOrigBox) {
      this.resizeGroup(engine, p);
    } else if (this.resizing) {
      this.resize(engine, p);
    }
  }
  /** Shared rotate math for moves and the release-time settle (dwell may trip with no moves). */
  private applyRotate(engine: Engine, p: PointerInfo, free: boolean): void {
    let pivot: { x: number; y: number };
    let delta: number;
    if (this.groupOrigBox) {
      const box = this.groupOrigBox;
      pivot = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
      const ang = Math.atan2(p.world.y - pivot.y, p.world.x - pivot.x);
      delta = snapRotationDeg(((ang - this.rotateStartAngle) * 180) / Math.PI, free);
    } else {
      const o = [...this.originals.values()][0];
      if (!o) return;
      pivot = { x: o.x + o.w / 2, y: o.y + o.h / 2 };
      const ang = Math.atan2(p.world.y - pivot.y, p.world.x - pivot.x);
      const deg = snapRotationDeg(
        this.rotateOrigDeg + ((ang - this.rotateStartAngle) * 180) / Math.PI,
        free
      );
      delta = deg - this.rotateOrigDeg;
    }
    const patches: Array<[string, Partial<ShapeView>]> = [];
    const rotatingHosts = new Set<string>();
    for (const [id, o] of [...this.originals, ...this.stuck]) {
      if (o.locked) continue;
      if (o.type === 'arrow' && o.fromId && o.toId) continue;
      rotatingHosts.add(id);
      patches.push([id, bakedArrowGeom(o, rotateShapeAround(o, pivot.x, pivot.y, delta))]);
    }
    const unglue: string[] = [];
    for (const [id, o] of [...this.originals, ...this.stuck]) {
      if (o.locked || o.type !== 'arrow' || !o.fromId || !o.toId) continue;
      if (rotatingHosts.has(o.fromId) || rotatingHosts.has(o.toId)) continue;
      unglue.push(id);
      rotatingHosts.add(id);
      patches.push([id, bakedArrowGeom(o, rotateShapeAround(o, pivot.x, pivot.y, delta))]);
    }
    if (patches.length) store.patchShapes(patches);
    for (const id of unglue) store.clearShapeKeys(id, ['fromId', 'fromPort', 'toId', 'toPort']);
    engine.updateConnectedArrows(rotatingHosts);
  }
  onUp(engine: Engine, p: PointerInfo): void {
    if (this.mode === 'marquee' && this.marquee) {
      if (this.moved > dragThresholdPx()) {
        const ids: string[] = [];
        for (const id of engine.grid.query(this.marquee)) {
          if (!store.isOnActivePage(id)) continue;
          const v = engine.views.get(id);
          if (!v) continue;
          // Document mode: the locked paper is background — marquees gather
          // annotations only, never the sheet itself.
          if (engine.docModeOn() && v.locked && v.type === 'doc') continue;
          const b = visualBox(v);
          if (intersects(b, this.marquee)) ids.push(id);
        }
        engine.setSelection(p.shift ? [...new Set([...engine.selection, ...ids])] : ids);
      } else if (!p.shift && !this.downSelectedContainer) {
        // tap on empty space clears; tap that selected a tray host keeps it
        engine.setSelection([]);
      }
    }
    if (this.resizing) {
      engine.updateConnectedArrows(new Set([this.resizing.shapeId, ...this.stuck.keys()]));
    }
    if (this.vertexDrag) {
      this.lastVertexUp = {
        t: typeof performance !== 'undefined' ? performance.now() : Date.now(),
        moved: this.moved,
      };
      engine.updateConnectedArrows(new Set([this.vertexDrag.shapeId, ...this.stuck.keys()]));
    }
    if (this.mode === 'tablediv' && this.tableDiv) {
      engine.updateConnectedArrows(new Set([this.tableDiv.shapeId, ...this.stuck.keys()]));
    }
    if (this.mode === 'tableedge' && this.tableEdge) {
      engine.updateConnectedArrows(new Set([this.tableEdge.shapeId, ...this.stuck.keys()]));
    }
    if (this.groupResizing && this.groupOrigBox) {
      engine.updateConnectedArrows(new Set([...this.originals.keys(), ...this.stuck.keys()]));
    }
    if (this.mode === 'rotate') {
      // A still pointer sends no moves: settle the dwell clock on release so
      // holding 2s then letting go keeps the free angle, not the last snap.
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      if (this.rotateDwell.track(p.screen.x, p.screen.y, nowMs)) {
        this.applyRotate(engine, p, true);
      }
      engine.updateConnectedArrows(new Set([...this.originals.keys(), ...this.stuck.keys()]));
    }
    this.mode = 'idle';
    this.resizing = null;
    this.vertexDrag = null;
    this.groupResizing = null;
    this.groupOrigBox = null;
    this.marquee = null;
    this.tableDiv = null;
    this.tableEdge = null;
    this.downSelectedContainer = false;
    this.rotateDwell.reset();
    this.clearDwellTimer();
    this.originals.clear();
    this.stuck.clear();
    this.snapBoxes = null;
    engine.clearSnapGuides();
    store.endGesture();
  }

  cancel(engine: Engine): void {
    const touched = new Set([...this.originals.keys(), ...this.stuck.keys()]);
    if (this.tableDiv) {
      const t2 = this.tableDiv;
      touched.add(t2.shapeId);
      store.patchShape(t2.shapeId, t2.kind === 'col' ? { colW: [...t2.fracs] } : { rowH: [...t2.fracs] });
    }
    if (this.tableEdge) {
      const te = this.tableEdge;
      touched.add(te.shapeId);
      store.patchShape(te.shapeId, {
        x: te.orig.x,
        y: te.orig.y,
        w: te.orig.w,
        h: te.orig.h,
        colW: [...te.colW],
        rowH: [...te.rowH],
      });
    }
    if (this.tableEdge) {
      const t = this.tableEdge;
      touched.add(t.shapeId);
      store.patchShape(t.shapeId, {
        x: t.orig.x,
        y: t.orig.y,
        w: t.orig.w,
        h: t.orig.h,
        colW: [...t.colW],
        rowH: [...t.rowH],
      });
    }
    if (this.originals.size) {
      const patches: Array<[string, Partial<ShapeView>]> = [];
      for (const [id, o] of this.originals) {
        patches.push([
          id,
          {
            x: o.x,
            y: o.y,
            w: o.w,
            h: o.h,
            points: o.points ? [...o.points] : undefined,
            fontSize: o.fontSize,
            // Upright originals omit `rotation`; patching `undefined` is a no-op
            // and would leave the mid-gesture angle in the doc.
            rotation: o.rotation ?? 0,
            ...(o.fromId ? { fromId: o.fromId, fromPort: o.fromPort, toId: o.toId, toPort: o.toPort } : {}),
          },
        ]);
      }
      for (const [id, o] of this.stuck) {
        patches.push([
          id,
          {
            x: o.x,
            y: o.y,
            w: o.w,
            h: o.h,
            points: o.points ? [...o.points] : undefined,
            rotation: o.rotation ?? 0,
            ...(o.fromId ? { fromId: o.fromId, fromPort: o.fromPort, toId: o.toId, toPort: o.toPort } : {}),
          },
        ]);
      }
      if (patches.length) store.patchShapes(patches);
    }
    if (touched.size) engine.updateConnectedArrows(touched);
    this.mode = 'idle';
    this.resizing = null;
    this.vertexDrag = null;
    this.lastVertexUp = null;
    this.groupResizing = null;
    this.groupOrigBox = null;
    this.marquee = null;
    this.tableDiv = null;
    this.tableEdge = null;
    this.downSelectedContainer = false;
    this.rotateDwell.reset();
    this.clearDwellTimer();
    this.originals.clear();
    this.stuck.clear();
    this.snapBoxes = null;
    engine.clearSnapGuides();
    store.endGesture();
  }

  private snapshotRiders(engine: Engine): void {
    const hostIds = [...this.originals.keys()];
    if (!hostIds.length) return;
    for (const rid of hostRiderIds(
      [...engine.views.values()],
      hostIds,
      stackOrderIndex(store.order.toArray())
    )) {
      if (this.originals.has(rid) || this.stuck.has(rid)) continue;
      const sv = engine.views.get(rid);
      if (!sv) continue;
      this.stuck.set(rid, { ...sv, points: sv.points ? [...sv.points] : undefined });
    }
  }

  /** Drop marquee / idle-hover gesture chrome without touching the selection set. */
  clearTransient(): void {
    this.mode = 'idle';
    this.marquee = null;
    this.resizing = null;
    this.vertexDrag = null;
    this.groupResizing = null;
    this.groupOrigBox = null;
    this.tableDiv = null;
    this.tableEdge = null;
    this.downSelectedContainer = false;
    this.moved = 0;
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    if (!this.marquee) return;
    const s = 1 / engine.camera.zoom;
    if (engine.orbitStyleOn()) {
      drawOrbitMarquee(ctx, this.marquee, s);
      return;
    }
    ctx.save();
    ctx.fillStyle = withAlpha(COLORS.selection, 0.12);
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    ctx.rect(this.marquee.x, this.marquee.y, this.marquee.w, this.marquee.h);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Audio resize: free edge-based stretch like other board objects (the card
   * contain-fits, so it never distorts). Readable minimums keep the window
   * wide enough for its buttons. Undoable, synced.
   */
  private resizeAudioFree(engine: Engine, p: PointerInfo, orig: ShapeView): void {
    const r = this.resizing;
    if (!r) return;
    // Audio never rotates (no knob), so deltas apply directly.
    const dx = p.world.x - this.start.x;
    const dy = p.world.y - this.start.y;
    let left = orig.x;
    let right = orig.x + orig.w;
    let top = orig.y;
    let bottom = orig.y + orig.h;
    if (r.handle.includes('e')) right = orig.x + orig.w + dx;
    if (r.handle.includes('w')) left = orig.x + dx;
    if (r.handle.includes('s')) bottom = orig.y + orig.h + dy;
    if (r.handle.includes('n')) top = orig.y + dy;
    let x = Math.min(left, right);
    let y = Math.min(top, bottom);
    let w = Math.abs(right - left);
    let h = Math.abs(bottom - top);
    if (w < AUDIO_MIN_W) {
      w = AUDIO_MIN_W;
      x = (left + right) / 2 - w / 2;
    }
    if (h < AUDIO_MIN_H) {
      h = AUDIO_MIN_H;
      y = (top + bottom) / 2 - h / 2;
    }
    const live = engine.views.get(r.shapeId);
    if (live) {
      engine.views.set(r.shapeId, { ...live, x, y, w, h });
      engine.setDirty();
    }
    this.commitHostResize(engine, r.shapeId, orig, { x, y, w, h }, 1);
  }

  private resize(engine: Engine, p: PointerInfo): void {
    const r = this.resizing;
    if (!r) return;
    const orig = this.originals.get(r.shapeId);
    if (!orig || orig.locked) return;
    // Audio resizes freely (readable minimums guard the buttons); the card
    // contain-fits so it never distorts. w/h are written like any shape.
    if (orig.type === 'audio') {
      this.resizeAudioFree(engine, p, orig);
      return;
    }
    if (orig.type === 'arrow' && orig.fromId && orig.toId) {
      store.clearShapeKeys(r.shapeId, ['fromId', 'fromPort', 'toId', 'toPort']);
    }
    let dx = p.world.x - this.start.x;
    let dy = p.world.y - this.start.y;
    const rot = shapeRotation(orig);
    if (rot) {
      const rad = -degToRad(rot);
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const lx = dx * cos - dy * sin;
      const ly = dx * sin + dy * cos;
      dx = lx;
      dy = ly;
    }
    // Edge-based resize so dragging past the opposite side mirrors (flips) the shape.
    const MIN = 1 / Math.max(engine.camera.zoom, 0.01);
    let left = orig.x;
    let right = orig.x + orig.w;
    let top = orig.y;
    let bottom = orig.y + orig.h;
    if (r.handle.includes('e')) right = orig.x + orig.w + dx;
    if (r.handle.includes('w')) left = orig.x + dx;
    if (r.handle.includes('s')) bottom = orig.y + orig.h + dy;
    if (r.handle.includes('n')) top = orig.y + dy;

    let x = Math.min(left, right);
    let y = Math.min(top, bottom);
    let w = Math.abs(right - left);
    let h = Math.abs(bottom - top);
    if (w < MIN) {
      w = MIN;
      x = (left + right) / 2 - w / 2;
    }
    if (h < MIN) {
      h = MIN;
      y = (top + bottom) / 2 - h / 2;
    }

    if (orig.type === 'calculator') {
      const clamped = clampCalcSize(w, h);
      if (clamped.w !== w || clamped.h !== h) {
        if (r.handle.includes('w')) x = Math.max(left, right) - clamped.w;
        else x = Math.min(left, right);
        if (r.handle.includes('n')) y = Math.max(top, bottom) - clamped.h;
        else y = Math.min(top, bottom);
        w = clamped.w;
        h = clamped.h;
        if (right >= left) {
          left = x;
          right = x + w;
        } else {
          right = x;
          left = x + w;
        }
        if (bottom >= top) {
          top = y;
          bottom = y + h;
        } else {
          bottom = y;
          top = y + h;
        }
      }
    }

    if (orig.type === 'image' || orig.type === 'video') {
      const corner = r.handle === 'nw' || r.handle === 'ne' || r.handle === 'se' || r.handle === 'sw';
      if (corner && orig.w > 0 && orig.h > 0) {
        const aspect = orig.w / orig.h;
        // Drive from the axis with larger movement so vertical corner drags work.
        if (Math.abs(right - left) * orig.h >= Math.abs(bottom - top) * orig.w) {
          h = w / aspect;
        } else {
          w = h * aspect;
        }
        w = Math.max(MIN, w);
        h = Math.max(MIN, h);
        // Keep the opposite corner anchored after aspect lock.
        if (r.handle.includes('w')) x = Math.max(left, right) - w;
        else x = Math.min(left, right);
        if (r.handle.includes('n')) y = Math.max(top, bottom) - h;
        else y = Math.min(top, bottom);
        // Keep signed edges aligned with the aspect-corrected box for reanchor.
        if (right >= left) {
          left = x;
          right = x + w;
        } else {
          right = x;
          left = x + w;
        }
        if (bottom >= top) {
          top = y;
          bottom = y + h;
        } else {
          bottom = y;
          top = y + h;
        }
      }
    }
    if (orig.type === 'text') {
      const corner = r.handle === 'nw' || r.handle === 'ne' || r.handle === 'se' || r.handle === 'sw';
      if (corner) {
        // corner handles scale the font (and the frame with it)
        const base = orig.fontSize ?? 18;
        const sx = orig.w > 0 ? w / orig.w : 1;
        const sy = orig.h > 0 ? h / orig.h : sx;
        const s = Math.max(0.15, Math.min(10, (sx + sy) / 2));
        const fontSize = Math.max(4, Math.round(base * s));
        const applied = base > 0 ? fontSize / base : s;
        let nx = orig.x;
        let ny = orig.y;
        const nw = orig.w * applied;
        const nh = orig.h * applied;
        if (r.handle.includes('w')) nx = orig.x + orig.w - nw;
        if (r.handle.includes('n')) ny = orig.y + orig.h - nh;
        const anchored = reanchorRotatedResize(
          orig,
          { x: nx, y: ny, w: nw, h: nh },
          r.handle,
          {
            left: r.handle.includes('w') ? nx : orig.x,
            right: r.handle.includes('w') ? nx + nw : orig.x + nw,
            top: r.handle.includes('n') ? ny : orig.y,
            bottom: r.handle.includes('n') ? ny + nh : orig.y + nh,
          }
        );
        this.commitHostResize(engine, r.shapeId, orig, { x: anchored.x, y: anchored.y, w: nw, h: nh, fontSize }, MIN);
        return;
      }
      // edge handles: E/W change wrap width; N/S keep wrap width and pad height
      const fontSize = orig.fontSize ?? 18;
      const wrapW = r.handle === 'n' || r.handle === 's' ? orig.w : Math.max(w, fontSize * 2);
      const measured = engine.measureTextWrapped(orig.text ?? '', fontSize, wrapW, {
        bold: orig.bold,
        italic: orig.italic,
      });
      if (r.handle === 'e' || r.handle === 'w') {
        const anchored = reanchorRotatedResize(orig, { x, y: orig.y, w: wrapW, h: measured.h }, r.handle, {
          left,
          right: left + wrapW,
          top: orig.y,
          bottom: orig.y + measured.h,
        });
        this.commitHostResize(engine, r.shapeId, orig, { x: anchored.x, y: anchored.y, w: wrapW, h: measured.h }, MIN);
        return;
      }
      const pad = Math.max(0, h - measured.h);
      let ny = orig.y;
      if (r.handle === 'n') ny = orig.y + orig.h - (measured.h + pad);
      const textH = measured.h + pad;
      const anchored = reanchorRotatedResize(orig, { x: orig.x, y: ny, w: orig.w, h: textH }, r.handle, {
        left: orig.x,
        right: orig.x + orig.w,
        top: ny,
        bottom: ny + textH,
      });
      this.commitHostResize(engine, r.shapeId, orig, { x: anchored.x, y: anchored.y, w: orig.w, h: textH }, MIN);
      return;
    }
    {
      const anchored = reanchorRotatedResize(orig, { x, y, w, h }, r.handle, { left, right, top, bottom });
      x = anchored.x;
      y = anchored.y;
    }
    // Resize edges magnetize to neighbours (Alt/Shift bypasses, like moves).
    if (!p.alt && !p.shift && !rot) {
      const others =
        this.snapBoxes ??
        (this.snapBoxes = engine.collectSnapEdges(this.originals));
      const moving = new Set([r.shapeId, ...this.stuck.keys()]);
      const snapped = engine.computeSnapForResize({ x, y, w, h }, r.handle, moving, others);
      if (snapped.guides.length) {
        x = snapped.box.x;
        y = snapped.box.y;
        w = snapped.box.w;
        h = snapped.box.h;
        engine.setSnapGuides(snapped.guides);
      } else {
        engine.clearSnapGuides();
      }
    } else if (!p.alt) {
      engine.clearSnapGuides();
    }
    if (orig.points) {
      // Signed scales from the live edges so crossing the opposite side flips geometry.
      const sx = orig.w !== 0 ? (right - left) / orig.w : 1;
      const sy = orig.h !== 0 ? (bottom - top) / orig.h : 1;
      const points: number[] = [];
      for (let i = 0; i < orig.points.length; i += 2) {
        points.push(left + (orig.points[i] - orig.x) * sx, top + (orig.points[i + 1] - orig.y) * sy);
      }
      const geom =
        orig.type === 'arrow' ? withArrowVisualBounds(orig, { points }) : { x, y, w, h, points };
      this.commitHostResize(engine, r.shapeId, orig, geom, MIN);
    } else {
      this.commitHostResize(engine, r.shapeId, orig, { x, y, w, h }, MIN);
    }
  }

  private commitHostResize(
    engine: Engine,
    hostId: string,
    orig: ShapeView,
    patch: Partial<ShapeView>,
    minSize: number
  ): void {
    const next = {
      x: patch.x ?? orig.x,
      y: patch.y ?? orig.y,
      w: patch.w ?? orig.w,
      h: patch.h ?? orig.h,
      rotation: orig.rotation,
    };
    const batch: Array<[string, Partial<ShapeView>]> = [[hostId, patch]];
    for (const [id, o] of this.stuck) {
      // table hosts: riders only translate (notes/ink/photos keep size)
      const mapped = mapShapeThroughHostResize(o, orig, next, minSize, orig.type === 'table');
      if (mapped) batch.push([id, bakedArrowGeom(o, mapped)]);
    }
    store.patchShapes(batch);
    engine.updateConnectedArrows(new Set([hostId, ...this.stuck.keys()]));
  }

  private resizeGroup(engine: Engine, p: PointerInfo): void {
    const handle = this.groupResizing;
    const origBox = this.groupOrigBox;
    if (!handle || !origBox) return;
    let dx = p.world.x - this.start.x;
    let dy = p.world.y - this.start.y;
    const MIN = 1 / Math.max(engine.camera.zoom, 0.01);
    let left = origBox.x;
    let right = origBox.x + origBox.w;
    let top = origBox.y;
    let bottom = origBox.y + origBox.h;
    if (handle.includes('e')) right = origBox.x + origBox.w + dx;
    if (handle.includes('w')) left = origBox.x + dx;
    if (handle.includes('s')) bottom = origBox.y + origBox.h + dy;
    if (handle.includes('n')) top = origBox.y + dy;
    let x = Math.min(left, right);
    let y = Math.min(top, bottom);
    let w = Math.abs(right - left);
    let h = Math.abs(bottom - top);
    if (w < MIN) { w = MIN; x = (left + right) / 2 - w / 2; }
    if (h < MIN) { h = MIN; y = (top + bottom) / 2 - h / 2; }
    // Group resize magnetizes to outsiders (Alt/Shift bypasses, like moves).
    if (!p.alt && !p.shift) {
      const moving = new Set([...this.originals.keys(), ...this.stuck.keys()]);
      const snapped = engine.computeSnapForResize(
        { x, y, w, h },
        handle,
        moving,
        this.snapBoxes ?? (this.snapBoxes = engine.collectSnapEdges(this.originals))
      );
      if (snapped.guides.length) {
        x = snapped.box.x;
        y = snapped.box.y;
        w = snapped.box.w;
        h = snapped.box.h;
        engine.setSnapGuides(snapped.guides);
      } else {
        engine.clearSnapGuides();
      }
    } else if (!p.alt) {
      engine.clearSnapGuides();
    }
    const patches: Array<[string, Partial<ShapeView>]> = [];
    const nextBox = { x, y, w, h };
    const hosts = new Set<string>();
    for (const [id, o] of [...this.originals, ...this.stuck]) {
      if (o.locked) continue;
      if (o.type === 'arrow' && o.fromId && o.toId) continue;
      hosts.add(id);
    }
    const unglue: string[] = [];
    for (const [id, o] of [...this.originals, ...this.stuck]) {
      if (o.locked) continue;
      if (o.type === 'arrow' && o.fromId && o.toId) {
        if (hosts.has(o.fromId) || hosts.has(o.toId)) continue;
        unglue.push(id);
      }
      const next = groupResizeMember(o, origBox, nextBox, MIN);
      if (!next) continue;
      patches.push([id, bakedArrowGeom(o, next)]);
    }
    if (patches.length) store.patchShapes(patches);
    for (const id of unglue) store.clearShapeKeys(id, ['fromId', 'fromPort', 'toId', 'toPort']);
    engine.updateConnectedArrows(new Set([...hosts, ...unglue]));
  }
}

export class PanTool extends Tool {
  readonly id = 'pan';
  cursor = 'grab';
  private last: { x: number; y: number } | null = null;

  onHover(engine: Engine): void {
    engine.setCursor(this.last ? 'grabbing' : 'grab');
  }

  onDown(engine: Engine, p: PointerInfo): void {
    this.last = { x: p.screen.x, y: p.screen.y };
    engine.camera.instant = true;
    engine.setCursor('grabbing');
  }

  onMove(engine: Engine, p: PointerInfo): void {
    if (this.last) engine.camera.panBy(p.screen.x - this.last.x, p.screen.y - this.last.y);
    this.last = { x: p.screen.x, y: p.screen.y };
  }

  onUp(engine: Engine): void {
    this.last = null;
    engine.camera.instant = false;
    engine.setCursor('grab');
  }

  render(): void {}
}

/** Last finished pen stroke telemetry (gaps, jumps, shift drops). */
export type StrokeStats = {
  pointer: string;
  batches: number;
  kept: number;
  shiftDrops: number;
  maxGapMs: number;
  maxJumpPx: number;
  smoothing: number;
  committed: boolean;
  durationMs: number;
  ratePerSec: number;
};

let lastStrokeStats: StrokeStats | null = null;

/** Console/hand debugging: what the previous stroke's input looked like. */
export function getLastStrokeStats(): StrokeStats | null {
  return lastStrokeStats;
}

try {
  (window as unknown as Record<string, unknown>).__reviewStrokeStats = getLastStrokeStats;
} catch {
  /* non-browser (tests) */
}

export class PenTool extends Tool {
  readonly id = 'pen';
  cursor = 'crosshair';
  private pts: number[] = [];
  private pressures: number[] = [];
  private last: { x: number; y: number } | null = null;
  private active = false;
  private shift = false;
  /** Stylus only — mouse pressure is a flat 0.5 and must not force the ribbon path. */
  private capturePressure = false;
  /** Tablet jitter stabilizer (One Euro), fresh per stroke. */
  private smoother: StrokeSmoother = createStrokeSmoother(0);
  /** Gap telemetry: batches/calls, kept vertices, worst time/distance jumps. */
  private statBatches = 0;
  private statKept = 0;
  private statShiftDrops = 0;
  private statMaxGapMs = 0;
  private statMaxJumpPx = 0;
  private statLastT = 0;
  private statT0 = 0;
  private statLastRaw: { x: number; y: number } | null = null;
  private statPointer = '';
  private statCommitted = false;
  /** Hold-still dwell: 2s on one spot releases the 45° magnet for this stroke. */
  private straightDwell = new AngleDwell();
  private lastScreen = { x: 0, y: 0 };
  /** Fires the release even when a still pointer sends no moves (preview jumps at once). */
  private dwellTimer: ReturnType<typeof setTimeout> | null = null;
  private dwellEngine: Engine | null = null;

  private clearDwellTimer(): void {
    if (this.dwellTimer !== null) {
      clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }
    this.dwellEngine = null;
  }

  private restartDwellTimer(engine: Engine): void {
    this.clearDwellTimer();
    this.dwellEngine = engine;
    this.dwellTimer = setTimeout(() => {
      this.dwellTimer = null;
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      if (this.straightDwell.expire(nowMs)) this.dwellEngine?.setDirty();
    }, ANGLE_DWELL_MS);
  }

  private statReset(pointerType: string | undefined, at: { x: number; y: number }): void {
    this.statBatches = 0;
    this.statKept = 0;
    this.statShiftDrops = 0;
    this.statMaxGapMs = 0;
    this.statMaxJumpPx = 0;
    this.statCommitted = false;
    const nowMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.statT0 = nowMs;
    this.statLastT =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.statLastRaw = { ...at };
    this.statPointer = pointerType ?? '';
  }

  private statReport(committed: boolean): void {
    // No stroke happened (tool switch, stray up) — keep previous stats.
    if (this.statBatches === 0 && this.statKept === 0 && this.statShiftDrops === 0) return;
    const nowMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const durationMs = Math.max(1, Math.round(nowMs - this.statT0));
    lastStrokeStats = {
      pointer: this.statPointer,
      batches: this.statBatches,
      kept: this.statKept,
      shiftDrops: this.statShiftDrops,
      maxGapMs: Math.round(this.statMaxGapMs),
      maxJumpPx: Math.round(this.statMaxJumpPx),
      smoothing: settings.pen.smoothing,
      committed,
      durationMs,
      ratePerSec: Math.round((this.statBatches * 1000) / durationMs),
    };
    // A chord across a semicircle means samples vanished mid-stroke: time
    // starvation (no dispatch) or distance teleport (no data). Rare enough
    // to log; paste it to us and we will see which one it was.
    if (this.statMaxGapMs > 250 || this.statMaxJumpPx > 160) {
      console.log('[review] stroke gap', lastStrokeStats);
    }
  }

  onDown(_engine: Engine, p: PointerInfo): void {
    // Mouse needs almost no stabilization (a desk is not a hand): cap its
    // effective strength — at 100 the filter trails so far behind a fast
    // flick that catch-up cuts straight across the curve (the chord).
    const raw = settings.pen.smoothing;
    const eff = p.pointerType === 'mouse' ? Math.min(raw, 30) : raw;
    this.smoother = createStrokeSmoother(eff);
    const s = this.smoother.push(p.world.x, p.world.y);
    this.pts = [s.x, s.y];
    this.statReset(p.pointerType, p.world);
    this.capturePressure = p.pointerType === 'pen';
    this.pressures = this.capturePressure ? [clampPressure(p.pressure)] : [];
    this.last = p.world;
    this.active = true;
    this.shift = p.shift;
    this.straightDwell.reset();
    this.clearDwellTimer();
    _engine.orbitFx.resetSprinkle();
    store.beginGesture();
  }

  onMove(engine: Engine, p: PointerInfo): void {
    if (!this.active) return;
    this.statBatches += 1;
    const nowMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.straightDwell.track(p.screen.x, p.screen.y, nowMs);
    this.restartDwellTimer(engine);
    const dt = nowMs - this.statLastT;
    this.statLastT = nowMs;
    if (dt > this.statMaxGapMs) this.statMaxGapMs = dt;
    if (this.statLastRaw) {
      const jump =
        Math.hypot(p.world.x - this.statLastRaw.x, p.world.y - this.statLastRaw.y) *
        engine.camera.zoom;
      if (jump > this.statMaxJumpPx) this.statMaxJumpPx = jump;
    }
    this.statLastRaw = { ...p.world };
    this.lastScreen = { ...p.screen };
    this.shift = p.shift;
    if (this.shift) {
      this.statShiftDrops += 1;
      this.last = p.world;
      return;
    }
    this.last = p.world;
    const s = this.smoother.push(p.world.x, p.world.y);
    const n = this.pts.length;
    if (n >= 2 && Math.hypot(s.x - this.pts[n - 2], s.y - this.pts[n - 1]) < 2 / engine.camera.zoom) return;
    this.pts.push(s.x, s.y);
    this.statKept += 1;
    if (this.capturePressure) this.pressures.push(clampPressure(p.pressure));
    const pen = effectivePen();
    if (n >= 2) engine.orbitSprinkle(this.pts[n - 2], this.pts[n - 1], s.x, s.y, pen.color);
    publishDraft({
      kind: 'pen',
      points: this.pts,
      stroke: pen.color,
      strokeWidth: pen.width,
      alpha: pen.alpha,
      ...(pen.dash ? { dashed: true } : {}),
      ...(pen.laser ? { laser: true } : {}),
    });
  }

  onUp(engine: Engine): void {
    try {
      // A perfectly still pointer sends no moves, so the dwell clock is
      // settled here too: holding 2s then letting go lands the free aim.
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      this.straightDwell.track(this.lastScreen.x, this.lastScreen.y, nowMs);
      this.endStroke(engine);
    } finally {
      this.straightDwell.reset();
      this.clearDwellTimer();
      this.statReport(this.statCommitted);
    }
  }

  private endStroke(engine: Engine): void {
    if (!this.active) return;
    this.active = false;
    publishDraft(null);
    const shift = this.shift;
    this.shift = false;
    const points = shift ? this.straightPoints() : this.pts;
    const pen = effectivePen();
    // Laser pointer: glowing trail only — fade locally + on peers, never a shape.
    if (pen.laser && !shift && points.length >= 4) {
      engine.pushLaserFade(points.slice(), pen.color, pen.width);
      this.pts = [];
      this.pressures = [];
      this.capturePressure = false;
      this.last = null;
      store.endGesture();
      return;
    }
    const pressures = this.capturePressure
      ? shift
        ? [this.pressures[0] ?? 0.5, this.pressures.at(-1) ?? 0.5]
        : this.pressures
      : [];
    if (points.length < 2) {
      this.pts = [];
      this.pressures = [];
      this.capturePressure = false;
      this.last = null;
      store.endGesture();
      return;
    }

    // Shape recognition (prefs): snap neat strokes to geometry.
    if (!shift && readPrefs().recognizeShapes) {
      const guess = recognizeStroke(points);
      if (guess) {
        const pen = effectivePen();
        if (guess.kind === 'rect' || guess.kind === 'ellipse') {
          this.statCommitted = true;
          store.addShape({
            type: guess.kind,
            x: guess.x,
            y: guess.y,
            w: guess.w,
            h: guess.h,
            fill: shapeFillValue(),
            stroke: pen.color,
            strokeWidth: Math.max(settings.shape.strokeWidth, pen.width),
            ...(guess.kind === 'rect'
              ? { cornerRadius: settings.shape.rounded ? RECT_CORNER_RADIUS : 0 }
              : {}),
          });
          this.pts = [];
          this.pressures = [];
          this.capturePressure = false;
          this.last = null;
          store.endGesture();
          return;
        }
        if (guess.kind === 'line' || guess.kind === 'arrow') {
          const pad = 6;
          const minX = Math.min(guess.x0, guess.x1) - pad;
          const minY = Math.min(guess.y0, guess.y1) - pad;
          const maxX = Math.max(guess.x0, guess.x1) + pad;
          const maxY = Math.max(guess.y0, guess.y1) + pad;
          this.statCommitted = true;
          store.addShape({
            type: 'arrow',
            x: minX,
            y: minY,
            w: maxX - minX,
            h: maxY - minY,
            fill: 'transparent',
            stroke: pen.color,
            strokeWidth: Math.max(settings.shape.strokeWidth, pen.width),
            arrowHead: guess.kind === 'line' ? 0 : settings.shape.arrowHead,
            points: [guess.x0, guess.y0, guess.x1, guess.y1],
          });
          this.pts = [];
          this.pressures = [];
          this.capturePressure = false;
          this.last = null;
          store.endGesture();
          return;
        }
      }
    }

    // Commit-time diet: RDP simplify (zoom-adaptive epsilon) + 0.1 grid
    // quantize + vertex cap. Keeps source indices so pressures stay aligned
    // with the surviving vertices.
    const { points: simpPoints, keep } = simplifyStroke(points, Math.max(0.5, 1.25 / engine.camera.zoom));
    const commitPoints = quantizePoints(simpPoints);
    const commitPressures = this.capturePressure
      ? keep.map((i) => pressures[i] ?? 0.5).map((p) => Math.round(p * 255) / 255)
      : [];
    const pad = pen.width / 2 + 2;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < commitPoints.length; i += 2) {
      minX = Math.min(minX, commitPoints[i]);
      maxX = Math.max(maxX, commitPoints[i]);
      minY = Math.min(minY, commitPoints[i + 1]);
      maxY = Math.max(maxY, commitPoints[i + 1]);
    }
    const slice = commitPressures.slice(0, commitPoints.length / 2);
    const hasPressure = pressureVaries(slice, commitPoints.length / 2);
    this.statCommitted = true;
    store.addShape({
      type: 'pen',
      x: minX - pad,
      y: minY - pad,
      w: maxX - minX + pad * 2,
      h: maxY - minY + pad * 2,
      fill: 'transparent',
      stroke: pen.color,
      strokeWidth: pen.width,
      alpha: pen.alpha,
      ...(pen.dash ? { dash: true } : {}),
      points: commitPoints,
      pressures: hasPressure ? slice : undefined,
    });
    this.pts = [];
    this.pressures = [];
    this.capturePressure = false;
    this.last = null;
    store.endGesture();
  }

  cancel(engine: Engine): void {
    void engine;
    this.active = false;
    this.pts = [];
    this.pressures = [];
    this.capturePressure = false;
    this.last = null;
    this.straightDwell.reset();
    this.clearDwellTimer();
    publishDraft(null);
    this.statReport(false);
    store.endGesture();
  }

  render(_engine: Engine, ctx: CanvasRenderingContext2D): void {
    if (!this.active || this.pts.length < 2 || !this.last) return;
    const pen = effectivePen();
    const points = this.shift ? this.straightPoints() : this.pts;
    if (points.length < 2) return;
    const bg = store.viewPaperBg();
    if (pen.laser) {
      // Live laser: hot glow, no commit preview semantics to preserve.
      ctx.save();
      ctx.shadowColor = pen.color;
      ctx.shadowBlur = 18;
      drawPenStroke(
        ctx,
        points,
        pen.width,
        displayInk(pen.color, bg),
        1,
        undefined
      );
      ctx.restore();
      return;
    }
    drawPenStroke(
      ctx,
      points,
      pen.width,
      displayInk(pen.color, bg),
      pen.alpha * 0.9,
      this.shift || !this.capturePressure ? undefined : this.pressures,
      pen.dash
    );
  }

  private straightPoints(): number[] {
    const ax = this.pts[0];
    const ay = this.pts[1];
    const bx = this.last?.x ?? ax;
    const by = this.last?.y ?? ay;
    // Dwelled hold releases the magnet: the line lands exactly where aimed.
    if (this.straightDwell.released) return [ax, ay, bx, by];
    const end = snapStraightEnd(ax, ay, bx, by);
    return [ax, ay, end.x, end.y];
  }
}

function clampPressure(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return 0.5;
  return Math.min(1, Math.max(0.05, raw));
}

export function snapStraightEnd(x0: number, y0: number, x1: number, y1: number): { x: number; y: number } {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return { x: x1, y: y1 };
  // The rotation magnet governs every angle snap, including shift-drawn
  // lines: off means free everywhere, as the setting hint promises.
  if (!readPrefs().rotateSnap) return { x: x1, y: y1 };
  const ang = Math.atan2(dy, dx);
  const rounded = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
  if (Math.abs(ang - rounded) < 0.07) {
    return { x: x0 + Math.cos(rounded) * len, y: y0 + Math.sin(rounded) * len };
  }
  return { x: x1, y: y1 };
}

abstract class BoxTool extends Tool {
  abstract readonly shapeType: 'rect' | 'ellipse' | 'sticky' | 'graph' | 'calculator' | 'diamond' | 'frame' | 'triangle' | 'parallelogram' | 'hexagon' | 'cylinder' | 'terminator' | 'subroutine' | 'display' | 'table' | 'flashcard' | 'die' | 'star' | 'pentagon' | 'octagon' | 'cross' | 'comment';
  abstract readonly defaultW: number;
  abstract readonly defaultH: number;
  protected start: { x: number; y: number } | null = null;
  protected cur: { x: number; y: number } | null = null;
  protected movedScreen = 0;
  protected shift = false;

  onDown(_engine: Engine, p: PointerInfo): void {
    this.start = p.world;
    this.cur = p.world;
    this.movedScreen = 0;
    this.shift = p.shift;
  }

  onMove(engine: Engine, p: PointerInfo): void {
    if (!this.start) return;
    this.movedScreen = Math.max(
      this.movedScreen,
      Math.hypot(p.world.x - this.start.x, p.world.y - this.start.y) * engine.camera.zoom
    );
    this.cur = p.world;
    this.shift = p.shift;
  }

  onUp(engine: Engine, p: PointerInfo): void {
    // Shapes are drag-only (A→B): a click plants nothing, so double-clicks
    // can never twin a figure and always fall through to tool reset.
    if (!this.start || this.movedScreen < dragThresholdPx()) {
      this.resetDraw();
      return;
    }
    const extra =
      this.shapeType === 'rect'
        ? { cornerRadius: settings.shape.rounded ? RECT_CORNER_RADIUS : 0 }
        : {};
    const id = this.finishShape(p, extra);
    if (!id) return;
    if (this.shapeType === 'sticky') engine.openTextEditor(id);
    if (this.shapeType === 'graph') engine.openGraphEditor(id);
    if (this.shapeType === 'calculator') engine.openCalculator(id);
  }

  cancel(_engine: Engine): void {
    this.resetDraw();
  }

  protected resetDraw(): void {
    this.start = this.cur = null;
    this.shift = false;
    this.movedScreen = 0;
  }

  protected previewBox(): ShapeBox | null {
    if (!this.start || !this.cur) return null;
    return this.shift ? squareFromAnchor(this.start, this.cur) : normalizeBox(this.start, this.cur);
  }

  /** Drag honours Shift-to-square (clicks plant nothing — drag-only). */
  protected commitDrawnBox(p: PointerInfo): ShapeBox | null {
    if (!this.start || !this.cur) return null;
    this.shift = p.shift;
    let box: ShapeBox;
    if (this.movedScreen < dragThresholdPx()) {
      box = {
        x: p.world.x - this.defaultW / 2,
        y: p.world.y - this.defaultH / 2,
        w: this.defaultW,
        h: this.defaultH,
      };
    } else {
      box = this.previewBox() ?? normalizeBox(this.start, this.cur);
    }
    this.resetDraw();
    return box;
  }

  protected finishShape(p: PointerInfo, extra: Partial<ShapeView> = {}): string | null {
    const box = this.commitDrawnBox(p);
    if (!box) return null;
    const { fill, stroke, strokeWidth, ...rest } = extra;
    return store.addShape({
      type: this.shapeType,
      ...box,
      fill: fill ?? shapeFillValue(),
      stroke: stroke ?? shapeStrokeValue(),
      strokeWidth: strokeWidth ?? settings.shape.strokeWidth,
      ...rest,
    });
  }

  /** Save + dash stroke; caller fills/strokes the path then restore(). */
  protected beginPreview(engine: Engine, ctx: CanvasRenderingContext2D): ShapeBox | null {
    const box = this.previewBox();
    if (!box) return null;
    const s = 1 / engine.camera.zoom;
    const fill = shapeFillValue();
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([4 * s, 4 * s]);
    if (hasFill(fill)) {
      ctx.fillStyle = fill.length === 7 ? fill + '22' : withAlpha(fill, 0.13);
    } else {
      ctx.fillStyle = 'transparent';
    }
    return box;
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const drawBox = this.previewBox();
    if (!drawBox) return;
    const s = 1 / engine.camera.zoom;
    const fill = shapeFillValue();
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([4 * s, 4 * s]);
    ctx.beginPath();
    if (this.shapeType === 'ellipse') {
      ctx.ellipse(drawBox.x + drawBox.w / 2, drawBox.y + drawBox.h / 2, drawBox.w / 2, drawBox.h / 2, 0, 0, Math.PI * 2);
    } else if (this.shapeType === 'rect') {
      const rr = settings.shape.rounded ? RECT_CORNER_RADIUS : 0;
      if (rr > 0) ctx.roundRect(drawBox.x, drawBox.y, drawBox.w, drawBox.h, rr);
      else ctx.rect(drawBox.x, drawBox.y, drawBox.w, drawBox.h);
    } else {
      ctx.roundRect(drawBox.x, drawBox.y, drawBox.w, drawBox.h, 6);
    }
    if (hasFill(fill)) {
      ctx.fillStyle = fill.length === 7 ? fill + '22' : withAlpha(fill, 0.13);
      ctx.fill();
    }
    ctx.stroke();
    ctx.restore();
  }
}

export class RectTool extends BoxTool {
  readonly id = 'rect';
  readonly shapeType = 'rect';
  readonly defaultW = 120;
  readonly defaultH = 80;
}

export class EllipseTool extends BoxTool {
  readonly id = 'ellipse';
  readonly shapeType = 'ellipse';
  readonly defaultW = 120;
  readonly defaultH = 80;
}

export class StickyTool extends BoxTool {
  readonly id = 'sticky';
  readonly shapeType = 'sticky';
  readonly defaultW = 180;
  readonly defaultH = 120;

  onUp(engine: Engine, p: PointerInfo): void {
    const box = this.commitDrawnBox(p);
    if (!box) return;
    const id = store.addShape({
      type: 'sticky',
      ...box,
      // Always store classic sticky colors — Orbit remaps at draw time.
      fill: COLORS.sticky,
      stroke: COLORS.stickyStroke,
      strokeWidth: 2,
      textColor: '#3a2f00',
    });
    engine.openTextEditor(id);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.previewBox();
    if (!box) return;
    const s = 1 / engine.camera.zoom;
    const orbit = isOrbitPaper(store.viewPaperBg());
    const fill = orbit ? ORBIT_DRAW.sticky : COLORS.sticky;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = fill + '88';
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([4 * s, 4 * s]);
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, 8);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class CommentTool extends BoxTool {
  readonly id = 'comment';
  readonly shapeType = 'comment';
  readonly defaultW = 28;
  readonly defaultH = 28;

  onUp(engine: Engine, p: PointerInfo): void {
    // Click plants a pin (drag is ignored — pins are screen-constant).
    const box = this.commitDrawnBox(p);
    if (!box) return;
    const id = store.addShape({
      type: 'comment',
      x: box.x + box.w / 2 - 14,
      y: box.y + box.h / 2 - 14,
      w: 28,
      h: 28,
      fill: '#748ffc',
      stroke: settings.shape.stroke,
      strokeWidth: 2,
      text: '',
      thread: '[]',
    });
    if (id) engine.openComment(id);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.previewBox();
    if (!box) return;
    const s = 1 / engine.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = 'rgba(116,143,252,0.25)';
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([4 * s, 4 * s]);
    ctx.beginPath();
    ctx.arc(box.x + box.w / 2, box.y + box.h / 2, 13 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class GraphTool extends BoxTool {
  readonly id = 'graph';
  readonly shapeType = 'graph';
  readonly defaultW = 420;
  readonly defaultH = 300;

  onUp(engine: Engine, p: PointerInfo): void {
    const id = this.finishShape(p, {
      fill: 'transparent',
      strokeWidth: 2.25,
      expr: 'sin(x)',
    });
    if (id) engine.openGraphEditor(id);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const drawBox = this.previewBox();
    if (!drawBox) return;
    const s = 1 / engine.camera.zoom;
    ctx.save();
    ctx.strokeStyle = settings.shape.stroke;
    ctx.fillStyle = 'transparent';
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([5 * s, 4 * s]);
    ctx.beginPath();
    ctx.roundRect(drawBox.x, drawBox.y, drawBox.w, drawBox.h, 10);
    ctx.stroke();
    // Mini axes hint
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    ctx.moveTo(drawBox.x + 16 * s, drawBox.y + drawBox.h - 16 * s);
    ctx.lineTo(drawBox.x + drawBox.w - 12 * s, drawBox.y + drawBox.h - 16 * s);
    ctx.moveTo(drawBox.x + 16 * s, drawBox.y + drawBox.h - 16 * s);
    ctx.lineTo(drawBox.x + 16 * s, drawBox.y + 12 * s);
    ctx.stroke();
    ctx.restore();
  }
}

export class CalculatorTool extends BoxTool {
  readonly id = 'calculator';
  readonly shapeType = 'calculator';
  readonly defaultW = CALC_REF_W;
  readonly defaultH = CALC_REF_H;

  onUp(engine: Engine, p: PointerInfo): void {
    const fields = shapeFieldsFromPersisted(defaultCalcPersisted('standard'));
    const box = this.commitDrawnBox(p);
    if (!box) return;
    const size = clampCalcSize(box.w, box.h);
    // Theme-owned face — ignore StyleBar / peer tool fill+stroke (see resolveCalcBodyFill).
    const id = store.addShape({
      type: 'calculator',
      x: box.x,
      y: box.y,
      w: size.w,
      h: size.h,
      fill: 'transparent',
      stroke: 'transparent',
      strokeWidth: 1.5,
      cornerRadius: 14,
      ...fields,
    });
    engine.openCalculator(id);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const drawBox = this.previewBox();
    if (!drawBox) return;
    const s = 1 / engine.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = withAlpha(COLORS.selection, 0.1);
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([5 * s, 4 * s]);
    ctx.beginPath();
    ctx.roundRect(drawBox.x, drawBox.y, drawBox.w, drawBox.h, 12);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.4;
    const pad = 14 * s;
    ctx.beginPath();
    ctx.roundRect(
      drawBox.x + pad,
      drawBox.y + pad * 1.6,
      Math.max(8, drawBox.w - pad * 2),
      Math.min(56 * s, drawBox.h * 0.18),
      6
    );
    ctx.stroke();
    ctx.restore();
  }
}

export class TableTool extends BoxTool {
  readonly id = 'table';
  readonly shapeType = 'table';
  readonly defaultW = TABLE_DEFAULT_COLS * TABLE_CELL_W;
  readonly defaultH = TABLE_DEFAULT_ROWS * TABLE_CELL_H;

  onUp(engine: Engine, p: PointerInfo): void {
    const box = this.commitDrawnBox(p);
    if (!box) return;
    const cols = Math.min(8, Math.max(1, Math.round(box.w / TABLE_CELL_W)));
    const rows = Math.min(12, Math.max(1, Math.round(box.h / TABLE_CELL_H)));
    store.addShape({
      type: 'table',
      ...box,
      fill: shapeFillValue(),
      stroke: shapeStrokeValue(),
      strokeWidth: settings.shape.strokeWidth,
      cols,
      rows,
      cells: normalizeTableCells(cols, rows),
      header: true,
    });
    // ponytail: no auto-edit — drop back to select, unselected, so the board stays navigable
    engine.setTool('select');
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const drawBox = this.previewBox();
    if (!drawBox) return;
    const s = 1 / engine.camera.zoom;
    const cols = Math.min(8, Math.max(1, Math.round(drawBox.w / TABLE_CELL_W)));
    const rows = Math.min(12, Math.max(1, Math.round(drawBox.h / TABLE_CELL_H)));
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = shapeFillValue();
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([5 * s, 4 * s]);
    ctx.beginPath();
    ctx.rect(drawBox.x, drawBox.y, drawBox.w, drawBox.h);
    ctx.stroke();
    // live grid hint
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1 * s;
    ctx.beginPath();
    for (let c = 1; c < cols; c++) {
      const x = drawBox.x + (c * drawBox.w) / cols;
      ctx.moveTo(x, drawBox.y);
      ctx.lineTo(x, drawBox.y + drawBox.h);
    }
    for (let r = 1; r < rows; r++) {
      const y = drawBox.y + (r * drawBox.h) / rows;
      ctx.moveTo(drawBox.x, y);
      ctx.lineTo(drawBox.x + drawBox.w, y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

/** Flowchart nodes share fill/stroke/Shift with BoxTool; some skip the text overlay. */
abstract class FlowchartTool extends BoxTool {
  protected openEditorOnCreate = true;

  onUp(engine: Engine, p: PointerInfo): void {
    const id = this.finishShape(p);
    if (!id) return;
    if (this.openEditorOnCreate) engine.openTextEditor(id);
    else engine.setTool('select');
  }
}

export class DiamondTool extends FlowchartTool {
  readonly id = 'diamond';
  readonly shapeType = 'diamond';
  readonly defaultW = 140;
  readonly defaultH = 100;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    ctx.beginPath();
    ctx.moveTo(cx, box.y);
    ctx.lineTo(box.x + box.w, cy);
    ctx.lineTo(cx, box.y + box.h);
    ctx.lineTo(box.x, cy);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class FrameTool extends BoxTool {
  readonly id = 'frame';
  readonly shapeType = 'frame';
  readonly defaultW = 420;
  readonly defaultH = 300;

  onUp(engine: Engine, p: PointerInfo): void {
    const id = this.finishShape(p, {
      fill: 'rgba(255,255,255,0.06)',
      text: t(readLocale(), 'frameDefault'),
    });
    if (id) engine.openTextEditor(id);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.previewBox();
    if (!box) return;
    const s = 1 / engine.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1.5 * s;
    ctx.setLineDash([8 * s, 6 * s]);
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, 8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = 'rgba(236,234,228,0.09)';
    ctx.fillRect(box.x, box.y, box.w, 18);
    ctx.restore();
  }
}

export class FlashcardTool extends BoxTool {
  readonly id = 'flashcard';
  readonly shapeType = 'flashcard';
  readonly defaultW = 240;
  readonly defaultH = 160;

  onUp(engine: Engine, p: PointerInfo): void {
    // Click plants a default card, drag sizes it — then type the question.
    const id = this.finishShape(p, { text: '' });
    if (id) engine.openTextEditor(id);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.previewBox();
    if (!box) return;
    const s = 1 / engine.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, 12);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class DieTool extends BoxTool {
  readonly id = 'die';
  readonly shapeType = 'die';
  readonly defaultW = 76;
  readonly defaultH = 76;

  onUp(engine: Engine, p: PointerInfo): void {
    // Click plants a rolled die, drag sizes the box. Double-click re-rolls.
    const id = this.finishShape(p, { dieValue: rollDieValue() });
    if (id) engine.setSelection([id]);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.previewBox();
    if (!box) return;
    const s = 1 / engine.camera.zoom;
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, 12);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

/** Plain geometric figures: no labels, select tool after create. */
abstract class FigureTool extends FlowchartTool {
  protected openEditorOnCreate = false;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    const pts = figurePolygon(this.shapeType as FigureKind, box.x, box.y, box.w, box.h);
    ctx.beginPath();
    pts.forEach(([px, py], i) => {
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class StarTool extends FigureTool {
  readonly id = 'star';
  readonly shapeType = 'star';
  readonly defaultW = 120;
  readonly defaultH = 120;
}

export class PentagonTool extends FigureTool {
  readonly id = 'pentagon';
  readonly shapeType = 'pentagon';
  readonly defaultW = 120;
  readonly defaultH = 110;
}

export class OctagonTool extends FigureTool {
  readonly id = 'octagon';
  readonly shapeType = 'octagon';
  readonly defaultW = 120;
  readonly defaultH = 120;
}

export class CrossTool extends FigureTool {
  readonly id = 'cross';
  readonly shapeType = 'cross';
  readonly defaultW = 100;
  readonly defaultH = 100;
}

export class TriangleTool extends FlowchartTool {
  readonly id = 'triangle';
  readonly shapeType = 'triangle';
  readonly defaultW = 140;
  readonly defaultH = 110;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    ctx.beginPath();
    ctx.moveTo(box.x + box.w / 2, box.y);
    ctx.lineTo(box.x, box.y + box.h);
    ctx.lineTo(box.x + box.w, box.y + box.h);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class ParallelogramTool extends FlowchartTool {
  readonly id = 'parallelogram';
  readonly shapeType = 'parallelogram';
  readonly defaultW = 160;
  readonly defaultH = 90;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    const skew = box.w * 0.2;
    ctx.beginPath();
    ctx.moveTo(box.x + skew, box.y);
    ctx.lineTo(box.x + box.w, box.y);
    ctx.lineTo(box.x + box.w - skew, box.y + box.h);
    ctx.lineTo(box.x, box.y + box.h);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class HexagonTool extends FlowchartTool {
  readonly id = 'hexagon';
  readonly shapeType = 'hexagon';
  readonly defaultW = 150;
  readonly defaultH = 100;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    const cy = box.y + box.h / 2;
    ctx.beginPath();
    ctx.moveTo(box.x + box.w * 0.25, box.y);
    ctx.lineTo(box.x + box.w * 0.75, box.y);
    ctx.lineTo(box.x + box.w, cy);
    ctx.lineTo(box.x + box.w * 0.75, box.y + box.h);
    ctx.lineTo(box.x + box.w * 0.25, box.y + box.h);
    ctx.lineTo(box.x, cy);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class CylinderTool extends FlowchartTool {
  readonly id = 'cylinder';
  readonly shapeType = 'cylinder';
  readonly defaultW = 120;
  readonly defaultH = 140;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    const ry = Math.min(box.h * 0.15, 18);
    const rx = box.w / 2;
    const cx = box.x + rx;
    ctx.beginPath();
    ctx.moveTo(box.x, box.y + ry);
    ctx.lineTo(box.x, box.y + box.h - ry);
    ctx.ellipse(cx, box.y + box.h - ry, rx, ry, 0, 0, Math.PI);
    ctx.lineTo(box.x + box.w, box.y + ry);
    ctx.ellipse(cx, box.y + ry, rx, ry, 0, Math.PI, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(cx, box.y + ry, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

export class TerminatorTool extends FlowchartTool {
  readonly id = 'terminator';
  readonly shapeType = 'terminator';
  readonly defaultW = 140;
  readonly defaultH = 60;
  protected openEditorOnCreate = false;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, box.h / 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class SubroutineTool extends FlowchartTool {
  readonly id = 'subroutine';
  readonly shapeType = 'subroutine';
  readonly defaultW = 160;
  readonly defaultH = 80;
  protected openEditorOnCreate = false;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, 6);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(box.x + 8, box.y);
    ctx.lineTo(box.x + 8, box.y + box.h);
    ctx.moveTo(box.x + box.w - 8, box.y);
    ctx.lineTo(box.x + box.w - 8, box.y + box.h);
    ctx.stroke();
    ctx.restore();
  }
}

export class DisplayTool extends FlowchartTool {
  readonly id = 'display';
  readonly shapeType = 'display';
  readonly defaultW = 150;
  readonly defaultH = 80;
  protected openEditorOnCreate = false;

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    const box = this.beginPreview(engine, ctx);
    if (!box) return;
    ctx.beginPath();
    ctx.moveTo(box.x, box.y);
    ctx.lineTo(box.x + box.w * 0.85, box.y);
    ctx.lineTo(box.x + box.w, box.y + box.h / 2);
    ctx.lineTo(box.x + box.w * 0.85, box.y + box.h);
    ctx.lineTo(box.x, box.y + box.h);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export class ArrowTool extends Tool {
  readonly id = 'arrow';
  cursor = 'crosshair';
  private start: { x: number; y: number } | null = null;
  private cur: { x: number; y: number } | null = null;
  private shift = false;
  /** Hold-still dwell: 2s on one spot releases the 45° magnet for this line. */
  private dwell = new AngleDwell();
  /** Fires the release even when a still pointer sends no moves (preview jumps at once). */
  private dwellTimer: ReturnType<typeof setTimeout> | null = null;
  private dwellEngine: Engine | null = null;

  private clearDwellTimer(): void {
    if (this.dwellTimer !== null) {
      clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }
    this.dwellEngine = null;
  }

  private restartDwellTimer(engine: Engine): void {
    this.clearDwellTimer();
    this.dwellEngine = engine;
    this.dwellTimer = setTimeout(() => {
      this.dwellTimer = null;
      const nowMs =
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      if (this.dwell.expire(nowMs)) this.dwellEngine?.setDirty();
    }, ANGLE_DWELL_MS);
  }

  onDown(_engine: Engine, p: PointerInfo): void {
    this.start = p.world;
    this.cur = p.world;
    this.shift = p.shift;
    this.dwell.reset();
    this.clearDwellTimer();
  }

  onMove(engine: Engine, p: PointerInfo): void {
    if (!this.start) return;
    this.cur = p.world;
    this.shift = p.shift;
    const nowMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.dwell.track(p.screen.x, p.screen.y, nowMs);
    this.restartDwellTimer(engine);
  }

  onUp(engine: Engine, p: PointerInfo): void {
    if (!this.start || !this.cur) return;
    this.shift = p.shift;
    // Settle the dwell clock on release too: a still pointer sends no moves.
    const nowMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.dwell.track(p.screen.x, p.screen.y, nowMs);
    const end = this.snappedEnd();
    if (Math.hypot(end.x - this.start.x, end.y - this.start.y) < 3 / engine.camera.zoom) {
      this.start = null;
      this.cur = null;
      this.dwell.reset();
      this.clearDwellTimer();
      return;
    }
    const draft = {
      type: 'arrow' as const,
      fill: 'transparent',
      stroke: settings.shape.stroke,
      strokeWidth: settings.shape.strokeWidth,
      arrowHead: settings.shape.arrowHead,
      points: [this.start.x, this.start.y, end.x, end.y],
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    };
    const box = arrowBounds(draft as ShapeView);
    store.addShape({ ...draft, ...box });
    this.start = null;
    this.cur = null;
    this.dwell.reset();
    this.clearDwellTimer();
  }

  cancel(_engine: Engine): void {
    this.start = null;
    this.cur = null;
    this.dwell.reset();
    this.clearDwellTimer();
  }

  render(_engine: Engine, ctx: CanvasRenderingContext2D): void {
    if (!this.start || !this.cur) return;
    const end = this.snappedEnd();
    const ax = this.start.x, ay = this.start.y, bx = end.x, by = end.y;
    // Straight preview: free arrows commit straight (glued ones bend later).
    const ang = Math.atan2(by - ay, bx - ax);
    const head = settings.shape.arrowHead;
    const ink = displayInk(settings.shape.stroke, store.viewPaperBg());
    ctx.save();
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = settings.shape.strokeWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    const hx1 = bx - head * Math.cos(ang - 0.42), hy1 = by - head * Math.sin(ang - 0.42);
    const hx2 = bx - head * Math.cos(ang + 0.42), hy2 = by - head * Math.sin(ang + 0.42);
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(hx1, hy1);
    ctx.lineTo(hx2, hy2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  private snappedEnd(): { x: number; y: number } {
    if (!this.start || !this.cur) return { x: 0, y: 0 };
    // Hold-shift snaps to 45° steps — unless the pointer dwelled and slipped
    // the magnet, or shift was never held at all.
    if (!this.shift || this.dwell.released) return this.cur;
    return snapStraightEnd(this.start.x, this.start.y, this.cur.x, this.cur.y);
  }
}

export class TextTool extends Tool {
  readonly id = 'text';
  cursor = 'text';
  private down: { x: number; y: number } | null = null;

  onDown(_engine: Engine, p: PointerInfo): void {
    this.down = p.world;
  }

  onUp(engine: Engine, p: PointerInfo): void {
    const at = this.down ?? p.world;
    this.down = null;
    // ponytail: stored color never mutates — display adapts via displayInk per viewer paper
    engine.openTextEditorAt(at.x, at.y, settings.text.size, settings.text.color);
  }

  cancel(_engine: Engine): void {
    this.down = null;
  }
}

function circleHitsShape(cx: number, cy: number, r: number, v: ShapeView): boolean {
  if (pointInShape(v, cx, cy)) return true;
  // ponytail: open strokes hit by brush radius, not by stroke-width precision —
  // otherwise a dot needs pixel-perfect aim despite the big eraser circle
  if (v.type === 'pen' && v.points) {
    return polylineDistance(v.points, cx, cy) <= v.strokeWidth / 2 + 3 + r;
  }
  // Avoid AABB false positives on non-rect shapes (triangle / diamond / hexagon corners).
  const precise = new Set([
    'ellipse',
    'diamond',
    'triangle',
    'parallelogram',
    'hexagon',
    'cylinder',
    'terminator',
    'display',
    'pen',
    'arrow',
  ]);
  if (precise.has(v.type)) {
    // Sample points on the eraser circle; hit if any lands inside the shape.
    const samples = 12;
    for (let i = 0; i < samples; i++) {
      const a = (i / samples) * Math.PI * 2;
      if (pointInShape(v, cx + Math.cos(a) * r, cy + Math.sin(a) * r)) return true;
    }
    return false;
  }
  if (shapeRotation(v)) {
    const local = worldToLocal(v, cx, cy);
    const nx = Math.max(0, Math.min(local.x, v.w));
    const ny = Math.max(0, Math.min(local.y, v.h));
    const world = localToWorld(v, nx, ny);
    return Math.hypot(cx - world.x, cy - world.y) <= r;
  }
  const nx = Math.max(v.x, Math.min(cx, v.x + v.w));
  const ny = Math.max(v.y, Math.min(cy, v.y + v.h));
  return Math.hypot(cx - nx, cy - ny) <= r;
}

/** Mark pen vertices near the eraser, including hits along open segments. */
function markPartialEraseHits(
  points: number[],
  world: { x: number; y: number },
  r: number,
  into: Set<number>
): void {
  if (points.length < 2) return;
  const r2 = r * r;
  for (let i = 0; i < points.length; i += 2) {
    const dx = points[i] - world.x;
    const dy = points[i + 1] - world.y;
    if (dx * dx + dy * dy <= r2) into.add(i / 2);
  }
  for (let i = 0; i < points.length - 2; i += 2) {
    const ax = points[i];
    const ay = points[i + 1];
    const bx = points[i + 2];
    const by = points[i + 3];
    const abx = bx - ax;
    const aby = by - ay;
    const len2 = abx * abx + aby * aby;
    if (len2 < 0.001) continue;
    const t = Math.max(0, Math.min(1, ((world.x - ax) * abx + (world.y - ay) * aby) / len2));
    const px = ax + abx * t;
    const py = ay + aby * t;
    if ((px - world.x) * (px - world.x) + (py - world.y) * (py - world.y) > r2) continue;
    // Open-segment hit: drop both endpoints so the stroke actually opens a gap.
    into.add(i / 2);
    into.add(i / 2 + 1);
  }
}

export class EraserTool extends Tool {
  readonly id = 'eraser';
  cursor = 'crosshair';
  private active = false;
  private pos: { x: number; y: number } | null = null;
  private wholeHits = new Set<string>();
  private partialHits = new Map<string, Set<number>>();
  /** Orbit reticle tick rotation (radians), advanced by eraser travel. */
  private turn = 0;
  private lastPos = { x: 0, y: 0 };

  onDown(engine: Engine, p: PointerInfo): void {
    this.active = true;
    this.pos = p.world;
    this.lastPos = p.world;
    this.wholeHits.clear();
    this.partialHits.clear();
    this.eraseAt(engine, p.world);
  }

  onMove(engine: Engine, p: PointerInfo): void {
    if (!this.active) return;
    this.pos = p.world;
    this.eraseAt(engine, p.world);
  }

  onUp(engine: Engine): void {
    this.active = false;
    this.pos = null;
    engine.commitErase();
    publishErasePreview(null);
    this.wholeHits.clear();
    this.partialHits.clear();
  }

  cancel(engine: Engine): void {
    this.active = false;
    this.pos = null;
    this.wholeHits.clear();
    this.partialHits.clear();
    engine.setErasePreview(new Set(), new Map());
    publishErasePreview(null);
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    if (!this.pos || !this.active) return;
    const r = settings.eraser.size;
    const s = 1 / engine.camera.zoom;
    if (engine.orbitFxOn()) {
      const hot = this.wholeHits.size > 0 || [...this.partialHits.values()].some((set) => set.size > 0);
      // Ticks turn with distance travelled, not time — no idle repaint needed.
      this.turn = (this.turn + Math.hypot(this.pos.x - this.lastPos.x, this.pos.y - this.lastPos.y) / r) % (Math.PI * 2);
      this.lastPos = this.pos;
      drawOrbitEraser(ctx, this.pos.x, this.pos.y, r, s, hot, this.turn);
      return;
    }
    ctx.save();
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 2 * s;
    ctx.setLineDash([4 * s, 3 * s]);
    ctx.beginPath();
    ctx.arc(this.pos.x, this.pos.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private eraseAt(engine: Engine, world: { x: number; y: number }): void {
    engine.noteEraseAt(world);
    const r = settings.eraser.size;
    const partial = settings.eraser.mode === 'partial';
    const box = { x: world.x - r, y: world.y - r, w: r * 2, h: r * 2 };
    for (const id of engine.grid.query(box)) {
      if (!store.isOnActivePage(id)) continue;
      const v = engine.views.get(id);
      if (!v || v.locked) continue;
      // ponytail: containers (photos, docs, tables, graphs, frames, flowchart nodes) are never erasable
      if (NON_ERASABLE_TYPES.has(v.type)) continue;
      if (partial && v.type === 'pen' && v.points) {
        let idx = this.partialHits.get(id);
        if (!idx) {
          idx = new Set();
          this.partialHits.set(id, idx);
        }
        markPartialEraseHits(v.points, world, r, idx);
      } else if (!this.wholeHits.has(id) && circleHitsShape(world.x, world.y, r, v)) {
        this.wholeHits.add(id);
      }
    }
    engine.setErasePreview(this.wholeHits, this.partialHits);
    const partialMap: Record<string, number[]> = {};
    for (const [id, indices] of this.partialHits) {
      partialMap[id] = [...indices];
    }
    publishErasePreview({
      x: world.x,
      y: world.y,
      r,
      mode: settings.eraser.mode,
      whole: [...this.wholeHits],
      ...(Object.keys(partialMap).length ? { partial: partialMap } : {}),
    });
  }
}

export function pointInPolygon(px: number, py: number, pts: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x;
    const yi = pts[i].y;
    const xj = pts[j].x;
    const yj = pts[j].y;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): boolean {
  const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
  if (Math.abs(den) < 1e-12) return false;
  const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den;
  const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

/** True if any polyline vertex is inside the polygon or any segment crosses an edge. */
export function polylineHitsPolygon(points: number[], poly: Array<{ x: number; y: number }>): boolean {
  if (poly.length < 3 || points.length < 2) return false;
  for (let i = 0; i + 1 < points.length; i += 2) {
    if (pointInPolygon(points[i]!, points[i + 1]!, poly)) return true;
  }
  for (let i = 0; i + 3 < points.length; i += 2) {
    for (let j = 0; j < poly.length; j++) {
      const a = poly[j]!;
      const b = poly[(j + 1) % poly.length]!;
      if (
        segmentsIntersect(
          points[i]!,
          points[i + 1]!,
          points[i + 2]!,
          points[i + 3]!,
          a.x,
          a.y,
          b.x,
          b.y
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export class LassoTool extends Tool {
  readonly id = 'lasso';
  cursor = 'crosshair';
  private pts: Array<{ x: number; y: number }> = [];
  private active = false;

  onDown(_engine: Engine, p: PointerInfo): void {
    this.pts = [{ x: p.world.x, y: p.world.y }];
    this.active = true;
  }

  onMove(engine: Engine, p: PointerInfo): void {
    if (!this.active) return;
    const last = this.pts[this.pts.length - 1];
    if (Math.hypot(p.world.x - last.x, p.world.y - last.y) < 2 / engine.camera.zoom) return;
    this.pts.push({ x: p.world.x, y: p.world.y });
  }

  onUp(engine: Engine): void {
    if (!this.active) return;
    // Snapshot then clear preview before tool swap — otherwise select re-entry
    // can keep a stale polygon / marquee / toolbar focus ring ("selecting" halo).
    const pts = this.pts;
    this.active = false;
    this.pts = [];
    if (pts.length >= 3) {
      engine.setSelection(engine.selectByPolygon(pts));
    }
    engine.clearToolTransientChrome();
    engine.setTool('select');
  }

  cancel(_engine: Engine): void {
    this.active = false;
    this.pts = [];
  }

  render(engine: Engine, ctx: CanvasRenderingContext2D): void {
    if (!this.active || this.pts.length < 2) return;
    const s = 1 / engine.camera.zoom;
    if (engine.orbitStyleOn()) {
      drawOrbitLasso(ctx, this.pts, s);
      return;
    }
    ctx.save();
    ctx.fillStyle = withAlpha(COLORS.selection, 0.12);
    ctx.strokeStyle = COLORS.selection;
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    ctx.moveTo(this.pts[0].x, this.pts[0].y);
    for (let i = 1; i < this.pts.length; i++) ctx.lineTo(this.pts[i].x, this.pts[i].y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

/** Emoji reactions: armed emoji stamps on click, stays armed for rapid fire. */
export class StampTool extends Tool {
  readonly id = 'stamp';
  cursor = 'crosshair';
  emoji = '👍';
  private ghost: { x: number; y: number } | null = null;

  onHover(_engine: Engine, p: PointerInfo): void {
    this.ghost = { ...p.world };
  }

  onMove(_engine: Engine, p: PointerInfo): void {
    this.ghost = { ...p.world };
  }

  onUp(_engine: Engine, p: PointerInfo): void {
    if (!this.emoji) return;
    const size = settings.stamp.size;
    // Slight random tilt so a row of stamps feels hand-placed.
    const rotation = (Math.random() - 0.5) * 0.35;
    store.addShape({
      type: 'text',
      x: p.world.x - size / 2,
      y: p.world.y - size / 2,
      w: size,
      h: size,
      fill: 'transparent',
      stroke: 'transparent',
      strokeWidth: 0,
      text: this.emoji,
      fontSize: size,
      textAlign: 'center',
      rotation,
    });
    store.endGesture();
  }

  render(_engine: Engine, ctx: CanvasRenderingContext2D): void {
    // Translucent ghost of the armed emoji under the cursor.
    if (!this.ghost || !this.emoji) return;
    const size = settings.stamp.size;
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.font = `${size}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.emoji, this.ghost.x, this.ghost.y);
    ctx.restore();
  }

  cancel(_engine: Engine): void {
    this.ghost = null;
  }
}

export class Tools {
  readonly select = new SelectTool();
  readonly lasso = new LassoTool();
  readonly pan = new PanTool();
  readonly pen = new PenTool();
  readonly rect = new RectTool();
  readonly ellipse = new EllipseTool();
  readonly sticky = new StickyTool();
  readonly graph = new GraphTool();
  readonly calculator = new CalculatorTool();
  readonly diamond = new DiamondTool();
  readonly frame = new FrameTool();
  readonly triangle = new TriangleTool();
  readonly parallelogram = new ParallelogramTool();
  readonly hexagon = new HexagonTool();
  readonly cylinder = new CylinderTool();
  readonly terminator = new TerminatorTool();
  readonly subroutine = new SubroutineTool();
  readonly display = new DisplayTool();
  readonly text = new TextTool();
  readonly arrow = new ArrowTool();
  readonly eraser = new EraserTool();
  readonly table = new TableTool();
  readonly flashcard = new FlashcardTool();
  readonly die = new DieTool();
  readonly comment = new CommentTool();
  readonly stamp = new StampTool();
  readonly star = new StarTool();
  readonly pentagon = new PentagonTool();
  readonly octagon = new OctagonTool();
  readonly cross = new CrossTool();

  get(id: ToolId): Tool {
    return this[id];
  }
}
