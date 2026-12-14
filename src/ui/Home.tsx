import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  listBoards,
  listTeams,
  createBoard,
  createPdfBoard,
  boardKind,
  type BoardKind,
  deleteBoardData,
  createTeam,
  deleteTeam,
  renameTeam,
  boardUrl,
  getBoard,
  ensureBoardWithId,
  saveBoardLocally,
  isBoardPersistedLocally,
  listRecentBoards,
  visitSeq,
  favTeam,
  setFavTeam,
  isOwnBoard,
  boardStorageKind,
  onBoardsChanged,
} from '../core/boards';
import { stagePdfBlank, stagePdfFile } from '../core/pdfBoard';
import type { BoardMeta, Team } from '../core/boards';
import { estimateBoardBytes, formatBoardWeight, listBoardDbNames, deleteBoardDatabase } from '../core/boardSize';
import { cloneBoard } from '../core/boardClone';
import { exportBoardFile, importBoardFile, importErrorI18nKey, MAX_V2_FILE_BYTES } from '../core/boardShare';
import { canRenameBoardOnHome, pushHomeRename } from '../core/boardTitle';
import { copyText } from '../core/pointerEnv';
import { persistBoardIfOpen } from '../core/store';
import { readPrefs, writePrefs, onPrefsChange } from '../core/prefs';
import { isOrbitPaper } from '../core/orbit';
import { applyOrbitToolDefaults, PACKET_PAPER, restoreOrbitToolDefaults } from '../core/orbitDraw';
import { t } from './i18n';
import type { LocaleId } from '../core/locale';
import { Icon } from './icons';
import { BoardStorageBadge } from './BoardStorageBadge';
import { BoardGlyph } from './BoardGlyph';
import { readLocale } from '../core/locale';
import { SettingsSheet } from './SettingsSheet';
import { NoticeCenter, type Notice } from './Notices';
import { readChromeTheme, writeChromeTheme, type ChromeThemeId } from '../core/chromeTheme';
import { writeLocale } from '../core/locale';
import { loadUser, saveUser } from '../core/user';
import { APP_BUILD, APP_VERSION, checkAppVersion, readCachedVersionStatus, RELEASES_URL, type VersionStatus } from '../core/version';
import { appInviteUrl, canSelfUpdate, installDesktopUpdate, isDesktop, resolveInviteBoardUrl } from '../net';
import { navigateThemed } from './navTransition';

const FEEDBACK_URL = 'https://onlinetestpad.com/s/ReView-survey-on-bugs-and-suggestions';

const REL_STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['second', 60],
  ['minute', 60],
  ['hour', 24],
  ['day', 7],
  ['week', 4.35],
  ['month', 12],
  ['year', Infinity],
];

function relativeTime(ts: number, localeTag: string): string {
  try {
    const rtf = new Intl.RelativeTimeFormat(localeTag, { numeric: 'auto' });
    let v = (ts - Date.now()) / 1000;
    for (const [unit, step] of REL_STEPS) {
      if (Math.abs(v) < step) return rtf.format(Math.round(v), unit);
      v /= step;
    }
  } catch {
    /* fall through */
  }
  return new Date(ts).toLocaleDateString(localeTag);
}

/** Board weights cache: instant paint, refreshed in the background (6 h TTL). */
const WEIGHTS_CACHE_KEY = 'review-board-weights-v1';
const WEIGHTS_TTL_MS = 6 * 3600_000;

type WeightsCache = Record<string, { bytes: number; at: number }>;

