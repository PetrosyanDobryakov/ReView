import { useEffect, useMemo, useRef } from 'react';
import type { Engine } from '../engine/Engine';
import { parseDocText } from '../core/shapes';

/**
 * Transparent, selectable PDF text over the paper sheet (document mode).
 * Lines come from the import's text extraction, positioned in % of the
 * sheet; container-query units keep type scaled through zoom without
 * touching the DOM per frame. The parent toggles pointer events between
 * draw mode (none — tools work) and text-select mode (auto — real
 * selection and copy).
 */
export function PdfTextLayer({
  engine,
  paperId,
  selectable,
}: {
  engine: Engine;
  paperId: string;
  selectable: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => {
    const v = engine.views.get(paperId);
    if (!v || v.type !== 'doc') return [];
    return parseDocText(v);
  }, [engine, paperId]);

  useEffect(() => {
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const el = rootRef.current;
      if (!el) return;
      const v = engine.views.get(paperId);
      if (!v || v.type !== 'doc') {
        el.style.display = 'none';
        return;
      }
      const p = engine.worldToScreen(v.x, v.y);
      el.style.display = 'block';
      el.style.transform = `translate(${p.x}px, ${p.y}px)`;
      el.style.width = `${Math.max(1, v.w * engine.camera.zoom)}px`;
      el.style.height = `${Math.max(1, v.h * engine.camera.zoom)}px`;
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [engine, paperId]);

  if (!lines.length) return null;
  return (
    <div
      ref={rootRef}
      className="pdf-text-layer"
      style={{ pointerEvents: selectable ? 'auto' : 'none' }}
      aria-hidden={!selectable}
    >
      {lines.map((l, i) => (
        <span
          key={i}
          style={{
            left: `${l.x * 100}%`,
            top: `${l.y * 100}%`,
            width: `${Math.max(0.2, l.w * 100)}%`,
            height: `${Math.max(0.2, l.h * 100)}%`,
            fontSize: `${l.size * 100}cqw`,
          }}
        >
          {l.text}
        </span>
      ))}
    </div>
  );
}
