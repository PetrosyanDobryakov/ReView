export type PenStyle = 'marker' | 'highlighter' | 'dashed' | 'laser';

export interface PenSettings {
  color: string;
  size: number;
  style: PenStyle;
  /** Stroke stabilizer 0..100 (0 = raw input). Local-only, never synced. */
  smoothing: number;
}

export interface ShapeSettings {
  fill: string;
  stroke: string;
  /** Outline thickness for shapes / arrows. */
  strokeWidth: number;
  /** When false, new shapes get a transparent fill. */
  filled: boolean;
  /** When false, new shapes get a transparent stroke. */
  stroked: boolean;
  /** Rounded corners for rectangles (sharp when false). */
  rounded: boolean;
  /** Arrow head length in world units. */
  arrowHead: number;
}

export interface TextSettings {
  color: string;
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  align: 'left' | 'center' | 'right';
  highlight: boolean;
}

export type EraserMode = 'whole' | 'partial';

export interface EraserSettings {
  size: number;
  mode: EraserMode;
}

export interface StampSettings {
  /** Emoji stamp size in world px. */
  size: number;
}

export const SHAPE_STROKE_MIN = 1;
export const SHAPE_STROKE_MAX = 16;
export const ARROW_HEAD_MIN = 6;
export const ARROW_HEAD_MAX = 48;
export const RECT_CORNER_RADIUS = 6;

export const settings: { pen: PenSettings; shape: ShapeSettings; text: TextSettings; eraser: EraserSettings; stamp: StampSettings } = {
  pen: {
    color: '#eceae4',
    size: 3,
    style: 'marker',
    smoothing: 30,
  },
  shape: {
    fill: '#ffffff',
    stroke: '#6b6b66',
    strokeWidth: 2,
    filled: true,
    stroked: true,
    rounded: true,
    arrowHead: 14,
  },
  text: {
    color: '#eceae4',
    size: 18,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    align: 'left',
    highlight: false,
  },
  eraser: {
    size: 32,
    mode: 'whole',
  },
  stamp: {
    size: 44,
  },
};

const STORAGE_KEY = 'review-tool-settings';
/** Board whose tool snapshot is live (per-board look); null = global set. */
let activeToolBoardId: string | null = null;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
  // Per-board look: the open board's snapshot rides along so a crash or
  // board switch never loses the last pen/paper tweak (written again on
  // deactivation by setActiveToolBoard).
  if (activeToolBoardId) writeBoardTools(activeToolBoardId);
  try {
    import('./userProfile').then((m) => m.persistUserProfile());
  } catch {
    /* ignore */
  }
}

