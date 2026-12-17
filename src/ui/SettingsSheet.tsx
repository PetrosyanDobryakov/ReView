import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  pickerChromeThemeIds,
  readCustomColors,
  writeChromeTheme,
  writeCustomColors,
  type ChromeThemeId,
  type CustomChromeColors,
} from '../core/chromeTheme';
import {
  BIND_COLOR_ORDER,
  BIND_TOOL_ORDER,
  codeToDisplay,
  getColorBind,
  getColorBinds,
  getToolBind,
  getToolBinds,
  onKeybindsChange,
  resetKeybinds,
  setColorBind,
  setToolBind,
} from '../core/keybindings';
import { readPenSlots } from '../core/penColors';
import { onSettingsChange, settings, updatePenSettings } from '../core/settings';
import { adaptInkOnce } from '../core/store';
import { LOCALES, writeLocale, type LocaleId } from '../core/locale';
import {
  changeDataFolder,
  desktopHostInfo,
  isDesktop,
  isNetLogEnabled,
  netLog,
  openBoardsFolder,
  setNetLogEnabled,
  type SyncStatus,
} from '../net';
import { ConnectionTab } from './ConnectionTab';
import { P2pPanel } from './P2pPanel';
import {
  CURSOR_SCALE_MAX,
  CURSOR_SCALE_MIN,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  readPrefs,
  writePrefs,
  type AppPrefs,
} from '../core/prefs';
import type { ToolId } from '../engine/tools';
import { getLastStrokeStats, type StrokeStats } from '../engine/tools';
import { getJankStats, getLastLoopStats, type JankStats, type LoopStats } from '../engine/Engine';

/** GPU renderer string (SwiftShader = software rendering = jank everywhere). */
function gpuRenderer(): string {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') ?? c.getContext('webgl');
    if (!gl || typeof (gl as WebGLRenderingContext).getParameter !== 'function') return 'no-webgl';
    const g = gl as WebGLRenderingContext;
    const ext = g.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : g.RENDERER;
    const r = g.getParameter(param);
    return String(r ?? 'unknown');
  } catch {
    return 'unknown';
  }
}
import { Icon, type IconName } from './icons';
import { BG_PRESETS, CHROME_LABEL, ORBIT_PAPER, modKey, pickerPaperPresets, t, type MessageKey } from './i18n';
import { isOrbitPaper } from '../core/orbit';
import { PACKET_PAPER } from '../core/orbitDraw';
import { MOTION, useExitPresence } from './motion';
import { SlideTrack } from './SlideTrack';
import { SwapText } from './SwapText';

type SettingsTab = 'system' | 'binds' | 'customize' | 'connection';

type BindTarget =
  | { kind: 'tool'; id: ToolId }
  | { kind: 'color'; color: string };

const TABS: SettingsTab[] = ['customize', 'connection', 'binds', 'system'];

const TAB_LABEL: Record<SettingsTab, MessageKey> = {
  system: 'tabSystem',
  binds: 'tabBinds',
  customize: 'tabCustomize',
  connection: 'tabConnection',
};

/** Press-and-hold to reveal the developer wires (not a secret, just out of the way). */
const DEV_HOLD_MS = 1500;

const CUSTOM_COLOR_FIELDS: Array<{
  key: keyof CustomChromeColors;
  label: 'customBg' | 'customPanel' | 'customText' | 'customAccent';
}> = [
  { key: 'bg', label: 'customBg' },
  { key: 'panel', label: 'customPanel' },
  { key: 'text', label: 'customText' },
  { key: 'accent', label: 'customAccent' },
];