function readWeightsCache(): WeightsCache {
  try {
    const raw = localStorage.getItem(WEIGHTS_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: WeightsCache = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as { bytes?: unknown }).bytes === 'number' &&
        typeof (v as { at?: unknown }).at === 'number'
      ) {
        out[k] = { bytes: (v as { bytes: number }).bytes, at: (v as { at: number }).at };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readFreshWeightsCache(): Record<string, number> {
  const cache = readWeightsCache();
  const now = Date.now();
  const out: Record<string, number> = {};
  for (const [id, e] of Object.entries(cache)) {
    if (now - e.at < WEIGHTS_TTL_MS) out[id] = e.bytes;
  }
  return out;
}

function hasWeightsCache(): boolean {
  return Object.keys(readFreshWeightsCache()).length > 0;
}

/** Drop one board from the weights cache (e.g. after wiping its local data). */
function dropWeightsCache(id: string): void {
  try {
    const raw = localStorage.getItem(WEIGHTS_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(parsed, id)) return;
    delete parsed[id];
    localStorage.setItem(WEIGHTS_CACHE_KEY, JSON.stringify(parsed));
  } catch {
    /* cache is best-effort */
  }
}

export function Home({ locale: localeProp }: { locale: LocaleId }) {
  const navigate = useNavigate();
  const [locale, setLocale] = useState<LocaleId>(localeProp);
  const [chromeTheme, setChromeTheme] = useState<ChromeThemeId>(() => readChromeTheme());
  const [paperBg, setPaperBg] = useState(() => readPrefs().paperBg ?? PACKET_PAPER);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nick, setNick] = useState(() => loadUser().name);
  const [teams, setTeams] = useState<Team[]>(() => listTeams());
  const [boards, setBoards] = useState<BoardMeta[]>(() => listBoards());
  const [recent, setRecent] = useState<BoardMeta[]>(() => listRecentBoards());
  const [library, setLibrary] = useState<BoardKind>(() => {
    try {
      return localStorage.getItem('review-library') === 'pdf' ? 'pdf' : 'board';
    } catch {
      return 'board';
    }
  });
  const switchLibrary = (next: BoardKind) => {
    setLibrary(next);
    try {
      localStorage.setItem('review-library', next);
    } catch {
      /* ignore */
    }
  };
  // Library splits boards and PDFs so the two lists never mix.
  const libraryBoards = boards.filter((b) => boardKind(b) === library);
  const libraryRecent = recent.filter((b) => boardKind(b) === library);
  const [backDismissedSeq, setBackDismissedSeq] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem('review-back-dismissed');
      const n = raw === null ? NaN : Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  });
  // Centered "back to the board I came from" banner; × hides it until the
  // next board open (seq-based, so reopening the same board re-arms it).
  const backBoard = libraryRecent[0] && visitSeq() !== backDismissedSeq ? libraryRecent[0] : null;
  const dismissBackBoard = () => {
    const seq = visitSeq();
    try {
      localStorage.setItem('review-back-dismissed', String(seq));
    } catch {
      /* ignore */
    }
    setBackDismissedSeq(seq);
  };
  const [activeTeam, setActiveTeam] = useState<string>(() => {
    try {
      const fav = favTeam();
      if (fav && listTeams().some((t) => t.id === fav)) return fav;
    } catch {
      /* ignore */
    }
    return 'recent';
  });
  const [editingTeam, setEditingTeam] = useState<string | null>(null);
  const [teamName, setTeamName] = useState('');
  const [editingBoard, setEditingBoard] = useState<string | null>(null);
  const [boardName, setBoardName] = useState('');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [favMenu, setFavMenu] = useState<{ x: number; y: number; teamId: string } | null>(null);
  const [joinLink, setJoinLink] = useState('');
  const [saveRemote, setSaveRemote] = useState(() => readPrefs().saveRemoteBoards);
  const [weights, setWeights] = useState<Record<string, number>>(() => readFreshWeightsCache());
  const [weightsReady, setWeightsReady] = useState(() => hasWeightsCache());
  const weightsGen = useRef(0);
  const [verStatus, setVerStatus] = useState<VersionStatus | null>(() => readCachedVersionStatus());
  /** Desktop self-update: null idle, a number while downloading (0..1, or -1 unknown size). */
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const runUpdate = async () => {
    setUpdateNote(null);
    setUpdateProgress(0);
    try {
      const r = await installDesktopUpdate((f) => setUpdateProgress(f ?? -1));
      if (r === 'opened') setUpdateNote(t(locale, 'updateOpened'));
      if (r === 'latest') setVerStatus({ kind: 'latest' });
      if (r !== 'restarting') setUpdateProgress(null);
    } catch {
      setUpdateProgress(null);
      setUpdateNote(t(locale, 'updateFailed'));
      if (verStatus?.kind === 'outdated') window.open(verStatus.url, '_blank', 'noreferrer');
    }
  };

  useEffect(() => {
    let alive = true;
    checkAppVersion().then((s) => {
      if (alive) setVerStatus(s);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Home owns the window title: leaving a board must not leave its name
  // stuck in the OS chrome.
  useEffect(() => {
    document.title = t(locale, 'title');
  }, [locale]);

  const refresh = useCallback(() => {
    setTeams(listTeams());
    setBoards(listBoards());
    setRecent(listRecentBoards());
  }, []);

  const refreshWeights = useCallback(async (list: BoardMeta[]) => {
    const gen = ++weightsGen.current;
    // Defer past first paint: weighing walks whole IndexedDBs on the main
    // thread, and a fresh/empty board must not pay for the whole library.
    await new Promise<void>((resolve) => {
      try {
        const ric = (
          window as unknown as {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
          }
        ).requestIdleCallback;
        if (typeof ric === 'function') {
          ric.call(window, () => resolve(), { timeout: 2000 });
          return;
        }
      } catch {
        /* fall through */
      }
      setTimeout(resolve, 350);
    });
    if (gen !== weightsGen.current) return;
    try {
      const now = Date.now();
      const cache = readWeightsCache();
      const fresh = (id: string): number | undefined => {
        const e = cache[id];
        return e && now - e.at < WEIGHTS_TTL_MS ? e.bytes : undefined;
      };
      // One DB listing for the whole pass: per-board open() probes cost up
      // to ~1.2 s each when IndexedDB is wedged.
      const known = await listBoardDbNames();
      const queue = list.filter((b) => boardStorageKind(b) === 'onDevice' && fresh(b.id) === undefined);
      const probed: Record<string, number> = {};
      // Bounded concurrency: each probe walks a whole DB, N at once contend.
      const lanes = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length) {
          const b = queue.shift();
          if (!b || gen !== weightsGen.current) return;
          try {
            probed[b.id] = await estimateBoardBytes(b.id, known ?? undefined);
          } catch {
            probed[b.id] = 0;
          }
        }
      });
      await Promise.all(lanes);
      if (gen !== weightsGen.current) return;
      const next: Record<string, number> = {};
      for (const b of list) {
        if (boardStorageKind(b) !== 'onDevice') {
          next[b.id] = 0;
          continue;
        }
        const f = fresh(b.id);
        next[b.id] = f !== undefined ? f : (probed[b.id] ?? 0);
      }
      setWeights(next);
      // Persist the fresh probes (pruned to listed boards) for instant paint
      // next visit; merges with the cache so refreshes stay incremental.
      try {
        const ids = new Set(list.map((b) => b.id));
        const stamp = Date.now();
        for (const id of Object.keys(cache)) if (!ids.has(id)) delete cache[id];
        for (const [id, bytes] of Object.entries(probed)) cache[id] = { bytes, at: stamp };
        localStorage.setItem(WEIGHTS_CACHE_KEY, JSON.stringify(cache));
      } catch {
        /* cache is best-effort */
      }
    } catch {
      // keep previous weights on unexpected failure
    } finally {
      if (gen === weightsGen.current) setWeightsReady(true);
    }
  }, []);

  useEffect(() => {
    if (!boards.length) {
      const first = listBoards();
      if (!first.length) {
        const curTeams = listTeams();
        const def = curTeams[0]?.id ?? 'default';
        createBoard(t(locale, 'firstBoard'), def);
        refresh();
      }
    }
  }, []);

  useEffect(() => {
    void refreshWeights(boards).catch(() => {});
  }, [boards, refreshWeights]);

  useEffect(() => onPrefsChange((p) => setSaveRemote(p.saveRemoteBoards)), []);

  // Disk restore (and background registry changes) lands after first paint.
  useEffect(() => onBoardsChanged(refresh), [refresh]);

  // ponytail: 'recent' is a pseudo-team — same board list, own + guest boards in visit order.
  const filtered =
    activeTeam === 'recent'
      ? libraryRecent
      : libraryBoards.filter((b) => b.teamId === activeTeam && isOwnBoard(b)).sort((a, b) => b.updatedAt - a.updatedAt);

  const handleCreateBoard = () => {
    const b = createBoard(t(locale, 'newBoard'), activeTeam === 'recent' ? 'default' : activeTeam);
    navigateThemed(navigate, boardUrl(b.id));
  };

  const handleCreatePdf = () => {
    const b = createPdfBoard(t(locale, 'newPdfBoard'), activeTeam === 'recent' ? 'default' : activeTeam);
    stagePdfBlank(b.id);
    navigateThemed(navigate, boardUrl(b.id));
  };

  const handleCreateTeam = () => {
    const created = createTeam(t(locale, 'defaultTeamShort'));
    refresh();
    setActiveTeam(created.id);
  };

  const [notices, setNotices] = useState<Notice[]>([]);
  const noticeId = useRef(0);
  const showCopyToast = useCallback((msg: string) => {
    noticeId.current += 1;
    const id = noticeId.current;
    setNotices((list) => [...list.slice(-2), { id, kind: 'info', title: msg, mode: 'toast', ms: 2000, lingerMs: 0 }]);
  }, []);
  const dismissNotice = useCallback((n: Notice) => {
    setNotices((list) => list.filter((x) => x.id !== n.id));
  }, []);
  const handleCopyLink = async (id: string) => {
    let url = `${window.location.origin}${boardUrl(id)}`;
    if (isDesktop()) url = appInviteUrl(id);
    else try {
      const invite = await resolveInviteBoardUrl(id);
      url = invite.url;
    } catch {
      /* keep origin URL */
    }
    const ok = await copyText(url);
    if (ok) showCopyToast(t(locale, 'membersInviteCopied'));
    else showCopyToast(t(locale, 'membersInviteFail'));
  };

  const handleJoin = () => {
    const v = joinLink.trim();
    if (!v) return;
    // `https://host/board/<id>`, `review://board/<id>` or the bare id.
    const m = v.match(/(?:^|[/:])board\/([A-Za-z0-9_-]+)/);
    let id = m ? m[1]! : v;
    try { id = decodeURIComponent(id); } catch { /* keep */ }
    id = id.trim();
    if (!id) return;
    if (!getBoard(id)) {
      const curTeams = listTeams();
      const def = curTeams[0]?.id ?? 'default';
      ensureBoardWithId(id, t(locale, 'remoteBoardName'), def, 'remote');
    }
    navigateThemed(navigate, boardUrl(id));
  };

  const handleSaveBoard = (id: string) => {
    saveBoardLocally(id);
    persistBoardIfOpen(id);
    refresh();
    void refreshWeights(listBoards());
  };

  const handleDeleteBoard = async (id: string) => {
    if (!confirm(t(locale, 'deleteBoardConfirm'))) return;
    const ok = await deleteBoardData(id);
    refresh();
    if (!ok) {
      window.alert(t(locale, 'deleteBoardFailed'));
    }
  };

  /** Guest boards hold only a local cache: wipe it so the next open re-syncs clean. */
  const handleResetLocalData = async (id: string) => {
    if (!confirm(t(locale, 'resetLocalDataConfirm'))) return;
    try {
      const ok = await deleteBoardDatabase(id);
      if (!ok) {
        window.alert(t(locale, 'error'));
        return;
      }
      dropWeightsCache(id);
      showCopyToast(t(locale, 'resetLocalDataDone'));
      void refreshWeights(listBoards());
    } catch {
      window.alert(t(locale, 'error'));
    }
  };

  const handleCloneBoard = async (id: string) => {
    try {
      const copy = await cloneBoard(id);
      if (!copy) {
        window.alert(t(locale, 'error'));
        return;
      }
      refresh();
      void refreshWeights(listBoards());
    } catch {
      window.alert(t(locale, 'error'));
    }
  };

  const toggleSaveRemote = () => {
    const next = !saveRemote;
    writePrefs({ saveRemoteBoards: next });
    setSaveRemote(next);
  };

  const importRef = useRef<HTMLInputElement>(null);
  const pdfImportRef = useRef<HTMLInputElement>(null);
  const handleExportBoard = async (id: string) => {
    const res = await exportBoardFile(id);
    showCopyToast(res === 'ok' ? t(locale, 'shareCopied') : res === 'too_large' ? t(locale, 'exportTooLarge') : t(locale, 'error'));
  };
  const handleImportPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    // Pre-guard at the v2 ceiling; version-specific caps apply inside the importer.
    if (typeof file.size === 'number' && file.size > MAX_V2_FILE_BYTES) {
      showCopyToast(t(locale, 'importErrorTooLarge'));
      return;
    }
    const res = await importBoardFile(file);
    if (res.ok) {
      refresh();
      void refreshWeights(listBoards());
      showCopyToast(t(locale, 'importSuccess'));
    } else {
      showCopyToast(t(locale, importErrorI18nKey(res.error)));
    }
  };

  const handlePdfImportPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const b = createPdfBoard(file.name.replace(/\.pdf$/i, '') || t(locale, 'newPdfBoard'), activeTeam === 'recent' ? 'default' : activeTeam);
    stagePdfFile(b.id, file);
    navigateThemed(navigate, boardUrl(b.id));
  };

  const localeTag = readLocale();

  // Close overflow menu on outside click / Escape.
  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target && target.closest('.board-row-menu-wrap')) return;
      setOpenMenuId(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuId(null);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openMenuId]);

  const activeTeamMeta = activeTeam === 'recent' ? null : teams.find((tm) => tm.id === activeTeam) ?? null;
  const teamCount = (id: string) => libraryBoards.filter((b) => b.teamId === id && isOwnBoard(b)).length;

  const renderMenu = (key: string, items: React.ReactNode) => (
    <span className="board-row-menu-wrap">
      <button
        type="button"
        className={`icon-btn board-row-menu-trigger${openMenuId === key ? ' is-open' : ''}`}
        title={t(locale, 'more')}
        aria-label={t(locale, 'more')}
        aria-expanded={openMenuId === key}
        aria-haspopup="menu"
        onClick={(e) => {
          e.stopPropagation();
          setOpenMenuId(openMenuId === key ? null : key);
        }}
      >
        <Icon name="dots" size={18} />
      </button>
      {openMenuId === key && (
        <div className="board-row-menu" role="menu" onClick={(e) => e.stopPropagation()}>
          {items}
        </div>
      )}
    </span>
  );

  const menuItem = (icon: Parameters<typeof Icon>[0]['name'], label: string, onClick: () => void, opts?: { danger?: boolean; disabled?: boolean; title?: string }) => (
    <button
      type="button"
      className={`board-row-menu-item${opts?.danger ? ' danger' : ''}`}
      role="menuitem"
      disabled={opts?.disabled}
      title={opts?.title}
      onClick={() => {
        if (opts?.disabled) return;
        setOpenMenuId(null);
        onClick();
      }}
    >
      <Icon name={icon} size={14} />
      {label}
    </button>
  );

  const commitTeamRename = (id: string) => {
    renameTeam(id, teamName);
    setEditingTeam(null);
    refresh();
  };

  return (
    <div className="home-root">
      <header className="file-bar">
        <div className="island file-island">
          <span className="brand">{t(locale, 'brand')}</span>
          <div className="island-sep" />
          {/* Top badge is always the running version (short); the full
              build id lives in the tooltip + <meta name="review-build">. */}
          <span
            className={`home-version${verStatus?.kind === 'dev' ? ' dev' : ''}`}
            title={verStatus?.kind === 'dev' ? t(locale, 'devVersion') : APP_BUILD}
          >
            v{APP_VERSION}
          </span>
        </div>
        <div className="island meta-island">
          <a
            className="icon-btn"
            href={FEEDBACK_URL}
            target="_blank"
            rel="noreferrer"
            title={t(locale, 'feedback')}
            aria-label={t(locale, 'feedback')}
          >
            <Icon name="feedback" />
          </a>
          <button
            type="button"
            className={`icon-btn${settingsOpen ? ' is-open' : ''}`}
            title={t(locale, 'settings')}
            aria-label={t(locale, 'settings')}
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <main className="home-shell">
        {backBoard ? (
          <div className="home-back">
            <button
              type="button"
              className="style-btn home-back-go"
              title={t(locale, 'backToBoard')}
              aria-label={`${t(locale, 'backToBoard')}: ${backBoard.name}`}
              onClick={() => navigateThemed(navigate, boardUrl(backBoard.id))}
            >
              <Icon name="chevronLeft" size={16} />
              <span className="home-back-name">{backBoard.name}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t(locale, 'close')}
              aria-label={t(locale, 'close')}
              onClick={dismissBackBoard}
            >
              ✕
            </button>
          </div>
        ) : null}
        <div className="home-hero">
          <h1 className="home-h1">{t(locale, 'boardsTitle')}</h1>
          <div className="home-library" role="tablist" aria-label={t(locale, 'boardsTitle')}>
            <button
              type="button"
              role="tab"
              aria-selected={library === 'board'}
              className={`home-tab${library === 'board' ? ' on' : ''}`}
              onClick={() => switchLibrary('board')}
            >
              {t(locale, 'libraryBoards')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={library === 'pdf'}
              className={`home-tab${library === 'pdf' ? ' on' : ''}`}
              onClick={() => switchLibrary('pdf')}
            >
              {t(locale, 'libraryPdf')}
            </button>
          </div>
        </div>

        <p className="home-join-title">{t(locale, 'joinTitle')}</p>
        <form
          className="home-join"
          onSubmit={(e) => {
            e.preventDefault();
            handleJoin();
          }}
        >
          <Icon name="link" size={16} />
          <input
            value={joinLink}
            onChange={(e) => setJoinLink(e.target.value)}
            placeholder={t(locale, 'joinHint')}
            aria-label={t(locale, 'joinHint')}
            className="home-join-input"
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="home-join-go" disabled={!joinLink.trim()}>
            {t(locale, 'join')}
            <Icon name="arrow" size={14} />
          </button>
        </form>

        <nav className="home-tabs" aria-label={t(locale, 'teams')}>
          <div className="home-tabs-scroll" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTeam === 'recent'}
              className={`home-tab${activeTeam === 'recent' ? ' on' : ''}`}
              onClick={() => setActiveTeam('recent')}
            >
              {t(locale, 'recent')}
            </button>
            <span className="home-tabs-sep" aria-hidden="true" />
            {teams.map((team) =>
              editingTeam === team.id ? (
                <input
                  key={team.id}
                  autoFocus
                  value={teamName}
                  onChange={(e) => setTeamName(e.target.value)}
                  onBlur={() => commitTeamRename(team.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitTeamRename(team.id);
                    if (e.key === 'Escape') setEditingTeam(null);
                  }}
                  className="home-tab-input"
                  aria-label={t(locale, 'rename')}
                />
              ) : (
                <button
                  key={team.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTeam === team.id}
                  className={`home-tab${activeTeam === team.id ? ' on' : ''}`}
                  onClick={() => setActiveTeam(team.id)}
                  onDoubleClick={() => {
                    setEditingTeam(team.id);
                    setTeamName(team.name);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setFavMenu({ x: e.clientX, y: e.clientY, teamId: team.id });
                  }}
                >
                  {favTeam() === team.id ? (
                    <Icon name="star" size={12} />
                  ) : null}
                  <span className="home-tab-name">{team.name}</span>
                  <span className="home-tab-count">{teamCount(team.id)}</span>
                </button>
              )
            )}
            <button
              type="button"
              className="home-tab home-tab-add"
              title={t(locale, 'teams')}
              aria-label={`${t(locale, 'teams')} +`}
              onClick={handleCreateTeam}
            >
              <Icon name="plus" size={14} />
            </button>
          </div>
          {activeTeamMeta && editingTeam !== activeTeamMeta.id
            ? renderMenu(
                `team:${activeTeamMeta.id}`,
                <>
                  {menuItem('pen', t(locale, 'rename'), () => {
                    setEditingTeam(activeTeamMeta.id);
                    setTeamName(activeTeamMeta.name);
                  })}
                  {activeTeamMeta.id !== 'default' &&
                    menuItem(
                      'trash',
                      t(locale, 'ctxDelete'),
                      () => {
                        if (confirm(t(locale, 'deleteTeamConfirm'))) {
                          deleteTeam(activeTeamMeta.id);
                          setActiveTeam('default');
                          refresh();
                        }
                      },
                      { danger: true }
                    )}
                </>
              )
            : null}
        </nav>
        {favMenu ? (
          <>
            <button
              type="button"
              aria-label={t(locale, 'close')}
              onClick={() => setFavMenu(null)}
              onContextMenu={(e) => {
                e.preventDefault();
                setFavMenu(null);
              }}
              style={{
                position: 'fixed',
                inset: 0,
                zIndex: 199,
                background: 'transparent',
                border: 'none',
                padding: 0,
                cursor: 'default',
              }}
            />
            <div
              className="board-row-menu"
              role="menu"
              style={{
                position: 'fixed',
                left: Math.max(8, Math.min(favMenu.x, window.innerWidth - 220)),
                top: Math.max(8, Math.min(favMenu.y, window.innerHeight - 80)),
                right: 'auto',
                zIndex: 200,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {menuItem(
                'star',
                favTeam() === favMenu.teamId ? t(locale, 'teamUnfavorite') : t(locale, 'teamFavorite'),
                () => {
                  setFavTeam(favTeam() === favMenu.teamId ? null : favMenu.teamId);
                  setFavMenu(null);
                }
              )}
            </div>
          </>
        ) : null}

        {filtered.length ? (
          <ul className="home-list" role="list">
            {filtered.map((b) => {
              const known = weightsReady && Object.prototype.hasOwnProperty.call(weights, b.id);
              const bytes = known ? weights[b.id]! : undefined;
              const weightLabel =
                bytes === undefined ? t(locale, 'boardWeightLoading') : bytes === 0 ? null : formatBoardWeight(bytes, localeTag);
              const needsSave =
                (b.status === 'remote' && !isBoardPersistedLocally(b)) || (Boolean(b.savedLocally) && known && bytes === 0);
              const sessionOnly = boardStorageKind(b) !== 'onDevice';
              const open = () => navigateThemed(navigate, boardUrl(b.id));
              return (
                <li
                  key={b.id}
                  className={`board-row${openMenuId === b.id ? ' has-menu' : ''}`}
                  role="button"
                  tabIndex={0}
                  title={b.id}
                  onClick={open}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      open();
                    }
                  }}
                >
                  <BoardGlyph id={b.id} name={b.name} />
                  <span className="board-main">
                    {editingBoard === b.id ? (
                      <input
                        autoFocus
                        value={boardName}
                        onChange={(e) => setBoardName(e.target.value)}
                        onBlur={() => {
                          pushHomeRename(b.id, boardName);
                          setEditingBoard(null);
                          refresh();
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === 'Enter') {
                            pushHomeRename(b.id, boardName);
                            setEditingBoard(null);
                            refresh();
                          }
                          if (e.key === 'Escape') setEditingBoard(null);
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="home-inline-input"
                      />
                    ) : (
                      <span className="board-name-text">
                        {b.name}
                        {boardKind(b) === 'pdf' ? (
                          <span className="pdf-tag" title={t(locale, 'pdfBadge')}>
                            {t(locale, 'pdfBadge')}
                          </span>
                        ) : null}
                      </span>
                    )}
                    <span className="board-meta-line">
                      <span title={new Date(b.updatedAt).toLocaleString(localeTag)}>{relativeTime(b.updatedAt, localeTag)}</span>
                      {weightLabel ? (
                        <>
                          <span className="board-meta-sep" aria-hidden="true">·</span>
                          <span className="board-meta-weight">{weightLabel}</span>
                        </>
                      ) : null}
                      {b.status === 'remote' ? (
                        <>
                          <span className="board-meta-sep" aria-hidden="true">·</span>
                          <span className="p2p-tag" title={t(locale, 'foreignBoard')}>
                            {t(locale, 'foreignBoard')}
                          </span>
                        </>
                      ) : null}
                      {sessionOnly ? <BoardStorageBadge meta={b} locale={locale} /> : null}
                    </span>
                  </span>
                  <span className="board-actions" onClick={(e) => e.stopPropagation()}>
                    {needsSave && (
                      <button
                        type="button"
                        className="home-btn home-btn-sm"
                        title={t(locale, 'keepOnDeviceHint')}
                        onClick={() => handleSaveBoard(b.id)}
                      >
                        <Icon name="download" size={14} />
                        <span className="home-btn-label">{t(locale, 'keepOnDevice')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn board-hover-action"
                      title={t(locale, 'copyLink')}
                      aria-label={t(locale, 'copyLink')}
                      onClick={() => handleCopyLink(b.id)}
                    >
                      <Icon name="link" size={18} />
                    </button>
                    {renderMenu(
                      b.id,
                      <>
                        {menuItem('duplicate', t(locale, 'saveAsMyBoard'), () => void handleCloneBoard(b.id), {
                          title: t(locale, 'saveAsMyBoardHint'),
                        })}
                        {menuItem('download', t(locale, 'exportBoard'), () => void handleExportBoard(b.id))}
                        {!isOwnBoard(b) &&
                          menuItem('eraser', t(locale, 'resetLocalData'), () => void handleResetLocalData(b.id))}
                        {menuItem(
                          'pen',
                          t(locale, 'rename'),
                          () => {
                            setEditingBoard(b.id);
                            setBoardName(b.name);
                          },
                          { disabled: !canRenameBoardOnHome(b) }
                        )}
                        <div className="board-row-menu-sep" role="separator" />
                        {menuItem('trash', t(locale, 'ctxDelete'), () => void handleDeleteBoard(b.id), { danger: true })}
                      </>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="home-empty">
            <p>
              {library === 'pdf'
                ? t(locale, activeTeam === 'recent' ? 'recentPdfEmpty' : 'noPdfBoards')
                : t(locale, activeTeam === 'recent' ? 'recentEmpty' : 'noBoards')}
            </p>
            {activeTeam !== 'recent' && (
              <>
                <button
                  type="button"
                  className="home-btn home-btn-primary"
                  onClick={library === 'pdf' ? handleCreatePdf : handleCreateBoard}
                >
                  <Icon name="plus" size={16} />
                  {t(locale, library === 'pdf' ? 'newPdfBoard' : 'newBoard')}
                </button>
                {library === 'pdf' ? (
                  <button
                    type="button"
                    className="home-btn"
                    onClick={() => pdfImportRef.current?.click()}
                  >
                    <Icon name="upload" size={16} />
                    <span className="home-btn-label">{t(locale, 'importPdf')}</span>
                  </button>
                ) : null}
              </>
            )}
          </div>
        )}

        <div className="home-bottom-actions">
          <input
            ref={importRef}
            type="file"
            accept=".json,.review,application/json"
            className="visually-hidden"
            aria-label={t(locale, 'importBoardAction')}
            onChange={handleImportPick}
          />
          <input
            ref={pdfImportRef}
            type="file"
            accept=".pdf,application/pdf"
            className="visually-hidden"
            aria-label={t(locale, 'importPdf')}
            onChange={handlePdfImportPick}
          />
          {library === 'pdf' ? (
            <button
              type="button"
              className="home-btn"
              title={t(locale, 'importPdf')}
              onClick={() => pdfImportRef.current?.click()}
            >
              <Icon name="upload" size={16} />
              <span className="home-btn-label">{t(locale, 'importPdf')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="home-btn"
              title={t(locale, 'importBoardHint')}
              onClick={() => importRef.current?.click()}
            >
              <Icon name="upload" size={16} />
              <span className="home-btn-label">{t(locale, 'importBoard')}</span>
            </button>
          )}
          <button
            type="button"
            className="home-btn home-btn-primary"
            onClick={library === 'pdf' ? handleCreatePdf : handleCreateBoard}
          >
            <Icon name="plus" size={16} />
            {t(locale, library === 'pdf' ? 'newPdfBoard' : 'newBoard')}
          </button>
          <button
            type="button"
            className={`sheet-switch home-foot-switch home-bottom-switch${saveRemote ? ' on' : ''}`}
            role="switch"
            aria-checked={saveRemote}
            title={t(locale, 'saveRemoteBoardsHint')}
            onClick={toggleSaveRemote}
          >
            <span className="switch" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
            <span>{t(locale, 'saveRemoteBoards')}</span>
          </button>
        </div>

        {(verStatus?.kind === 'outdated' || !isDesktop()) && (
          <footer className="home-foot">
          {verStatus?.kind === 'outdated' && canSelfUpdate() ? (
            <button
              type="button"
              className="home-update-nudge"
              disabled={updateProgress !== null}
              title={updateNote ?? `${t(locale, 'updateAvailable')} (${APP_BUILD} → v${verStatus.latest})`}
              onClick={() => void runUpdate()}
            >
              <span className="home-update-dot" aria-hidden="true" />
              <span className="home-update-text">
                {t(locale, 'updateAvailable')} — v{verStatus.latest}
              </span>
              <span className="home-update-cta">
                {updateProgress === null
                  ? updateNote ?? t(locale, 'updateInstall')
                  : updateProgress < 0
                    ? t(locale, 'updateDownloading')
                    : `${t(locale, 'updateDownloading')} ${Math.round(updateProgress * 100)}%`}
              </span>
            </button>
          ) : verStatus?.kind === 'outdated' ? (
            <a
              className="home-update-nudge"
              href={verStatus.url}
              target="_blank"
              rel="noreferrer"
              title={`${t(locale, 'updateAvailable')} (${APP_BUILD} → v${verStatus.latest})`}
            >
              <span className="home-update-dot" aria-hidden="true" />
              <span className="home-update-text">
                {t(locale, 'updateAvailable')} — v{verStatus.latest}
              </span>
              <span className="home-update-cta">{t(locale, 'updateInstall')}</span>
            </a>
          ) : null}
          {!isDesktop() && (
            <div className="home-foot-row">
              <a className="home-foot-cta" href={RELEASES_URL} target="_blank" rel="noreferrer" title={t(locale, 'desktopCta')}>
                {t(locale, 'desktopCta')}
              </a>
            </div>
          )}
        </footer>
        )}
      </main>

      <SettingsSheet
        open={settingsOpen}
        locale={locale}
        chromeTheme={chromeTheme}
        bg={paperBg}
        gridOn
        sync={{ online: false, users: 0, enabled: false }}
        saved
        nick={nick}
        hideBoardSection
        onNick={(value) => {
          saveUser(value);
          setNick(value);
        }}
        onLocale={(id) => {
          writeLocale(id);
          setLocale(id);
        }}
        onChromeTheme={(id) => {
          writeChromeTheme(id);
          setChromeTheme(id);
        }}
        onBg={(value) => {
          const wasOrbit = isOrbitPaper(paperBg);
          const nextOrbit = isOrbitPaper(value);
          writePrefs({ paperBg: value });
          setPaperBg(value);
          if (nextOrbit && !wasOrbit) applyOrbitToolDefaults();
          else if (!nextOrbit && wasOrbit) restoreOrbitToolDefaults();
        }}
        onGrid={() => {}}
        onClose={() => setSettingsOpen(false)}
      />
      <NoticeCenter
        notices={notices}
        locale={locale}
        onDone={() => {}}
        onDismiss={(n) => dismissNotice(n)}
      />
    </div>
  );
}