function applySettingsBag(bag: Record<string, unknown>): void {
    if (bag.pen && typeof bag.pen === 'object') {
      const p = bag.pen as Record<string, unknown>;
      if (typeof p.color === 'string') settings.pen.color = p.color;
      if (typeof p.size === 'number' && p.size > 0 && p.size < 200) settings.pen.size = p.size;
      if (p.style === 'marker' || p.style === 'highlighter' || p.style === 'dashed' || p.style === 'laser') settings.pen.style = p.style;
      if (typeof p.smoothing === 'number' && Number.isFinite(p.smoothing)) {
        settings.pen.smoothing = Math.min(100, Math.max(0, Math.round(p.smoothing)));
      }
    }
    if (bag.shape && typeof bag.shape === 'object') {
      const s = bag.shape as Record<string, unknown>;
      if (typeof s.fill === 'string') settings.shape.fill = s.fill;
      if (typeof s.stroke === 'string') settings.shape.stroke = s.stroke;
      if (typeof s.strokeWidth === 'number') {
        settings.shape.strokeWidth = clamp(s.strokeWidth, SHAPE_STROKE_MIN, SHAPE_STROKE_MAX);
      }
      if (typeof s.filled === 'boolean') settings.shape.filled = s.filled;
      if (typeof s.stroked === 'boolean') settings.shape.stroked = s.stroked;
      if (typeof s.rounded === 'boolean') settings.shape.rounded = s.rounded;
      if (typeof s.arrowHead === 'number') {
        settings.shape.arrowHead = clamp(s.arrowHead, ARROW_HEAD_MIN, ARROW_HEAD_MAX);
      }
      // Legacy: transparent fill stored without filled flag.
      if (settings.shape.fill === 'transparent' || settings.shape.fill === 'none') {
        settings.shape.filled = false;
      }
      // Legacy: transparent stroke stored without stroked flag.
      if (settings.shape.stroke === 'transparent' || settings.shape.stroke === 'none') {
        settings.shape.stroked = false;
      }
    }
    if (bag.text && typeof bag.text === 'object') {
      const t = bag.text as Record<string, unknown>;
      if (typeof t.color === 'string') settings.text.color = t.color;
      if (typeof t.size === 'number' && t.size >= 4 && t.size <= 200) settings.text.size = t.size;
      if (typeof t.bold === 'boolean') settings.text.bold = t.bold;
      if (typeof t.italic === 'boolean') settings.text.italic = t.italic;
      if (typeof t.underline === 'boolean') settings.text.underline = t.underline;
      if (typeof t.strike === 'boolean') settings.text.strike = t.strike;
      if (t.align === 'left' || t.align === 'center' || t.align === 'right') settings.text.align = t.align;
      if (typeof t.highlight === 'boolean') settings.text.highlight = t.highlight;
    }
    if (bag.eraser && typeof bag.eraser === 'object') {
      const e = bag.eraser as Record<string, unknown>;
      if (typeof e.size === 'number' && e.size > 0 && e.size < 400) settings.eraser.size = e.size;
      if (e.mode === 'whole' || e.mode === 'partial') settings.eraser.mode = e.mode;
    }
    if (bag.stamp && typeof bag.stamp === 'object') {
      const st = bag.stamp as Record<string, unknown>;
      if (typeof st.size === 'number' && st.size >= 16 && st.size <= 160) settings.stamp.size = st.size;
    }
}

function restore(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    applySettingsBag(parsed as Record<string, unknown>);
  } catch {
    /* ignore */
  }
}

restore();

type Listener = () => void;
const listeners = new Set<Listener>();

function emit(): void {
  for (const l of listeners) l();
}

export function updatePenSettings(patch: Partial<PenSettings>): void {
  Object.assign(settings.pen, patch);
  persist();
  emit();
}

export function updateShapeSettings(patch: Partial<ShapeSettings>): void {
  Object.assign(settings.shape, patch);
  if (typeof patch.strokeWidth === 'number') {
    settings.shape.strokeWidth = clamp(patch.strokeWidth, SHAPE_STROKE_MIN, SHAPE_STROKE_MAX);
  }
  if (typeof patch.arrowHead === 'number') {
    settings.shape.arrowHead = clamp(patch.arrowHead, ARROW_HEAD_MIN, ARROW_HEAD_MAX);
  }
  persist();
  emit();
}

export function updateTextSettings(patch: Partial<TextSettings>): void {
  Object.assign(settings.text, patch);
  persist();
  emit();
}

export function updateEraserSettings(patch: Partial<EraserSettings>): void {
  Object.assign(settings.eraser, patch);
  persist();
  emit();
}

export function updateStampSettings(patch: Partial<StampSettings>): void {
  Object.assign(settings.stamp, patch);
  if (typeof patch.size === 'number') {
    settings.stamp.size = Math.min(160, Math.max(16, Math.round(patch.size)));
  }
  persist();
  emit();
}

export function onSettingsChange(l: Listener): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/* ------------------------------------------------------------------ */
/* Per-board tool snapshots (per-board look). Entering a board swaps  */
/* in its remembered pen/shape/text/eraser/stamp set; leaving saves.  */
/* A board without an entry seeds from the current set, so switching  */
/* boards mid-session keeps continuity until values diverge.          */
/* ------------------------------------------------------------------ */

function boardToolsKey(boardId: string): string {
  return `${STORAGE_KEY}-${boardId}`;
}

