import { readPrefs, clearBoardLook } from './prefs';
import { clearBoardToolSettings } from './settings';
import { deleteBoardDatabase } from './boardSize';
import { readLocale } from './locale';
import { t } from '../ui/i18n';
import { deleteBoardFile, isDesktop } from '../net/p2p/desktop';

export interface Team {
  id: string;
  name: string;
  createdAt: number;
}

export type BoardStatus = 'local' | 'shared' | 'remote';

/** Library section: endless boards vs paginated PDF documents. Defaults to boards. */
export type BoardKind = 'board' | 'pdf';

/** Where board content lives on this device. */
export type BoardStorageKind = 'onDevice' | 'sessionOnly';

export interface BoardMeta {
  id: string;
  name: string;
  teamId: string;
  createdAt: number;
  updatedAt: number;
  status: BoardStatus;
  /** Explicit local keep for a remote board (save board). */
  savedLocally?: boolean;
  /** Boards live on the endless canvas, pdfs are paginated documents. */
  kind?: BoardKind;
}

const TEAMS_KEY = 'review-teams';
const BOARDS_KEY = 'review-boards';
/** Single favorite team id (Home opens it instead of Recent). */
const FAV_TEAM_KEY = 'review-fav-team';

function isBoardStatus(value: unknown): value is BoardStatus {
  return value === 'local' || value === 'shared' || value === 'remote';
}

function parseTeam(raw: unknown): Team | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== 'string' || !t.id) return null;
  if (typeof t.name !== 'string') return null;
  return {
    id: t.id,
    name: t.name,
    createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
  };
}

function parseBoard(raw: unknown): BoardMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.id !== 'string' || !b.id) return null;
  if (typeof b.name !== 'string') return null;
  return {
    id: b.id,
    name: b.name,
    teamId: typeof b.teamId === 'string' && b.teamId ? b.teamId : 'default',
    createdAt: typeof b.createdAt === 'number' ? b.createdAt : Date.now(),
    updatedAt: typeof b.updatedAt === 'number' ? b.updatedAt : Date.now(),
    status: isBoardStatus(b.status) ? b.status : 'local',
    savedLocally: b.savedLocally === true ? true : undefined,
    kind: b.kind === 'pdf' ? 'pdf' : undefined,
  };
}