const BLOCKED_BIND_CODES = new Set([
  'Escape',
  'Tab',
  'Enter',
  'Space',
  'MetaLeft',
  'MetaRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'CapsLock',
  'ContextMenu',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);

function toolBindLabel(locale: LocaleId, id: ToolId): string {
  return t(locale, id)
    .replace(/ \(.+\)$/, '')
    .replace(/ [—–-].+$/, '')
    .trim();
}

/** Last-stroke input telemetry (dev section): what the pen path saw. */
function StrokeDebug({ locale }: { locale: LocaleId }) {
  const [stats, setStats] = useState<StrokeStats | null>(() => {
    try {
      return getLastStrokeStats();
    } catch {
      return null;
    }
  });
  const [loop, setLoop] = useState<LoopStats | null>(null);
  const [jank, setJank] = useState<JankStats | null>(null);
  const [gpu] = useState(() => gpuRenderer());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => {
      try {
        setStats(getLastStrokeStats());
      } catch {
        /* ignore */
      }
      try {
        setLoop(getLastLoopStats());
      } catch {
        /* ignore */
      }
      try {
        setJank(getJankStats());
      } catch {
        /* ignore */
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  const strokeText = stats ? JSON.stringify(stats) : t(locale, 'strokeNoData');
  const loopText = `loop ${JSON.stringify(loop)} jank ${JSON.stringify(jank)} gpu ${gpu}`;
  const text = `${strokeText}\n${loopText}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      } catch {
        /* ignore */
      }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };
  return (
    <>
      <p className="sheet-hint">
        <SwapText text={t(locale, 'strokeDebugHint')} />
      </p>
      <p className="sheet-mono sheet-mono-wide" title={strokeText}>
        {strokeText}
      </p>
      <p className="sheet-mono sheet-mono-wide" title={loopText}>
        {loopText}
      </p>
      <div className="sheet-actions">
        <button type="button" className="style-btn" onClick={() => void copy()}>
          {copied ? t(locale, 'strokeCopied') : t(locale, 'strokeCopy')}
        </button>
      </div>
    </>
  );
}

function isLightPaper(hex: string): boolean {
  if (!/^#[0-9a-fA-F]{6}$/i.test(hex)) return false;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 >= 168;
}

function isListeningTarget(listening: BindTarget | null, target: BindTarget): boolean {
  if (!listening || listening.kind !== target.kind) return false;
  if (listening.kind === 'tool' && target.kind === 'tool') return listening.id === target.id;
  if (listening.kind === 'color' && target.kind === 'color') return listening.color === target.color;
  return false;
}

/** Height rollout for custom color swatches when Custom is chosen. */
function CustomSwatchRollout({ open, children }: { open: boolean; children: ReactNode }) {
  const mounted = useExitPresence(open, MOTION.sheet);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!mounted || !open) {
      setExpanded(false);
      return;
    }
    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => setExpanded(true));
    });
    return () => cancelAnimationFrame(id);
  }, [mounted, open]);

  if (!mounted) return null;
  return (
    <div className={`custom-theme-roll${expanded ? ' is-open' : ''}`}>
      <div className="custom-theme-roll-clip">
        <div className="custom-theme-row">{children}</div>
      </div>
    </div>
  );
}

export function SettingsSheet({
  open,
  locale,
  chromeTheme,
  bg,
  gridOn,
  sync,
  saved,
  nick,
  hideBoardSection = false,
  ephemeral = false,
  focusSection = null,
  onNick,
  onLocale,
  onChromeTheme,
  onBg,
  onGrid,
  onClose,
  onCompactNow = null,
}: {
  open: boolean;
  locale: LocaleId;
  chromeTheme: ChromeThemeId;
  bg: string;
  gridOn: boolean;
  sync: SyncStatus;
  saved: boolean;
  nick: string;
  hideBoardSection?: boolean;
  ephemeral?: boolean;
  focusSection?: 'connection' | null;
  onNick: (value: string) => void;
  onLocale: (id: LocaleId) => void;
  onChromeTheme: (id: ChromeThemeId) => void;
  onBg: (value: string) => void;
  onGrid: (on: boolean) => void;
  onClose: () => void;
  /** Manual compact entry (board open, owner): shown when auto-compact is off. */
  onCompactNow?: (() => void) | null;
}) {
  const mounted = useExitPresence(open, MOTION.sheetOut);
  const [tab, setTab] = useState<SettingsTab>('customize');
  const [customColors, setCustomColors] = useState<CustomChromeColors>(() => readCustomColors());
  const [prefs, setPrefs] = useState<AppPrefs>(() => readPrefs());
  const [netLogOn, setNetLogOn] = useState(() => isNetLogEnabled());
  const [devOpen, setDevOpen] = useState(false);
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);
  const desktop = isDesktop();
  const [customBoardBg, setCustomBoardBg] = useState(() => {
    // Orbit paper is its own preset, never a custom color: seeding Custom with
    // it re-applied Orbit and made Custom unreachable from the Orbit theme.
    const usable = (c: string) => /^#[0-9a-fA-F]{6}$/.test(c) && !isOrbitPaper(c);
    if (!BG_PRESETS.some((p) => p.value === bg) && usable(bg)) return bg;
    try {
      const saved = localStorage.getItem('review-custom-board-bg');
      if (saved && usable(saved)) return saved;
    } catch {
      /* ignore */
    }
    return '#3a4550';
  });
  const [toolBinds, setToolBinds] = useState(() => getToolBinds());
  const [colorBinds, setColorBinds] = useState(() => getColorBinds());
  const [listening, setListening] = useState<BindTarget | null>(null);
  const [uiScaleDraft, setUiScaleDraft] = useState<number | null>(null);
  const [cursorScaleDraft, setCursorScaleDraft] = useState<number | null>(null);
  const [penSmoothing, setPenSmoothing] = useState(() => settings.pen.smoothing ?? 0);

  const paperPresets = pickerPaperPresets(prefs.orbitUnlocked);
  const orbitPaperSelected = isOrbitPaper(bg);
  const isCustomBg = !orbitPaperSelected && !paperPresets.some((p) => p.value === bg);

  // Interface theme and board paper are picked independently: Orbit chrome
  // works over any paper and Orbit paper under any chrome.
  const leaveOrbitPaper = () => {
    if (orbitPaperSelected) onBg(PACKET_PAPER);
  };

  useEffect(() => {
    if (isCustomBg && /^#[0-9a-fA-F]{6}$/.test(bg)) {
      setCustomBoardBg(bg);
      try {
        localStorage.setItem('review-custom-board-bg', bg);
      } catch {
        /* ignore */
      }
    }
  }, [bg, isCustomBg]);

  useEffect(() => {
    if (!open) {
      setListening(null);
      return;
    }
    const syncBinds = () => {
      setToolBinds(getToolBinds());
      setColorBinds(getColorBinds());
    };
    syncBinds();
    setPrefs(readPrefs());
    setPenSmoothing(settings.pen.smoothing ?? 0);
    setNetLogOn(isNetLogEnabled());
    setResetArmed(false);
    if (isDesktop()) void desktopHostInfo().then((i) => setDataDir(i?.dataDir ?? i?.boardsDir ?? null));
    const offSettings = onSettingsChange(() => setPenSmoothing(settings.pen.smoothing ?? 0));
    const offBinds = onKeybindsChange(syncBinds);
    return () => {
      offSettings();
      offBinds();
    };
  }, [open]);

  useEffect(() => {
    if (!open || focusSection !== 'connection') return;
    setTab('connection');
  }, [open, focusSection]);

  useEffect(() => {
    if (!listening) return;

    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setListening(null);
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        if (listening.kind === 'tool') setToolBind(listening.id, '');
        else setColorBind(listening.color, '');
        setListening(null);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (BLOCKED_BIND_CODES.has(e.code)) return;
      if (/^F\d+$/.test(e.code)) return;

      if (listening.kind === 'tool') setToolBind(listening.id, e.code);
      else setColorBind(listening.color, e.code);
      setListening(null);
    };

    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening]);

  if (!mounted) return null;

  const applyCustomColor = (key: keyof CustomChromeColors, value: string) => {
    const next = { ...customColors, [key]: value };
    setCustomColors(next);
    writeCustomColors(next);
    writeChromeTheme('custom');
    onChromeTheme('custom');
  };

  const patchPrefs = (patch: Partial<AppPrefs>) => {
    setPrefs(writePrefs(patch));
  };

  const switchTab = (next: SettingsTab) => {
    if (next === tab) return;
    setListening(null);
    setTab(next);
  };

  const cancelDevHold = () => {
    if (holdTimer.current) {
      clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
    setHolding(false);
  };

  const startDevHold = () => {
    cancelDevHold();
    setHolding(true);
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null;
      setHolding(false);
      setDevOpen(true);
    }, DEV_HOLD_MS);
  };

  const resetAll = () => {
    if (!resetArmed) {
      setResetArmed(true);
      window.setTimeout(() => setResetArmed(false), 4000);
      return;
    }
    try {
      localStorage.removeItem('review-prefs');
    } catch {
      /* ignore */
    }
    try {
      localStorage.removeItem('review-net-log');
      localStorage.removeItem('REVIEW_NET_DEBUG');
    } catch {
      /* ignore */
    }
    location.reload();
  };

  const toggleListen = (target: BindTarget) => {
    setListening((cur) => (isListeningTarget(cur, target) ? null : target));
  };

  return (
    <div className={`sheet-root${open ? '' : ' is-leaving'}`} role="presentation">
      <button className="sheet-backdrop" aria-label={t(locale, 'closeSettings')} onClick={onClose} />
      <aside className="sheet" role="dialog" aria-labelledby="settings-title" aria-hidden={!open}>
        <div className="sheet-top">
          <header className="sheet-head">
            <h2 id="settings-title">
              <SwapText text={t(locale, 'settings')} />
            </h2>
            <button type="button" className="icon-btn" title={t(locale, 'close')} aria-label={t(locale, 'close')} onClick={onClose}>
              <Icon name="close" size={16} />
            </button>
          </header>

          <div role="tablist" aria-label={t(locale, 'settings')}>
            <SlideTrack className="sheet-tabs" active={tab}>
              {TABS.map((id) => (
                <button
                  type="button"
                  key={id}
                  role="tab"
                  className="style-btn"
                  id={`settings-tab-${id}`}
                  data-slide-active={tab === id ? 'true' : undefined}
                  aria-selected={tab === id}
                  aria-controls={`settings-panel-${id}`}
                  onClick={() => switchTab(id)}
                >
                  <SwapText text={t(locale, TAB_LABEL[id])} />
                </button>
              ))}
            </SlideTrack>
          </div>
        </div>

        <div className="sheet-body">
          {tab === 'system' && (
            <div id="settings-panel-system" role="tabpanel" aria-labelledby="settings-tab-system" className="sheet-panel">
              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'language')} />
                </h3>
                <SlideTrack className="locale-row" active={locale}>
                  {LOCALES.map((id) => (
                    <button
                      type="button"
                      key={id}
                      className="style-btn"
                      data-slide-active={locale === id ? 'true' : undefined}
                      aria-pressed={locale === id}
                      onClick={() => {
                        if (id === locale) return;
                        const dir = LOCALES.indexOf(id) >= LOCALES.indexOf(locale) ? '1' : '-1';
                        document.documentElement.style.setProperty('--locale-dir', dir);
                        writeLocale(id);
                        onLocale(id);
                      }}
                    >
                      {id.toUpperCase()}
                    </button>
                  ))}
                </SlideTrack>
              </section>

              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'penStylus')} />
                </h3>
                <label className="sheet-range">
                  <span>{t(locale, 'smoothing')}</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={penSmoothing}
                    onChange={(e) => {
                      const next = Math.min(100, Math.max(0, Math.round(Number(e.target.value))));
                      setPenSmoothing(next);
                      updatePenSettings({ smoothing: next });
                    }}
                  />
                  <span className="sheet-range-value">{penSmoothing}</span>
                </label>
                <p className="sheet-hint">
                  <SwapText text={t(locale, 'smoothingHint')} />
                </p>
              </section>

              {desktop ? (
                <section className="sheet-section">
                  <h3>
                    <SwapText text={t(locale, 'p2pBoardsFolder')} />
                  </h3>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'p2pDataFolder')} />
                  </p>
                  {dataDir ? (
                    <p className="sheet-mono sheet-mono-wide" title={dataDir}>
                      {dataDir}
                    </p>
                  ) : null}
                  <div className="sheet-actions">
                    <button type="button" className="style-btn" onClick={() => void openBoardsFolder()}>
                      {t(locale, 'p2pBoardsFolder')}
                    </button>
                    {dataDir ? (
                      <button
                        type="button"
                        className="style-btn"
                        disabled={moving}
                        onClick={async () => {
                          setMoving(true);
                          try {
                            if (!(await changeDataFolder())) setMoving(false);
                          } catch {
                            setMoving(false);
                          }
                        }}
                      >
                        {moving ? t(locale, 'p2pDataMoving') : t(locale, 'p2pDataChange')}
                      </button>
                    ) : null}
                  </div>
                </section>
              ) : null}

              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'devTitle')} />
                </h3>
                {!devOpen ? (
                  <>
                    <p className="sheet-hint">
                      <SwapText text={t(locale, 'devHint')} />
                    </p>
                    <div className="sheet-actions">
                      <button
                        type="button"
                        className={`style-btn dev-hold${holding ? ' is-holding' : ''}`}
                        onPointerDown={startDevHold}
                        onPointerUp={cancelDevHold}
                        onPointerLeave={cancelDevHold}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') setDevOpen(true);
                        }}
                      >
                        <span className="dev-hold-fill" aria-hidden="true" />
                        <span className="dev-hold-label">{t(locale, 'devHold')}</span>
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      role="switch"
                      className={`sheet-switch${netLogOn ? ' on' : ''}`}
                      aria-checked={netLogOn}
                      onClick={() => {
                        const next = !isNetLogEnabled();
                        setNetLogEnabled(next);
                        setNetLogOn(next);
                        if (next) netLog.info('logging enabled via settings');
                      }}
                    >
                      <span>{t(locale, 'netLog')}</span>
                      <span className="switch" aria-hidden="true">
                        <span className="switch-thumb" />
                      </span>
                    </button>
                    <p className="sheet-hint">
                      <SwapText text={t(locale, 'netLogHint')} />
                    </p>
                    <P2pPanel locale={locale} />
                    <h3>
                      <SwapText text={t(locale, 'strokeDebug')} />
                    </h3>
                    <StrokeDebug locale={locale} />
                    <div className="sheet-actions">
                      <button type="button" className="style-btn" onClick={resetAll}>
                        {resetArmed ? t(locale, 'devResetArm') : t(locale, 'devReset')}
                      </button>
                      <button type="button" className="style-btn" onClick={() => setDevOpen(false)}>
                        {t(locale, 'devClose')}
                      </button>
                    </div>
                  </>
                )}
              </section>
            </div>
          )}

          {tab === 'connection' && (
            <div id="settings-panel-connection" role="tabpanel" aria-labelledby="settings-tab-connection" className="sheet-panel">
              <ConnectionTab locale={locale} sync={sync} saved={saved} ephemeral={ephemeral} nick={nick} onNick={onNick} />
            </div>
          )}

          {tab === 'binds' && (
            <div id="settings-panel-binds" role="tabpanel" aria-labelledby="settings-tab-binds" className="sheet-panel">
              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'tools')} />
                </h3>
                <p className="sheet-hint">
                  <SwapText text={t(locale, 'bindsHint')} />
                </p>
                <ul className="bind-list">
                  {BIND_TOOL_ORDER.map((id) => {
                    const target: BindTarget = { kind: 'tool', id };
                    const code = toolBinds[id] ?? getToolBind(id);
                    const name = toolBindLabel(locale, id);
                    const active = isListeningTarget(listening, target);
                    return (
                      <li key={id} className="bind-row">
                        <span className="bind-label">
                          <Icon name={id as IconName} size={16} />
                          <span>{name}</span>
                        </span>
                        <button
                          type="button"
                          className={`bind-key${active ? ' listening' : ''}${code ? '' : ' empty'}`}
                          aria-label={`${name}: ${active ? t(locale, 'bindPress') : codeToDisplay(code)}`}
                          aria-pressed={active}
                          onClick={() => toggleListen(target)}
                        >
                          {active ? t(locale, 'bindPress') : codeToDisplay(code)}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>

              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'bindsColors')} />
                </h3>
                <ul className="bind-list">
                  {BIND_COLOR_ORDER.map((slot, index) => {
                    const slots = readPenSlots();
                    const swatch = slots[Number(slot)] ?? slots[index] ?? '#ffffff';
                    const target: BindTarget = { kind: 'color', color: slot };
                    const code = colorBinds[slot] ?? getColorBind(slot);
                    const active = isListeningTarget(listening, target);
                    const colorLabel = t(locale, 'bindColor').replace('{n}', String(index + 1));
                    return (
                      <li key={slot} className="bind-row">
                        <span className="bind-label">
                          <span className="bind-swatch" style={{ background: swatch }} aria-hidden="true" />
                          <span>{colorLabel}</span>
                        </span>
                        <button
                          type="button"
                          className={`bind-key${active ? ' listening' : ''}${code ? '' : ' empty'}`}
                          aria-label={`${colorLabel}: ${active ? t(locale, 'bindPress') : codeToDisplay(code)}`}
                          aria-pressed={active}
                          onClick={() => toggleListen(target)}
                        >
                          {active ? t(locale, 'bindPress') : codeToDisplay(code)}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>

              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'gestures')} />
                </h3>
                <ul className="sheet-keys">
                  <li>
                    {t(locale, 'wheel')} <span>{t(locale, 'zoom')}</span>
                  </li>
                  <li>
                    {t(locale, 'spaceRmb')} <span>{t(locale, 'panHint')}</span>
                  </li>
                  <li>
                    {t(locale, 'pinchTouch')} <span>{t(locale, 'pinchTouchHint')}</span>
                  </li>
                  <li>
                    {t(locale, 'longPressTouch')} <span>{t(locale, 'longPressTouchHint')}</span>
                  </li>
                  <li>
                    {t(locale, 'doubleTapTouch')} <span>{t(locale, 'doubleTapTouchHint')}</span>
                  </li>
                  <li>
                    {t(locale, 'rotateSnap')} <span>{t(locale, 'rotateSnapGesture')}</span>
                  </li>
                  <li>
                    {t(locale, 'rotateFree')} <span>{t(locale, 'rotateFreeHint')}</span>
                  </li>
                  <li>
                    {modKey()}+Z <span>{t(locale, 'undo').replace(/ \(.+\)$/, '')}</span>
                  </li>
                  <li>
                    {modKey()}+Y <span>{t(locale, 'redo').replace(/ \(.+\)$/, '')}</span>
                  </li>
                  <li>
                    H <span>{t(locale, 'showUi')}</span>
                  </li>
                  <li>
                    {modKey()}+D <span>{t(locale, 'ctxDuplicate')}</span>
                  </li>
                </ul>
              </section>

              <button
                type="button"
                className="sheet-action"
                onClick={() => {
                  setListening(null);
                  resetKeybinds();
                }}
              >
                <SwapText text={t(locale, 'bindReset')} />
              </button>
            </div>
          )}

          {tab === 'customize' && (
            <div id="settings-panel-customize" role="tabpanel" aria-labelledby="settings-tab-customize" className="sheet-panel">
              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'ui')} />
                </h3>
                <p className="sheet-hint">
                  <SwapText text={t(locale, 'uiHint')} />
                </p>
                <button
                  type="button"
                  className={`sheet-switch${prefs.orbitUnlocked ? ' on' : ''}`}
                  role="switch"
                  aria-checked={prefs.orbitUnlocked}
                  onClick={() => {
                    const next = !prefs.orbitUnlocked;
                    patchPrefs({ orbitUnlocked: next });
                    if (!next && (chromeTheme === 'orbit' || orbitPaperSelected)) {
                      leaveOrbitPaper();
                      if (chromeTheme === 'orbit') {
                        onChromeTheme('packet');
                        writeChromeTheme('packet');
                      }
                    }
                  }}
                >
                  <span className="sheet-switch-label">
                    <span>{t(locale, 'orbitUnlock')}</span>
                    <span className="orbit-slop-tag">{t(locale, 'orbitSlopTag')}</span>
                  </span>
                  <span className="switch" aria-hidden="true">
                    <span className="switch-thumb" />
                  </span>
                </button>
                <p className="sheet-hint">
                  <SwapText text={t(locale, 'orbitUnlockHint')} />
                </p>
                <SlideTrack className="theme-grid" active={chromeTheme}>
                  {pickerChromeThemeIds(prefs.orbitUnlocked).map((id) => (
                    <button
                      type="button"
                      key={id}
                      className="theme-card"
                      data-theme-preview={id}
                      data-slide-active={chromeTheme === id ? 'true' : undefined}
                      aria-pressed={chromeTheme === id}
                      style={
                        id === 'custom'
                          ? { background: customColors.bg, color: customColors.accent }
                          : undefined
                      }
                      onClick={() => {
                        if (id === chromeTheme) return;
                        onChromeTheme(id);
                        writeChromeTheme(id);
                      }}
                    >
                      {t(locale, CHROME_LABEL[id])}
                    </button>
                  ))}
                </SlideTrack>
                <CustomSwatchRollout open={chromeTheme === 'custom'}>
                  {CUSTOM_COLOR_FIELDS.map(({ key, label }) => (
                    <label
                      key={key}
                      className="custom-color"
                      title={t(locale, label)}
                      aria-label={t(locale, label)}
                      style={{ background: customColors[key] }}
                    >
                      <input
                        type="color"
                        value={customColors[key]}
                        onChange={(e) => applyCustomColor(key, e.target.value)}
                      />
                    </label>
                  ))}
                </CustomSwatchRollout>
              </section>

              {!hideBoardSection && (
                <section className="sheet-section">
                  <h3>
                    <SwapText text={t(locale, 'board')} />
                  </h3>
                  <SlideTrack className="bg-grid" active={isCustomBg ? 'custom' : orbitPaperSelected ? ORBIT_PAPER : bg}>
                    {paperPresets.map((p) => (
                      <button
                        type="button"
                        key={p.value}
                        className={`bg-card${isLightPaper(p.value) ? ' light' : ''}`}
                        data-slide-active={
                          (p.value === ORBIT_PAPER ? orbitPaperSelected : bg === p.value)
                            ? 'true'
                            : undefined
                        }
                        data-paper-preview={p.value === ORBIT_PAPER ? 'orbit' : undefined}
                        style={{ background: p.value }}
                        title={t(locale, p.label)}
                        aria-label={t(locale, p.label)}
                        aria-pressed={p.value === ORBIT_PAPER ? orbitPaperSelected : bg === p.value}
                        onClick={() => onBg(p.value)}
                      >
                        <span>{t(locale, p.label)}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      className={`bg-card${isLightPaper(isCustomBg ? bg : customBoardBg) ? ' light' : ''}`}
                      data-slide-active={isCustomBg ? 'true' : undefined}
                      style={{ background: isCustomBg ? bg : customBoardBg }}
                      title={t(locale, 'bgCustom')}
                      aria-label={t(locale, 'bgCustom')}
                      aria-pressed={isCustomBg}
                      onClick={() => onBg(customBoardBg)}
                    >
                      <span>{t(locale, 'bgCustom')}</span>
                    </button>
                  </SlideTrack>
                  <CustomSwatchRollout open={isCustomBg}>
                    <label
                      className="custom-color"
                      title={t(locale, 'bgCustom')}
                      aria-label={t(locale, 'bgCustom')}
                      style={{ background: /^#[0-9a-fA-F]{6}$/.test(bg) ? bg : customBoardBg }}
                    >
                      <input
                        type="color"
                        value={/^#[0-9a-fA-F]{6}$/.test(bg) ? bg : customBoardBg}
                        onChange={(e) => {
                          setCustomBoardBg(e.target.value);
                          onBg(e.target.value);
                        }}
                      />
                    </label>
                  </CustomSwatchRollout>
                  <button
                    type="button"
                    className={`sheet-switch${gridOn ? ' on' : ''}`}
                    role="switch"
                    aria-checked={gridOn}
                    onClick={() => onGrid(!gridOn)}
                  >
                    <span>{t(locale, 'grid')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`sheet-switch${prefs.perBoardLook ? ' on' : ''}`}
                    role="switch"
                    aria-checked={prefs.perBoardLook}
                    onClick={() => {
                      const next = !prefs.perBoardLook;
                      patchPrefs({ perBoardLook: next });
                      // Off: freeze the current look into the global paper so
                      // nothing jumps. On: App seeds this board's own paper.
                      if (!next) onBg(bg);
                    }}
                  >
                    <span>{t(locale, 'perBoardLook')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'perBoardLookHint')} />
                  </p>
                  <button
                    type="button"
                    className={`sheet-switch${prefs.adaptInkToPaper ? ' on' : ''}`}
                    role="switch"
                    aria-checked={prefs.adaptInkToPaper}
                    onClick={() => patchPrefs({ adaptInkToPaper: !prefs.adaptInkToPaper })}
                  >
                    <span>{t(locale, 'adaptInk')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'adaptInkHint')} />
                  </p>
                  <button
                    type="button"
                    className="style-btn"
                    onClick={() => {
                      const n = adaptInkOnce();
                      if (n) {
                        try { window.dispatchEvent(new CustomEvent('review-toast', { detail: { msg: `${n} — готово` } })); } catch {}
                      }
                    }}
                  >
                    {t(locale, 'adaptInkConvert')}
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'adaptInkHint')} />
                  </p>
                  <button
                    type="button"
                    className={`sheet-switch${prefs.recognizeShapes ? ' on' : ''}`}
                    role="switch"
                    aria-checked={prefs.recognizeShapes}
                    onClick={() => patchPrefs({ recognizeShapes: !prefs.recognizeShapes })}
                  >
                    <span>{t(locale, 'recognizeShapes')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'recognizeShapesHint')} />
                  </p>
                  <button
                    type="button"
                    className={`sheet-switch${prefs.rotateSnap ? ' on' : ''}`}
                    role="switch"
                    aria-checked={prefs.rotateSnap}
                    onClick={() => patchPrefs({ rotateSnap: !prefs.rotateSnap })}
                  >
                    <span>{t(locale, 'rotateSnap')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'rotateSnapHint')} />
                  </p>
                  <button
                    type="button"
                    className={`sheet-switch${prefs.rotateHandleTop ? ' on' : ''}`}
                    role="switch"
                    aria-checked={prefs.rotateHandleTop}
                    onClick={() => patchPrefs({ rotateHandleTop: !prefs.rotateHandleTop })}
                  >
                    <span>{t(locale, 'rotateHandleTop')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'rotateHandleTopHint')} />
                  </p>
                  <button
                    type="button"
                    className={`sheet-switch${prefs.smoothPeerCursors ? ' on' : ''}`}
                    role="switch"
                    aria-checked={prefs.smoothPeerCursors}
                    onClick={() => patchPrefs({ smoothPeerCursors: !prefs.smoothPeerCursors })}
                  >
                    <span>{t(locale, 'smoothPeerCursors')}</span>
                    <span className="switch" aria-hidden="true">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <p className="sheet-hint">
                    <SwapText text={t(locale, 'smoothPeerCursorsHint')} />
                  </p>
                </section>
              )}

              <section className="sheet-section">
                <h3>
                  <SwapText text={t(locale, 'advanced')} />
                </h3>
                <label className="sheet-range">
                  <span>{t(locale, 'uiScale')}</span>
                  <input
                    type="range"
                    min={UI_SCALE_MIN}
                    max={UI_SCALE_MAX}
                    step={0.05}
                    value={uiScaleDraft ?? prefs.uiScale}
                    onInput={(e) => setUiScaleDraft(Number((e.target as HTMLInputElement).value))}
                    onChange={(e) => setUiScaleDraft(Number((e.target as HTMLInputElement).value))}
                    onPointerUp={() => {
                      if (uiScaleDraft != null) {
                        patchPrefs({ uiScale: uiScaleDraft });
                        setUiScaleDraft(null);
                      }
                    }}
                    onTouchEnd={() => {
                      if (uiScaleDraft != null) {
                        patchPrefs({ uiScale: uiScaleDraft });
                        setUiScaleDraft(null);
                      }
                    }}
                    onBlur={() => {
                      if (uiScaleDraft != null) {
                        patchPrefs({ uiScale: uiScaleDraft });
                        setUiScaleDraft(null);
                      }
                    }}
                  />
                  <span className="sheet-range-value">{Math.round((uiScaleDraft ?? prefs.uiScale) * 100)}%</span>
                </label>
                <label className="sheet-range">
                  <span>{t(locale, 'toolCursorSize')}</span>
                  <input
                    type="range"
                    min={CURSOR_SCALE_MIN}
                    max={CURSOR_SCALE_MAX}
                    step={0.05}
                    value={cursorScaleDraft ?? prefs.toolCursorScale}
                    onInput={(e) => setCursorScaleDraft(Number((e.target as HTMLInputElement).value))}
                    onChange={(e) => setCursorScaleDraft(Number((e.target as HTMLInputElement).value))}
                    onPointerUp={() => {
                      if (cursorScaleDraft != null) {
                        patchPrefs({ toolCursorScale: cursorScaleDraft });
                        setCursorScaleDraft(null);
                      }
                    }}
                    onTouchEnd={() => {
                      if (cursorScaleDraft != null) {
                        patchPrefs({ toolCursorScale: cursorScaleDraft });
                        setCursorScaleDraft(null);
                      }
                    }}
                    onBlur={() => {
                      if (cursorScaleDraft != null) {
                        patchPrefs({ toolCursorScale: cursorScaleDraft });
                        setCursorScaleDraft(null);
                      }
                    }}
                  />
                  <span className="sheet-range-value">{Math.round((cursorScaleDraft ?? prefs.toolCursorScale) * 100)}%</span>
                </label>
                <button
                  type="button"
                  className={`sheet-switch${prefs.toolHoverAnim ? ' on' : ''}`}
                  role="switch"
                  aria-checked={prefs.toolHoverAnim}
                  onClick={() => patchPrefs({ toolHoverAnim: !prefs.toolHoverAnim })}
                >
                  <span>{t(locale, 'toolHoverAnim')}</span>
                  <span className="switch" aria-hidden="true">
                    <span className="switch-thumb" />
                  </span>
                </button>
                <p className="sheet-hint">
                  <SwapText text={t(locale, 'toolHoverAnimHint')} />
                </p>
                <button
                  type="button"
                  className={`sheet-switch${prefs.autoCompact ? ' on' : ''}`}
                  role="switch"
                  aria-checked={prefs.autoCompact}
                  onClick={() => patchPrefs({ autoCompact: !prefs.autoCompact })}
                >
                  <span>{t(locale, 'autoCompact')}</span>
                  <span className="switch" aria-hidden="true">
                    <span className="switch-thumb" />
                  </span>
                </button>
                <p className="sheet-hint">
                  <SwapText text={t(locale, 'autoCompactHint')} />
                </p>
                {!prefs.autoCompact && onCompactNow ? (
                  <div className="sheet-actions">
                    <button type="button" className="style-btn" onClick={onCompactNow}>
                      {t(locale, 'compactNow')}
                    </button>
                  </div>
                ) : null}
              </section>
            </div>
          )}
        </div>
        <div className="sheet-fade" aria-hidden="true" />
      </aside>
    </div>
  );
}
