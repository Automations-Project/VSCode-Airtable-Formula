/**
 * A small persisted budget of failed Airtable logins, shared by every process that
 * uses the same config dir.
 *
 * LoginGuard remembers failures per credential set in memory only, so a daemon
 * restart (a tool an agent can call) would hand out a fresh set of password
 * attempts each time. This budget survives that: a rolling log of the times of
 * login attempts that ended in a rejection or a block, at most BUDGET_MAX of them
 * in any BUDGET_WINDOW_MS, whatever the credentials.
 *
 * `<configDir>/login-guard.json` = { "v": 1, "rejected": [<ms epoch>, ...] }.
 * It holds NO credential, no hash of one and no account id: only the version and
 * timestamps. Written atomically, mode 0o600.
 *
 * Never in the way: an unreadable or malformed file counts as empty, and a write
 * that fails is ignored (a login must not fail because the budget could not be
 * saved).
 *
 * ponytail: two processes can each read the file before the other writes, so the
 * cap can be exceeded by one attempt per racing process. The upgrade path, if that
 * ever matters, is a lock file around read-modify-write.
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeAtomicWriteFileSync } from './safe-write.js';

export const BUDGET_MAX = 5;
export const BUDGET_WINDOW_MS = 60 * 60_000;
const FILE_NAME = 'login-guard.json';
/** More timestamps than this are never useful: the newest few decide. */
const MAX_LOG = 50;

export function budgetPath(configDir) {
  return path.join(configDir, FILE_NAME);
}

/** The file-backed store: read() -> number[] (empty on any problem), write(number[]). */
function fileStore(configDir) {
  const file = budgetPath(configDir);
  return {
    read() {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !Array.isArray(parsed.rejected)) return [];
        return parsed.rejected.filter((t) => typeof t === 'number' && Number.isFinite(t));
      } catch {
        return [];
      }
    },
    write(log) {
      try {
        fs.mkdirSync(configDir, { recursive: true });
        safeAtomicWriteFileSync(file, JSON.stringify({ v: 1, rejected: log }), { mode: 0o600 });
      } catch { /* a budget that cannot be saved must never fail a login */ }
    },
  };
}

/**
 * @param {object} opts
 * @param {string} [opts.configDir]  where login-guard.json lives
 * @param {() => number} [opts.now]
 * @param {{read(): number[], write(log: number[]): void}} [opts.store]  tests pass memory
 */
export function createLoginBudget({ configDir, now = Date.now, store = fileStore(configDir) } = {}) {
  /** Timestamps still inside the window, oldest first. */
  const live = () => {
    const t = now();
    return store.read()
      .filter((at) => t - at < BUDGET_WINDOW_MS && at - t < BUDGET_WINDOW_MS)
      .sort((a, b) => a - b);
  };
  return {
    /** Epoch ms before which no attempt may be made, or null while there is budget left. */
    exhaustedUntil() {
      const log = live();
      return log.length < BUDGET_MAX ? null : log[log.length - BUDGET_MAX] + BUDGET_WINDOW_MS;
    },
    /** An attempt just ended in a rejection or a block. */
    record() {
      store.write([...live(), now()].slice(-MAX_LOG));
    },
    /** A login worked, or a person saved their credentials again: forget everything. */
    clear() {
      if (store.read().length > 0) store.write([]);
    },
  };
}

/** For the CLI: forget the persisted log of `configDir`. */
export function clearLoginBudget({ configDir } = {}) {
  createLoginBudget({ configDir }).clear();
}