function readTeams(): Team[] {
  try {
    const raw = localStorage.getItem(TEAMS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(parseTeam).filter((x): x is Team => x !== null);
  } catch {
    return [];
  }
}

function writeTeams(teams: Team[]): void {
  try {
    localStorage.setItem(TEAMS_KEY, JSON.stringify(teams));
  } catch {}
}

function readBoards(): BoardMeta[] {
  try {
    const raw = localStorage.getItem(BOARDS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(parseBoard).filter((x): x is BoardMeta => x !== null);
  } catch {
    return [];
  }
}

function writeBoards(boards: BoardMeta[]): void {
  try {
    localStorage.setItem(BOARDS_KEY, JSON.stringify(boards));
  } catch {}
}

export function listTeams(): Team[] {
  let teams = readTeams();
  if (!teams.length) {
    teams = [{ id: 'default', name: t(readLocale(), 'defaultTeam'), createdAt: Date.now() }];
    writeTeams(teams);
  }
  return teams;
}

export function createTeam(name: string): Team {
  const team: Team = {
    id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 4),
    name: name.trim() || t(readLocale(), 'defaultTeamShort'),
    createdAt: Date.now(),
  };
  const teams = listTeams();
  teams.push(team);
  writeTeams(teams);
  return team;
}

export function renameTeam(id: string, name: string): void {
  const teams = listTeams().map((team) => (team.id === id ? { ...team, name: name.trim() || team.name } : team));
  writeTeams(teams);
}

export function deleteTeam(id: string): void {
  if (id === 'default') return;
  let teams = listTeams().filter((team) => team.id !== id);
  if (!teams.length) teams = [{ id: 'default', name: t(readLocale(), 'defaultTeam'), createdAt: Date.now() }];
  writeTeams(teams);
  try {
    if (localStorage.getItem(FAV_TEAM_KEY) === id) localStorage.removeItem(FAV_TEAM_KEY);
  } catch {}
  const boards = listBoards().map((b) => (b.teamId === id ? { ...b, teamId: 'default' } : b));
  writeBoards(boards);
}

/** Favorite team id, or null (Home falls back to Recent). Single favorite. */
export function favTeam(): string | null {
  try {
    const v = localStorage.getItem(FAV_TEAM_KEY);
    return v || null;
  } catch {
    return null;
  }
}

export function setFavTeam(id: string | null): void {
  try {
    if (id) localStorage.setItem(FAV_TEAM_KEY, id);
    else localStorage.removeItem(FAV_TEAM_KEY);
  } catch {}
}

export function listBoards(): BoardMeta[] {
  const boards = readBoards();
  let changed = false;
  for (const b of boards) {
    if (!isBoardStatus((b as BoardMeta).status)) {
      (b as BoardMeta).status = 'local';
      changed = true;
    }
  }
  if (changed) writeBoards(boards);
  return boards;
}

export function listBoardsByTeam(teamId: string): BoardMeta[] {
  return readBoards().filter((b) => b.teamId === teamId);
}

export function getBoard(id: string): BoardMeta | undefined {
  return readBoards().find((b) => b.id === id);
}

function touchBoard(id: string): void {
  const boards = readBoards();
  const idx = boards.findIndex((b) => b.id === id);
  if (idx >= 0) {
    boards[idx] = { ...boards[idx], updatedAt: Date.now() };
    writeBoards(boards);
  }
}

/** Debounce meta bumps — drag/patch floods used to rewrite localStorage every frame. */
let bumpTimer: ReturnType<typeof setTimeout> | null = null;
let bumpPendingId: string | null = null;

export function bumpBoardUpdated(id: string): void {
  bumpPendingId = id;
  if (bumpTimer) return;
  bumpTimer = setTimeout(() => {
    bumpTimer = null;
    const pending = bumpPendingId;
    bumpPendingId = null;
    if (pending) touchBoard(pending);
  }, 400);
}

/** Flush a pending bump immediately (board leave / rename / delete). */
export function flushBoardUpdated(): void {
  if (bumpTimer) {
    clearTimeout(bumpTimer);
    bumpTimer = null;
  }
  const pending = bumpPendingId;
  bumpPendingId = null;
  if (pending) touchBoard(pending);
}

export function createBoard(name: string, teamId = 'default', status: BoardStatus = 'local', kind: BoardKind = 'board'): BoardMeta {
  const teams = listTeams();
  if (!teams.find((team) => team.id === teamId)) teamId = 'default';
  const b: BoardMeta = {
    id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: name.trim() || t(readLocale(), 'newBoard'),
    teamId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status,
    kind: kind === 'pdf' ? ('pdf' as BoardKind) : undefined,
  };
  const boards = readBoards();
  boards.push(b);
  writeBoards(boards);
  return b;
}

/** Library filter: 'board' is the endless canvas, 'pdf' is a paginated document. */
export function boardKind(meta: BoardMeta | undefined): BoardKind {
  return meta?.kind === 'pdf' ? 'pdf' : 'board';
}

export function isPdfBoard(meta: BoardMeta | undefined): boolean {
  return boardKind(meta) === 'pdf';
}

/** Create an empty PDF document (same storage, own library section). */
export function createPdfBoard(name: string, teamId = 'default', status: BoardStatus = 'local'): BoardMeta {
  return createBoard(name, teamId, status, 'pdf');
}

/** Add a board record restored from elsewhere (desktop board files). No-op if the id exists. */
export function importBoardMeta(meta: BoardMeta): void {
  const boards = readBoards();
  if (boards.some((b) => b.id === meta.id)) return;
  boards.push(meta);
  writeBoards(boards);
}

export function renameBoard(id: string, name: string): void {
  const boards = readBoards().map((b) => (b.id === id ? { ...b, name: name.trim() || b.name, updatedAt: Date.now() } : b));
  writeBoards(boards);
}

/** Persist the board kind locally (e.g. stamping a guest PDF spotted via synced meta). */
export function setBoardKind(id: string, kind: BoardKind): void {
  const boards = readBoards().map((b) =>
    b.id === id
      ? { ...b, kind: (kind === 'pdf' ? 'pdf' : undefined) as BoardKind | undefined, updatedAt: Date.now() }
      : b
  );
  writeBoards(boards);
}

export function deleteBoard(id: string): void {
  const boards = readBoards().filter((b) => b.id !== id);
  writeBoards(boards);
  try {
    localStorage.removeItem(`review-page-${id}`);
  } catch {}
  clearBoardLook(id);
  clearBoardToolSettings(id);
}

export async function deleteBoardData(id: string): Promise<boolean> {
  const ok = await deleteBoardDatabase(id);
  if (!ok) return false;
  if (isDesktop()) await deleteBoardFile(id);
  deleteBoard(id);
  return true;
}

/** Mark a remote board as kept on this device (local copy). Keeps remote status. */
export function saveBoardLocally(id: string): BoardMeta | undefined {
  const boards = readBoards();
  const idx = boards.findIndex((b) => b.id === id);
  if (idx < 0) return undefined;
  const prev = boards[idx];
  const next: BoardMeta = {
    ...prev,
    savedLocally: true,
    updatedAt: Date.now(),
  };
  boards[idx] = next;
  writeBoards(boards);
  return next;
}

export function isBoardPersistedLocally(meta: BoardMeta | undefined): boolean {
  if (!meta) return true;
  if (meta.status !== 'remote') return true;
  if (meta.savedLocally) return true;
  return readPrefs().saveRemoteBoards;
}

export function boardStorageKind(meta: BoardMeta | undefined): BoardStorageKind {
  return isBoardPersistedLocally(meta) ? 'onDevice' : 'sessionOnly';
}

export function moveBoard(id: string, teamId: string): void {
  const boards = readBoards().map((b) => (b.id === id ? { ...b, teamId, updatedAt: Date.now() } : b));
  writeBoards(boards);
}

export function setBoardStatus(id: string, status: BoardStatus): void {
  const boards = readBoards().map((b) => {
    if (b.id !== id) return b;
    // Switching away from remote keeps any local copy flag so content is not lost.
    const savedLocally = status === 'remote' ? b.savedLocally : b.savedLocally;
    return { ...b, status, savedLocally, updatedAt: Date.now() };
  });
  writeBoards(boards);
}

export function ensureDefaultBoard(): BoardMeta {
  const boards = listBoards();
  if (boards.length) return boards[0];
  let oldName = t(readLocale(), 'firstBoard');
  try {
    const v = localStorage.getItem('review-name');
    if (v && v.trim()) oldName = v.trim().slice(0, 40);
  } catch {}
  return createBoard(oldName, 'default');
}

export function boardUrl(id: string): string {
  return `/board/${id}`;
}

export function parseBoardIdFromPath(path: string): string | null {
  const m = path.match(/^\/board\/([^/]+)/);
  return m ? m[1] : null;
}

export function ensureBoardWithId(
  id: string,
  name = t(readLocale(), 'remoteBoardName'),
  teamId = 'default',
  status: BoardStatus = 'remote'
): BoardMeta {
  const existing = getBoard(id);
  if (existing) return existing;
  const teams = listTeams();
  if (!teams.find((team) => team.id === teamId)) teamId = 'default';
  const b: BoardMeta = { id, name, teamId, createdAt: Date.now(), updatedAt: Date.now(), status };
  const boards = readBoards();
  boards.push(b);
  writeBoards(boards);
  return b;
}

const RECENT_KEY = 'review-recent-boards';
const RECENT_MAX = 12;

interface RecentEntry {
  id: string;
  at: number;
}

function parseRecent(raw: unknown): RecentEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentEntry[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const r = e as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id) continue;
    out.push({ id: r.id, at: typeof r.at === 'number' ? r.at : 0 });
  }
  return out;
}

