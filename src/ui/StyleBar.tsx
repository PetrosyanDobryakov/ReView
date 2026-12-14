import { useRef, useState, useEffect } from 'react';
import type { ToolId } from '../engine/tools';
import type { ShapeView, TextAlign } from '../core/shapes';
import {
  penEffectFor,
  penStrokeWidthForSize,
  updateEraserSettings,
  updatePenSettings,
  updateShapeSettings,
  updateStampSettings,
  updateTextSettings,
  ARROW_HEAD_MAX,
  ARROW_HEAD_MIN,
  RECT_CORNER_RADIUS,
  SHAPE_STROKE_MAX,
  SHAPE_STROKE_MIN,
  type EraserSettings,
  type PenSettings,
  type ShapeSettings,
  type StampSettings,
  type TextSettings,
} from '../core/settings';
import { patchShapes } from '../core/store';
import {
  parseStoredRich,
  spansToHtml,
  spansToPlain,
  splitRichParagraphs,
  type RichSpan,
} from '../core/richText';

const EMOJI_PALETTE = ['😀', '😁', '😂', '🤣', '😊', '😍', '😎', '🤔', '😮', '😴', '🥳', '😢', '😡', '👍', '👎', '👏', '🙏', '💪', '🔥', '⭐', '✅', '❌', '❓', '❗', '💡', '📌', '🎉', '❤️'];
import { addCustomColor, PALETTE_HUES, readCustomColors, readPenSize, readPenSlots, removeCustomColor, writePenSize, writePenSlot } from '../core/penColors';
import type { LocaleId } from '../core/locale';
import type { EditTarget } from '../engine/Engine';
import { applyFormatToEditor, textOverlayAllowsRich, type LiveTextFormat } from '../core/textEditorFormat';
import { t } from './i18n';
import { Icon, type IconName } from './icons';
import { ChromeSelect } from './ChromeSelect';
import { MOTION, useExitPresence } from './motion';
import { hasFill, defaultFontSizeFor, rollDieValue } from '../core/shapes';

const TEXT_SIZES = [12, 14, 16, 18, 24, 32, 48, 64];
const SHAPE_TOOLS: ToolId[] = ['rect', 'ellipse', 'sticky', 'arrow', 'diamond', 'frame', 'triangle', 'parallelogram', 'hexagon', 'cylinder', 'terminator', 'subroutine', 'display', 'graph', 'calculator', 'table', 'flashcard', 'die', 'comment'];
/** Calculator keeps its own face theme — no StyleBar fill/stroke. */
const FILL_TYPES = new Set(['rect', 'ellipse', 'sticky', 'diamond', 'frame', 'triangle', 'parallelogram', 'hexagon', 'cylinder', 'terminator', 'subroutine', 'display', 'graph', 'table', 'flashcard', 'die', 'star', 'pentagon', 'octagon', 'cross', 'comment']);
const STROKE_TYPES = new Set(['rect', 'ellipse', 'arrow', 'pen', 'diamond', 'frame', 'triangle', 'parallelogram', 'hexagon', 'cylinder', 'terminator', 'subroutine', 'display', 'graph', 'table', 'flashcard', 'die', 'star', 'pentagon', 'octagon', 'cross']);
const TEXT_TYPES = new Set(['text', 'sticky', 'rect', 'ellipse', 'diamond', 'frame', 'triangle', 'parallelogram', 'hexagon', 'cylinder', 'terminator', 'subroutine', 'display', 'table']);
const CENTERED_TYPES = new Set(['rect', 'ellipse', 'diamond', 'triangle', 'parallelogram', 'hexagon', 'cylinder', 'terminator', 'subroutine', 'display']);

type FormatPatch = Partial<
  Pick<TextSettings, 'bold' | 'italic' | 'underline' | 'strike' | 'align' | 'highlight' | 'color' | 'size'>
>;