function writeBoardTools(boardId: string): void {
  try {
    localStorage.setItem(boardToolsKey(boardId), JSON.stringify(settings));
  } catch {
    /* ignore */
  }
}

function loadBoardTools(boardId: string): boolean {
  try {
    const raw = localStorage.getItem(boardToolsKey(boardId));
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    applySettingsBag(parsed as Record<string, unknown>);
    return true;
  } catch {
    return false;
  }
}

/**
 * Point the live tool settings at a board (null = back to the global set).
 * The outgoing board's snapshot is saved first; the incoming board loads
 * its own entry when one exists.
 */
export function setActiveToolBoard(boardId: string | null): void {
  if (activeToolBoardId === boardId) return;
  if (activeToolBoardId) writeBoardTools(activeToolBoardId);
  activeToolBoardId = boardId;
  if (boardId && !loadBoardTools(boardId)) writeBoardTools(boardId);
  emit();
}

export function activeToolBoard(): string | null {
  return activeToolBoardId;
}

/** Drop a board's tool snapshot (board deleted from Home). */
export function clearBoardToolSettings(boardId: string): void {
  try {
    localStorage.removeItem(boardToolsKey(boardId));
  } catch {
    /* ignore */
  }
  if (activeToolBoardId === boardId) activeToolBoardId = null;
}

export type SettingsSnapshot = typeof settings;

export function exportSettingsSnapshot(): SettingsSnapshot {
  return {
    pen: { ...settings.pen },
    shape: { ...settings.shape },
    text: { ...settings.text },
    eraser: { ...settings.eraser },
    stamp: { ...settings.stamp },
  };
}

/** Replace in-memory tool settings from a saved profile snapshot. */
export function applySettingsSnapshot(raw: SettingsSnapshot): void {
  if (raw.pen && typeof raw.pen === 'object') Object.assign(settings.pen, raw.pen);
  if (raw.shape && typeof raw.shape === 'object') Object.assign(settings.shape, raw.shape);
  if (raw.text && typeof raw.text === 'object') Object.assign(settings.text, raw.text);
  if (raw.eraser && typeof raw.eraser === 'object') Object.assign(settings.eraser, raw.eraser);
  if (raw.stamp && typeof raw.stamp === 'object') Object.assign(settings.stamp, raw.stamp);
  if (settings.shape.fill === 'transparent' || settings.shape.fill === 'none') {
    settings.shape.filled = false;
  }
  persist();
  emit();
}

/** Fill string for newly drawn shapes (honours the no-fill toggle). */
export function shapeFillValue(): string {
  return settings.shape.filled ? settings.shape.fill : 'transparent';
}

/** Stroke string for newly drawn shapes (honours the no-stroke toggle). */
export function shapeStrokeValue(): string {
  return settings.shape.stroked ? settings.shape.stroke : 'transparent';
}

export function penEffectFor(style: PenStyle, size: number): {
  color: string;
  width: number;
  alpha: number;
  dash: boolean;
  laser: boolean;
} {
  if (style === 'highlighter') {
    return { color: settings.pen.color, width: size * 4, alpha: 0.3, dash: false, laser: false };
  }
  if (style === 'dashed') {
    return { color: settings.pen.color, width: size, alpha: 1, dash: true, laser: false };
  }
  if (style === 'laser') {
    return { color: settings.pen.color, width: size, alpha: 1, dash: false, laser: true };
  }
  return { color: settings.pen.color, width: size, alpha: 1, dash: false, laser: false };
}

export function effectivePen(): { color: string; width: number; alpha: number; dash: boolean; laser: boolean } {
  return penEffectFor(settings.pen.style, settings.pen.size);
}

/** Highlighter strokes store translucent alpha; marker strokes are opaque. */
export function strokeIsHighlighter(v: { alpha?: number }): boolean {
  return (v.alpha ?? 1) < 0.99;
}

/** Brush-size slider: scale from the selected stroke, not the current tool style. */
export function penStrokeWidthForSize(v: { alpha?: number }, size: number): number {
  return strokeIsHighlighter(v) ? size * 4 : size;
}
