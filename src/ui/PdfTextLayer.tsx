import { useEffect, useMemo, useRef } from 'react';
import type { Engine } from '../engine/Engine';
import { parseDocLinks, parseDocText } from '../core/shapes';

/**
 * Selectable PDF text over the paper sheet (document mode). Lines come from
 * the import's text extraction, positioned in % of the sheet; container-query
 * units keep type scaled through zoom without touching the DOM per frame.
 * Rendered only while the pager's text mode is on — otherwise the canvas
 * stays fully interactive (marquee, pan, wheel zoom). A clean click on
 * linked text opens the link (mirrors the canvas handler the overlay
 * otherwise shadows).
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
  const downRef = useRef<{ x: number; y: number } | null>(null);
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
  const openLinkAt = (clientX: number, clientY: number): boolean => {
    try {
      const w = engine.worldAtClient(clientX, clientY);
      const v = engine.views.get(paperId);
      if (!v || v.type !== 'doc') return false;
      for (const l of parseDocLinks(v)) {
        if (w.x >= l.x && w.x <= l.x + l.w && w.y >= l.y && w.y <= l.y + l.h) {
          window.open(l.url, '_blank', 'noopener');
          return true;
        }
      }
    } catch {
      /* ignore */
    }
    return false;
  };
  return (
    <div
      ref={rootRef}
      className="pdf-text-layer"
      style={{ pointerEvents: selectable ? 'auto' : 'none' }}
      aria-hidden={!selectable}
      onMouseDown={(e) => {
        downRef.current = { x: e.clientX, y: e.clientY };
      }}
      onMouseUp={(e) => {
        const down = downRef.current;
        downRef.current = null;
        if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
        openLinkAt(e.clientX, e.clientY);
      }}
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