/** Boards created on this device or explicitly kept (remote session-only boards are guests). */
export function isOwnBoard(meta: BoardMeta | undefined): boolean {
  if (!meta) return false;
  return meta.status !== 'remote' || meta.savedLocally === true;
}

/** Remember a board visit (own or guest) for the Recent section. */
export function recordBoardVisit(id: string): void {
  if (!id) return;
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list = parseRecent(raw ? JSON.parse(raw) : []);
    const next = [{ id, at: Date.now() }, ...list.filter((e) => e.id !== id)].slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    localStorage.setItem(VISIT_SEQ_KEY, String(visitSeq() + 1));
  } catch {}
}

/**
 * Monotonic visit counter (every board open bumps it). The Home back banner
 * hides until the *next visit* — reopening the same board re-arms it,
 * unlike id-based dismissal.
 */
const VISIT_SEQ_KEY = 'review-visit-seq';

export function visitSeq(): number {
  try {
    return Number(localStorage.getItem(VISIT_SEQ_KEY)) || 0;
  } catch {
    return 0;
  }
}

/** Recently visited boards (own + guest), newest first. Drops deleted boards. */
export function listRecentBoards(): BoardMeta[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const out: BoardMeta[] = [];
    for (const e of parseRecent(JSON.parse(raw))) {
      const m = getBoard(e.id);
      if (m) out.push(m);
    }
    return out;
  } catch {
    return [];
  }
}

/** Same-tab board-registry change broadcast (disk restore, background sync). */
export function notifyBoardsChanged(): void {
  try {
    window.dispatchEvent(new Event('review-boards-changed'));
  } catch {
    /* ignore */
  }
}

/** Run `cb` whenever the board registry changes in this tab. */
export function onBoardsChanged(cb: () => void): () => void {
  try {
    window.addEventListener('review-boards-changed', cb);
    return () => window.removeEventListener('review-boards-changed', cb);
  } catch {
    return () => {};
  }
}