function FormatBtn({
  label,
  icon,
  active,
  onClick,
}: {
  label: string;
  icon: IconName;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`style-btn style-btn-icon${active ? ' active' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <Icon name={icon} size={16} />
    </button>
  );
}

function formatFromShape(v: ShapeView): {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  align: TextAlign;
  highlight: boolean;
  color: string;
  size: number;
} {
  return {
    bold: !!v.bold,
    italic: !!v.italic,
    underline: !!v.underline,
    strike: !!v.strike,
    align: v.textAlign ?? (CENTERED_TYPES.has(v.type) ? 'center' : 'left'),
    highlight: !!v.highlight,
    color: v.textColor ?? '',
    size: v.fontSize ?? defaultFontSizeFor(v.type),
  };
}

/**
 * Shared palette window: thickness slider (pen slots only) + shade grid +
 * customs + native picker. Self-contained (customs, outside-close); the
 * parent only opens/closes it and handles picks.
 */
function PalettePop({
  locale,
  activeColor,
  thickness,
  onPickSwatch,
  onNativeColor,
  onClose,
}: {
  locale: LocaleId;
  activeColor: string;
  thickness: { value: number; onChange: (size: number) => void } | null;
  onPickSwatch: (c: string) => void;
  onNativeColor: (c: string) => void;
  onClose: () => void;
}) {
  const [customs, setCustoms] = useState<string[]>(() => readCustomColors());
  const popRef = useRef<HTMLDivElement>(null);
  const lastAddAt = useRef(0);
  const addInputRef = useRef<HTMLInputElement>(null);

  // native 'change' fires once on dialog confirm — use it to commit to custom colors
  // (synthetic onChange fires continuously while dragging in the native picker)
  useEffect(() => {
    const el = addInputRef.current;
    if (!el) return;
    const commit = () => {
      lastAddAt.current = performance.now();
      setCustoms(addCustomColor(el.value));
    };
    el.addEventListener('change', commit);
    return () => el.removeEventListener('change', commit);
  });

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && popRef.current?.contains(e.target)) return;
      // native color dialog can emit a stray outside pointerdown on focus return
      if (performance.now() - lastAddAt.current < 600) return;
      onClose();
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [onClose]);

  const shadeRows: string[][] = [];
  for (let row = 0; row < PALETTE_HUES[0].length; row++) {
    shadeRows.push(PALETTE_HUES.map((hue) => hue[row]));
  }

  return (
    <div className="pen-pop" role="dialog" aria-label={t(locale, 'penColors')} ref={popRef}>
      {thickness ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="panel-label" style={{ flex: 'none' }}>
            {t(locale, 'brushSize')}
          </span>
          <input
            className="size-slider"
            type="range"
            min={1}
            max={20}
            value={thickness.value}
            aria-label={t(locale, 'brushSize')}
            onChange={(e) => thickness.onChange(Number(e.target.value))}
            style={{ flex: 1, minWidth: 0 }}
          />
          <span className="size-value">{thickness.value}</span>
        </div>
      ) : null}
      <div className="pen-pop-grid">
        {shadeRows.map((row, ri) =>
          row.map((c, ci) => (
            <button
              type="button"
              key={`${ri}-${ci}`}
              className={`pen-pop-swatch${activeColor === c.toLowerCase() ? ' active' : ''}`}
              style={{ background: c }}
              title={c}
              aria-label={c}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPickSwatch(c)}
            />
          ))
        )}
      </div>
      {customs.length > 0 && (
        <>
          <span className="panel-label">
            {t(locale, 'customColors')} · {t(locale, 'rightClickDelete')}
          </span>
          <div className="pen-pop-grid customs">
            {customs.map((c) => (
              <button
                type="button"
                key={c}
                className={`pen-pop-swatch${activeColor === c.toLowerCase() ? ' active' : ''}`}
                style={{ background: c }}
                title={c}
                aria-label={c}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPickSwatch(c)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCustoms(removeCustomColor(c));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Delete' || e.key === 'Backspace') {
                    e.preventDefault();
                    setCustoms(removeCustomColor(c));
                  }
                }}
              />
            ))}
          </div>
        </>
      )}
      <label className="pen-add" title={t(locale, 'addColor')}>
        <span>{t(locale, 'addColor')}</span>
        <input
          ref={addInputRef}
          type="color"
          value={/^#[0-9a-fA-F]{6}$/.test(activeColor) ? activeColor : '#ffffff'}
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            e.preventDefault();
            lastAddAt.current = performance.now();
          }}
          onChange={(e) => {
            // live: preview; customs list is committed on the native change event
            lastAddAt.current = performance.now();
            onNativeColor(e.target.value);
          }}
        />
      </label>
    </div>
  );
}

/**
 * One color cell + the shared window (pen slots use the full ColorSlots
 * with thickness-coded circles instead).
 */
function ColorCell({
  locale,
  color,
  title,
  onPick,
}: {
  locale: LocaleId;
  color: string;
  title: string;
  onPick: (c: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const shown = /^#[0-9a-fA-F]{6}$/.test(color) ? color : 'transparent';
  return (
    <span style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        className={`pen-slot${open ? ' active' : ''}`}
        style={{ background: shown, width: 22, height: 22 }}
        title={title}
        aria-label={title}
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      />
      {open ? (
        <PalettePop
          locale={locale}
          activeColor={color.toLowerCase()}
          thickness={null}
          onPickSwatch={(c) => {
            onPick(c);
            setOpen(false);
          }}
          onNativeColor={(c) => {
            onPick(c);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </span>
  );
}

/** Miro-style quick slots + palette popup (pen: thickness-coded circles). */
function ColorSlots({
  locale,
  color,
  onPick,
  thicknessOf,
  onThickness,
}: {
  locale: LocaleId;
  color: string;
  onPick: (c: string) => void;
  /** Pen mode: dot size source + thickness popup per slot. Absent = plain color slots. */
  thicknessOf?: (color: string) => number;
  onThickness?: (color: string, size: number) => void;
}) {
  const [slots, setSlots] = useState<string[]>(() => readPenSlots());
  // One popup per slot: palette (reassign) + thickness slider together.
  const [openSlot, setOpenSlot] = useState<number | null>(null);

  useEffect(() => {
    const syncSlots = () => setSlots(readPenSlots());
    window.addEventListener('review-pen-slots', syncSlots);
    return () => window.removeEventListener('review-pen-slots', syncSlots);
  }, []);

  const pick = (c: string) => {
    if (openSlot !== null) {
      writePenSlot(openSlot, c);
      setSlots(readPenSlots());
    }
    onPick(c);
    // Stays open: color + thickness are configured in the one window.
  };

  const activeColor = color.toLowerCase();
  const thickMode = typeof thicknessOf === 'function' && typeof onThickness === 'function';
  // Slot buttons scale with their thickness (thin = small circle, fat =
  // big); the cell stays fixed so the row and popup never shift around.
  const diamFor = (c: string): number | undefined => {
    if (!thickMode || !thicknessOf) return undefined;
    const s = Math.min(20, Math.max(1, thicknessOf(c)));
    return Math.round(12 + ((s - 1) / 19) * 9);
  };
  const toggleSlot = (c: string, i: number) => {
    if (openSlot === i) setOpenSlot(null);
    else {
      onPick(c);
      setOpenSlot(i);
    }
  };

  return (
    <div className="pen-slots">
      {slots.map((c, i) => {
        const diam = diamFor(c);
        const isActive = activeColor === c.toLowerCase();
        return diam !== undefined ? (
          <button
            type="button"
            key={i}
            className="pen-cell"
            title={c}
            aria-label={`color ${i + 1}`}
            aria-pressed={isActive}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggleSlot(c, i)}
            onContextMenu={(e) => {
              e.preventDefault();
              toggleSlot(c, i);
            }}
          >
            <span
              aria-hidden="true"
              className={`pen-dot${isActive ? ' active' : ''}`}
              style={{ width: diam, height: diam, background: c }}
            />
          </button>
        ) : (
          <button
            type="button"
            key={i}
            className={`pen-slot${isActive ? ' active' : ''}`}
            style={{ background: c }}
            title={c}
            aria-label={`color ${i + 1}`}
            aria-pressed={isActive}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggleSlot(c, i)}
          />
        );
      })}
      {openSlot !== null && slots[openSlot] ? (
        <PalettePop
          locale={locale}
          activeColor={activeColor}
          thickness={
            thickMode
              ? {
                  value: thicknessOf(slots[openSlot] as string),
                  onChange: (size) => {
                    onThickness(slots[openSlot] as string, size);
                    // Refresh the dots (storage is the source of truth).
                    setSlots(readPenSlots());
                  },
                }
              : null
          }
          onPickSwatch={(c) => pick(c)}
          onNativeColor={(c) => {
            writePenSlot(openSlot, c);
            setSlots(readPenSlots());
            onPick(c);
          }}
          onClose={() => setOpenSlot(null)}
        />
      ) : null}
    </div>
  );
}

export function StyleBar({
  locale,
  tool,
  selected,
  pen,
  shape,
  text,
  eraser,
  stamp,
  editing,
  editTarget,
  editLiveFormat,
  getTextEditor,
  onPatched,
  onEditStyle,
  onRemeasureText,
  onSyncEditFormat,
}: {
  locale: LocaleId;
  tool: ToolId;
  selected: ShapeView[];
  pen: PenSettings;
  shape: ShapeSettings;
  text: TextSettings;
  eraser: EraserSettings;
  stamp: StampSettings;
  editing: boolean;
  editTarget: EditTarget | null;
  editLiveFormat: LiveTextFormat | null;
  getTextEditor: () => HTMLElement | null;
  onPatched: () => void;
  onEditStyle: (patch: Partial<EditTarget>) => void;
  onRemeasureText: (ids: string[]) => void;
  onSyncEditFormat?: (root: HTMLElement, fallbackColor: string) => void;
}) {
  const drawing = selected.length === 0;
  const showEraser = tool === 'eraser';
  const showPen = tool === 'pen' && drawing;
  const showShapeDraw = SHAPE_TOOLS.includes(tool) && drawing;
  const showTextDraw = (tool === 'text' && drawing) || editing;
  const fillTargets = selected.filter((v) => FILL_TYPES.has(v.type) && !v.locked);
  const strokeTargets = selected.filter((v) => STROKE_TYPES.has(v.type) && !v.locked);
  const textTargets = selected.filter((v) => TEXT_TYPES.has(v.type) && !v.locked);
  const penTargets = selected.filter((v) => v.type === 'pen' && !v.locked);
  const flashTargets = selected.filter((v) => v.type === 'flashcard' && !v.locked);
  const dieTargets = selected.filter((v) => v.type === 'die' && !v.locked);
  const rectTargets = selected.filter((v) => v.type === 'rect' && !v.locked);
  const arrowTargets = selected.filter((v) => v.type === 'arrow' && !v.locked);
  const outlineTargets = strokeTargets.filter((v) => v.type !== 'pen');
  /** Opacity works for every type (pen carries its own alpha the same way). */
  const opacityTargets = selected.filter((v) => !v.locked);

  const showFill =
    (showShapeDraw && tool !== 'arrow' && tool !== 'calculator') || fillTargets.length > 0;
  const showStroke =
    (showShapeDraw && tool !== 'calculator') ||
    showPen ||
    strokeTargets.length > 0 ||
    penTargets.length > 0;
  const showText = showTextDraw || textTargets.length > 0;
  const showPenStyle = showPen || (penTargets.length > 0 && fillTargets.length === 0 && textTargets.length === 0);
  const showOutlineWidth =
    (showShapeDraw && tool !== 'sticky' && tool !== 'graph' && tool !== 'calculator') || outlineTargets.length > 0;
  const showCorners = tool === 'rect' || rectTargets.length > 0;
  const showArrowHead = tool === 'arrow' || arrowTargets.length > 0;
  const showOpacity = opacityTargets.length > 0;
  /** Stamp size while the stamp tool is armed (no selection). */
  const showStampSize = tool === 'stamp' && drawing;
  /** No-stroke toggle: drawing fill-capable tools, or any outlined selection. */
  const showNoStroke =
    (showShapeDraw && tool !== 'calculator' && tool !== 'pen') || outlineTargets.length > 0;
  const strokeOn =
    outlineTargets.length > 0
      ? outlineTargets.every((v) => v.stroke !== 'transparent')
      : shape.stroked;
  // Mixed multi-select edits an unclear subset (sticker rows + arrowhead at
  // once) — restrict to opacity, which is meaningful for everything. A
  // uniform multi-select keeps its full bar.
  const mixedMulti =
    selected.length > 1 &&
    opacityTargets.length > 0 &&
    !opacityTargets.every((v) => v.type === opacityTargets[0].type);
  /** Flip is a single-card action — hidden in mixed multis like everything else. */
  const showFlash = flashTargets.length > 0 && !mixedMulti;
  /** Dice sides + pip color — same single-type rule. */
  const showDie = dieTargets.length > 0 && !mixedMulti;
  const want =
    showEraser || showPenStyle || showOpacity || showFlash || showDie || showStampSize || (!mixedMulti && (showFill || showStroke || showText));
  const shown = useExitPresence(want, MOTION.enter);
  /** Emoji palette open state — lives with the other hooks (never below the early return). */
  const [emojiOpen, setEmojiOpen] = useState(false);
  const flags = mixedMulti
    ? {
        showEraser,
        showFill: false,
        showStroke: false,
        showText: false,
        showPenStyle: false,
        showOutlineWidth: false,
        showCorners: false,
        showArrowHead: false,
        showOpacity,
        showFlash: false,
        showDie: false,
        showStampSize,
      }
    : { showEraser, showFill, showStroke, showText, showPenStyle, showOutlineWidth, showCorners, showArrowHead, showOpacity, showFlash, showDie, showStampSize };
  const hold = useRef(flags);
  if (want) hold.current = flags;
  const view = hold.current;
  const mode = [
    view.showEraser,
    view.showPenStyle,
    view.showFill,
    view.showStroke,
    view.showText,
    view.showOutlineWidth,
    view.showCorners,
    view.showArrowHead,
    view.showOpacity,
    view.showFlash,
    view.showDie,
    view.showStampSize,
  ]
    .map(Number)
    .join('');

  if (!shown) return null;

  const fillValue = fillTargets[0]?.fill ?? (shape.filled ? shape.fill : 'transparent');  const fillOn = hasFill(fillValue);
  const strokeValue = strokeTargets[0]?.stroke ?? penTargets[0]?.stroke ?? (showPen ? pen.color : shape.stroke);
  const outlineWidth = outlineTargets[0]?.strokeWidth ?? shape.strokeWidth;
  const cornersRound =
    rectTargets.length > 0
      ? rectTargets.every((v) => (v.cornerRadius === undefined ? true : v.cornerRadius > 0))
      : shape.rounded;
  const arrowHeadValue = arrowTargets[0]?.arrowHead ?? shape.arrowHead;
  const opacityValue = Math.round((opacityTargets[0]?.alpha ?? 1) * 100);

  const live = editTarget && editLiveFormat
    ? {
        bold: editLiveFormat.bold,
        italic: editLiveFormat.italic,
        underline: editLiveFormat.underline,
        strike: editLiveFormat.strike,
        align: editTarget.textAlign,
        highlight: editLiveFormat.highlight,
        color: editLiveFormat.color,
        size: editTarget.fontSize,
      }
    : editTarget
    ? {
        bold: editTarget.bold,
        italic: editTarget.italic,
        underline: editTarget.underline,
        strike: editTarget.strike,
        align: editTarget.textAlign,
        highlight: editTarget.highlight,
        color: editTarget.color,
        size: editTarget.fontSize,
      }
    : textTargets[0]
      ? formatFromShape(textTargets[0])
      : {
          bold: text.bold,
          italic: text.italic,
          underline: text.underline,
          strike: text.strike,
          align: text.align,
          highlight: text.highlight,
          color: text.color,
          size: text.size,
        };

  const textValue = live.color || text.color;
  const textSize = live.size;
  const showHighlight =
    editTarget?.type === 'text' ||
    (!editTarget && tool === 'text' && drawing) ||
    (!editTarget && textTargets.length > 0 && textTargets.every((v) => v.type === 'text'));

  const applyFormat = (patch: FormatPatch) => {
    updateTextSettings(patch);
    const shapePatch: Partial<ShapeView> = {};
    if (patch.bold !== undefined) shapePatch.bold = patch.bold;
    if (patch.italic !== undefined) shapePatch.italic = patch.italic;
    if (patch.underline !== undefined) shapePatch.underline = patch.underline;
    if (patch.strike !== undefined) shapePatch.strike = patch.strike;
    if (patch.align !== undefined) shapePatch.textAlign = patch.align;
    if (patch.highlight !== undefined) shapePatch.highlight = patch.highlight;
    if (patch.size !== undefined) shapePatch.fontSize = patch.size;
    if (patch.color !== undefined) shapePatch.textColor = patch.color;

    if (textTargets.length && Object.keys(shapePatch).length && !editing) {
      patchShapes(textTargets.map((v) => [v.id, shapePatch]));
      onPatched();
      if (patch.size !== undefined) {
        onRemeasureText(textTargets.filter((v) => v.type === 'text').map((v) => v.id));
      }
    }

    if (editing) {
      const editor = getTextEditor();
      if (editor instanceof HTMLElement) {
        if (
          textOverlayAllowsRich(editTarget ?? { type: 'text' }) &&
          (patch.bold !== undefined ||
          patch.italic !== undefined ||
          patch.underline !== undefined ||
          patch.strike !== undefined ||
          patch.highlight !== undefined ||
          patch.color !== undefined)
        ) {
          applyFormatToEditor(editor, patch);
          onSyncEditFormat?.(editor, editTarget?.color ?? text.color);
        }
      }

      const editPatch: Partial<EditTarget> = {};
      const cellEdit = Boolean(editTarget?.tableCell);
      if (!cellEdit) {
        if (patch.bold !== undefined) editPatch.bold = patch.bold;
        if (patch.italic !== undefined) editPatch.italic = patch.italic;
        if (patch.underline !== undefined) editPatch.underline = patch.underline;
        if (patch.strike !== undefined) editPatch.strike = patch.strike;
        if (patch.highlight !== undefined) editPatch.highlight = patch.highlight;
      }
      if (patch.align !== undefined) editPatch.textAlign = patch.align;
      if (patch.size !== undefined) editPatch.fontSize = patch.size;
      if (patch.color !== undefined) editPatch.color = patch.color;
      if (Object.keys(editPatch).length) onEditStyle(editPatch);

      if (editTarget?.tableCell) {
        delete shapePatch.bold;
        delete shapePatch.italic;
        delete shapePatch.underline;
        delete shapePatch.strike;
        delete shapePatch.highlight;
      }
      if (editTarget?.id && Object.keys(shapePatch).length) {
        patchShapes([[editTarget.id, shapePatch]]);
        onPatched();
        // Do not remasure from stored text while the overlay is open — that
        // grows `v.w` from stale copy, while the overlay still wraps at `target.w`.
      }
      return;
    }
  };

  /** Lists: live execCommand while the overlay is open, content rewrite on selection. */
  const toggleList = (kind: 'bullet' | 'ordered') => {
    const editor = getTextEditor();
    if (
      editing &&
      editor instanceof HTMLElement &&
      textOverlayAllowsRich(editTarget ?? { type: 'text' })
    ) {
      editor.focus();
      try {
        document.execCommand(kind === 'bullet' ? 'insertUnorderedList' : 'insertOrderedList');
      } catch {
        /* unsupported — selection path below still works */
      }
      onSyncEditFormat?.(editor, editTarget?.color ?? text.color);
      return;
    }
    if (editing || !textTargets.length) return;
    const patches: Array<[string, Partial<ShapeView>]> = [];
    const remeasure: string[] = [];
    for (const v of textTargets) {
      if (v.type === 'table') continue;
      const spans = parseStoredRich(v.text, v.richHtml, {
        bold: v.bold,
        italic: v.italic,
        underline: v.underline,
        strike: v.strike,
        highlight: v.highlight,
        color: v.textColor,
      });
      const paras = splitRichParagraphs(spans);
      const nonEmpty = paras.filter((p) => p.length > 0);
      if (!nonEmpty.length) continue;
      const allSet = nonEmpty.every((p) => p[0]?.list === kind);
      const out: RichSpan[] = [];
      paras.forEach((para, i) => {
        if (i > 0) out.push({ text: '\n' });
        if (!para.length) return;
        const head = { ...para[0] };
        if (allSet) {
          delete head.list;
          delete head.listDepth;
        } else {
          head.list = kind;
          head.listDepth = 0;
        }
        out.push(head, ...para.slice(1));
      });
      patches.push([
        v.id,
        { text: spansToPlain(out), richHtml: spansToHtml(out) },
      ]);
      if (v.type === 'text') remeasure.push(v.id);
    }
    if (patches.length) {
      patchShapes(patches);
      onPatched();
      if (remeasure.length) onRemeasureText(remeasure);
    }
  };

  /** Emoji: straight into the open overlay (the stamp tool covers canvas emoji). */
  const insertEmoji = (emoji: string) => {
    const editor = getTextEditor();
    if (!editing || !(editor instanceof HTMLElement)) return;
    editor.focus();
    try {
      document.execCommand('insertText', false, emoji);
    } catch {
      /* ignore */
    }
    onSyncEditFormat?.(editor, editTarget?.color ?? text.color);
  };

  const listActive: 'bullet' | 'ordered' | null = editing
    ? (() => {
        try {
          if (document.queryCommandState('insertUnorderedList')) return 'bullet';
          if (document.queryCommandState('insertOrderedList')) return 'ordered';
        } catch {
          /* ignore */
        }
        return null;
      })()
    : (() => {
        const lists = textTargets
          .filter((v) => v.type !== 'table')
          .map((v) => {
            const spans = parseStoredRich(v.text, v.richHtml, {});
            const paras = splitRichParagraphs(spans).filter((p) => p.length > 0);
            if (!paras.length) return null;
            const first = paras[0]?.[0]?.list ?? null;
            return paras.every((p) => p[0]?.list === first) ? first : 'mixed';
          });
        if (!lists.length || lists.some((l) => l === 'mixed' || l === null)) return null;
        const first = lists[0];
        if (first !== 'bullet' && first !== 'ordered') return null;
        return lists.every((l) => l === first) ? first : null;
      })();
  const canListOrEmoji = editing || textTargets.some((v) => v.type !== 'table');
  const strokeIsPen =
    showPen || (strokeTargets.length > 0 && strokeTargets.every((v) => v.type === 'pen'));
  const pickStrokeColor = (c: string) => {
    // Holst-style: every color remembers its own brush size.
    const remembered = readPenSize(c);
    const nextSize = remembered ?? pen.size;
    updatePenSettings({ color: c, size: nextSize });
    // Picking a color re-enables the stroke (mirror of the fill cell).
    updateShapeSettings({ stroke: c, stroked: true });
    const patches: Array<[string, Partial<ShapeView>]> = [];
    for (const v of strokeTargets) patches.push([v.id, { stroke: c }]);
    for (const v of penTargets) {
      patches.push([v.id, { stroke: c, strokeWidth: penStrokeWidthForSize(v, nextSize) }]);
    }
    if (patches.length) {
      patchShapes(patches);
      onPatched();
    }
  };

  return (
    <div className={`island style-island${want ? '' : ' is-leaving'}`}>
      <div className="style-island-body" key={mode}>
      {view.showEraser && (
        <div className="style-group">
          <button
            type="button"
            className={`style-btn${eraser.mode === 'whole' ? ' active' : ''}`}
            title={t(locale, 'eraserWholeHint')}
            aria-pressed={eraser.mode === 'whole'}
            onClick={() => updateEraserSettings({ mode: 'whole' })}
          >
            {t(locale, 'eraserWhole')}
          </button>
          <button
            type="button"
            className={`style-btn${eraser.mode === 'partial' ? ' active' : ''}`}
            title={t(locale, 'eraserPartialHint')}
            aria-pressed={eraser.mode === 'partial'}
            onClick={() => updateEraserSettings({ mode: 'partial' })}
          >
            {t(locale, 'eraserPartial')}
          </button>
          <input
            className="size-slider"
            type="range"
            min={2}
            max={96}
            value={Math.min(96, Math.max(2, eraser.size))}
            title={t(locale, 'brushSize')}
            aria-label={t(locale, 'brushSize')}
            onChange={(e) => {
              updateEraserSettings({ size: Number(e.target.value) });
            }}
          />
          <span className="size-value">{eraser.size}</span>
        </div>
      )}
      {view.showStampSize && (
        <div className="style-group">
          <span className="panel-label">{t(locale, 'stampSize')}</span>
          <input
            className="size-slider"
            type="range"
            min={16}
            max={160}
            value={stamp.size}
            title={t(locale, 'stampSize')}
            aria-label={t(locale, 'stampSize')}
            onChange={(e) => {
              updateStampSettings({ size: Number(e.target.value) });
            }}
          />
          <span className="size-value">{stamp.size}</span>
        </div>
      )}
      {view.showPenStyle && (
        <div className="style-group">
          {(
            [
              { style: 'marker', label: 'marker', hint: 'markerHint' },
              { style: 'highlighter', label: 'highlighter', hint: 'highlighterHint' },
              { style: 'dashed', label: 'dashed', hint: 'dashedHint' },
              { style: 'laser', label: 'laser', hint: 'laserHint' },
            ] as const
          ).map((s) => (
            <button
              key={s.style}
              type="button"
              className={`style-btn${pen.style === s.style ? ' active' : ''}`}
              title={t(locale, s.hint)}
              aria-pressed={pen.style === s.style}
              onClick={() => {
                updatePenSettings({ style: s.style });
                // Laser leaves no shapes behind — nothing to restyle.
                if (s.style === 'laser') return;
                const next = penEffectFor(s.style, pen.size);
                if (penTargets.length) {
                  patchShapes(
                    penTargets.map((v) => [v.id, { alpha: next.alpha, strokeWidth: next.width, dash: next.dash }])
                  );
                  onPatched();
                }
              }}
            >
              {t(locale, s.label)}
            </button>
          ))}
        </div>
      )}
      {(view.showFill || view.showCorners) && (
        <div className="style-group">
          {view.showFill && (
          <>
          <span className="panel-label">{t(locale, 'fill')}</span>
          <button
            type="button"
            className={`style-btn style-btn-icon${!fillOn ? ' active' : ''}`}
            title={t(locale, 'noFill')}
            aria-label={t(locale, 'noFill')}
            aria-pressed={!fillOn}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              updateShapeSettings({ filled: false });
              if (fillTargets.length) {
                patchShapes(fillTargets.map((v) => [v.id, { fill: 'transparent' }]));
                onPatched();
              }
            }}
          >
            <Icon name="noFill" size={16} />
          </button>
          <ColorCell
            locale={locale}
            color={fillOn ? fillValue : ''}
            title={t(locale, 'fill')}
            onPick={(c) => {
              updateShapeSettings({ fill: c, filled: true });
              if (fillTargets.length) {
                patchShapes(fillTargets.map((v) => [v.id, { fill: c }]));
                onPatched();
              }
            }}
          />
          </>
          )}
          {view.showCorners && (
          <>
          <div className="toolbelt-sep" />
          <button
            type="button"
            className={`style-btn${!cornersRound ? ' active' : ''}`}
            title={t(locale, 'cornersSharp')}
            aria-pressed={!cornersRound}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              updateShapeSettings({ rounded: false });
              if (rectTargets.length) {
                patchShapes(rectTargets.map((v) => [v.id, { cornerRadius: 0 }]));
                onPatched();
              }
            }}
          >
            {t(locale, 'cornersSharp')}
          </button>
          <button
            type="button"
            className={`style-btn${cornersRound ? ' active' : ''}`}
            title={t(locale, 'cornersRound')}
            aria-pressed={cornersRound}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              updateShapeSettings({ rounded: true });
              if (rectTargets.length) {
                patchShapes(rectTargets.map((v) => [v.id, { cornerRadius: RECT_CORNER_RADIUS }]));
                onPatched();
              }
            }}
          >
            {t(locale, 'cornersRound')}
          </button>
          </>
          )}
        </div>
      )}
      {(view.showStroke || view.showOutlineWidth || view.showArrowHead || view.showOpacity) && (
        <div className="style-group">
          {view.showStroke && (
          <>
          {showNoStroke && (
          <button
            type="button"
            className={`style-btn style-btn-icon${!strokeOn ? ' active' : ''}`}
            title={t(locale, 'noStroke')}
            aria-label={t(locale, 'noStroke')}
            aria-pressed={!strokeOn}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (strokeOn) {
                updateShapeSettings({ stroked: false });
                if (outlineTargets.length) {
                  patchShapes(outlineTargets.map((v) => [v.id, { stroke: 'transparent' }]));
                  onPatched();
                }
              } else {
                updateShapeSettings({ stroked: true });
                if (outlineTargets.length) {
                  patchShapes(outlineTargets.map((v) => [v.id, { stroke: shape.stroke }]));
                  onPatched();
                }
              }
            }}
          >
            <Icon name="noFill" size={16} />
          </button>
          )}
          {strokeIsPen ? (
          <ColorSlots
            locale={locale}
            color={strokeValue}
            thicknessOf={(c) => readPenSize(c) ?? pen.size}
            onThickness={(c, size) => {
              updatePenSettings({ size });
              writePenSize(c, size);
              if (penTargets.length) {
                patchShapes(penTargets.map((v) => [v.id, { strokeWidth: penStrokeWidthForSize(v, size) }]));
                onPatched();
              }
            }}
            onPick={pickStrokeColor}
          />
          ) : (
          <ColorCell
            locale={locale}
            color={strokeValue}
            title={t(locale, 'stroke')}
            onPick={pickStrokeColor}
          />
          )}
        </>
          )}
          {view.showOutlineWidth && (
          <>
          <input
            className="size-slider"
            type="range"
            min={SHAPE_STROKE_MIN}
            max={SHAPE_STROKE_MAX}
            value={outlineWidth}
            title={t(locale, 'strokeWidth')}
            aria-label={t(locale, 'strokeWidth')}
            onChange={(e) => {
              const strokeWidth = Number(e.target.value);
              updateShapeSettings({ strokeWidth });
              if (outlineTargets.length) {
                patchShapes(outlineTargets.map((v) => [v.id, { strokeWidth }]));
                onPatched();
              }
            }}
          />
          <span className="size-value">{outlineWidth}</span>
          </>
          )}
          {view.showArrowHead && (
          <>
          <span className="panel-label">{t(locale, 'arrowHead')}</span>
          <input
            className="size-slider"
            type="range"
            min={ARROW_HEAD_MIN}
            max={ARROW_HEAD_MAX}
            value={arrowHeadValue}
            title={t(locale, 'arrowHead')}
            aria-label={t(locale, 'arrowHead')}
            onChange={(e) => {
              const arrowHead = Number(e.target.value);
              updateShapeSettings({ arrowHead });
              if (arrowTargets.length) {
                patchShapes(arrowTargets.map((v) => [v.id, { arrowHead }]));
                onPatched();
              }
            }}
          />
          <span className="size-value">{arrowHeadValue}</span>
          </>
          )}
          {view.showOpacity && (
          <>
          <span className="panel-label">{t(locale, 'opacity')}</span>
          <input
            className="size-slider"
            type="range"
            min={5}
            max={100}
            value={opacityValue}
            title={t(locale, 'opacity')}
            aria-label={t(locale, 'opacity')}
            onChange={(e) => {
              const alpha = Number(e.target.value) / 100;
              patchShapes(opacityTargets.map((v) => [v.id, { alpha }]));
              onPatched();
            }}
          />
          <span className="size-value">{opacityValue}</span>
          </>
          )}
        </div>
      )}
      {view.showFlash && (
        <div className="style-group">
          <button
            type="button"
            className="style-btn"
            title={t(locale, 'flashcardFlipHint')}
            onClick={() => {
              const anyFlipped = flashTargets.some((v) => v.flipped === true);
              patchShapes(flashTargets.map((v) => [v.id, { flipped: !anyFlipped }]));
              onPatched();
            }}
          >
            {t(locale, flashTargets.some((v) => v.flipped === true) ? 'flashcardShowQuestion' : 'flashcardShowAnswer')}
          </button>
        </div>
      )}
      {view.showDie && (
        <div className="style-group">
          <span className="panel-label">{t(locale, 'dieSides')}</span>
          {[4, 6, 8, 10, 12, 20].map((s) => {
            const cur = dieTargets[0]?.sides ?? 6;
            return (
              <button
                key={s}
                type="button"
                className={`style-btn${cur === s ? ' active' : ''}`}
                title={t(locale, 'dieSides')}
                aria-pressed={cur === s}
                onClick={() => {
                  patchShapes(dieTargets.map((v) => [v.id, { sides: s, dieValue: rollDieValue(s) }]));
                  onPatched();
                }}
              >
                {s}
              </button>
            );
          })}
          <ColorCell
            locale={locale}
            color={dieTargets[0]?.textColor ?? '#eceae4'}
            title={t(locale, 'diePips')}
            onPick={(c) => {
              patchShapes(dieTargets.map((v) => [v.id, { textColor: c }]));
              onPatched();
            }}
          />
        </div>
      )}
      {view.showText && (
        <div className="style-group">
          <div className="text-format" role="group" aria-label={t(locale, 'textFormat')}>
            <FormatBtn
              label={t(locale, 'textBold')}
              icon="bold"
              active={live.bold}
              onClick={() => applyFormat({ bold: !live.bold })}
            />
            <FormatBtn
              label={t(locale, 'textItalic')}
              icon="italic"
              active={live.italic}
              onClick={() => applyFormat({ italic: !live.italic })}
            />
            <FormatBtn
              label={t(locale, 'textUnderline')}
              icon="underline"
              active={live.underline}
              onClick={() => applyFormat({ underline: !live.underline })}
            />
            <FormatBtn
              label={t(locale, 'textStrike')}
              icon="strikethrough"
              active={live.strike}
              onClick={() => applyFormat({ strike: !live.strike })}
            />
            <div className="toolbelt-sep" />
            {showHighlight && (
              <FormatBtn
                label={t(locale, 'textHighlight')}
                icon="highlight"
                active={live.highlight}
                onClick={() => applyFormat({ highlight: !live.highlight })}
              />
            )}
            {showHighlight && <div className="toolbelt-sep" />}
            <FormatBtn
              label={t(locale, 'textAlignLeft')}
              icon="alignLeft"
              active={live.align === 'left'}
              onClick={() => applyFormat({ align: 'left' })}
            />
            <FormatBtn
              label={t(locale, 'textAlignCenter')}
              icon="alignCenterH"
              active={live.align === 'center'}
              onClick={() => applyFormat({ align: 'center' })}
            />
            <FormatBtn
              label={t(locale, 'textAlignRight')}
              icon="alignRight"
              active={live.align === 'right'}
              onClick={() => applyFormat({ align: 'right' })}
            />
            <div className="toolbelt-sep" />
            {canListOrEmoji ? (
              <>
                <FormatBtn
                  label={t(locale, 'textBullets')}
                  icon="listBullet"
                  active={listActive === 'bullet'}
                  onClick={() => toggleList('bullet')}
                />
                <FormatBtn
                  label={t(locale, 'textOrdered')}
                  icon="listOrdered"
                  active={listActive === 'ordered'}
                  onClick={() => toggleList('ordered')}
                />
                <FormatBtn
                  label={t(locale, 'textEmoji')}
                  icon="reactions"
                  active={emojiOpen}
                  onClick={() => setEmojiOpen((v) => !v)}
                />
              </>
            ) : null}
          </div>
          <div className="toolbelt-sep" />
          <ColorCell
            locale={locale}
            color={textValue}
            title={t(locale, 'textFormat')}
            onPick={(c) => {
              // ponytail: never mutate stored color — display adapts via displayInk
              applyFormat({ color: c });
            }}
          />
          <ChromeSelect
            className="size-select"
            size="md"
            preserveFocus
            value={String(textSize)}
            label={t(locale, 'textSize')}
            title={t(locale, 'textSize')}
            options={(TEXT_SIZES.includes(textSize) ? TEXT_SIZES : [...TEXT_SIZES, textSize].sort((a, b) => a - b)).map(
              (s) => ({ value: String(s), label: String(s) })
            )}
            onChange={(next) => {
              applyFormat({ size: Number(next) });
            }}
          />
          {emojiOpen && (
            <div className="emoji-grid" role="group" aria-label={t(locale, 'textEmoji')}>
              {EMOJI_PALETTE.map((e) => (
                <button
                  key={e}
                  type="button"
                  className="emoji-cell"
                  title={e}
                  aria-label={e}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => insertEmoji(e)}
                >
                  {e}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}