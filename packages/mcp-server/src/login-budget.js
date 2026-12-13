/**
 * The login budget: at most BUDGET_MAX unsuccessful password submissions in any
 * rolling BUDGET_WINDOW_MS per config dir, whatever anyone does.
 *
 * LoginGuard remembers failures per credential set in memory only. That cannot be
 * the whole bound: a daemon restart (a tool an agent can call), a fresh MCP session or
 * a re-saved credential would each hand out a fresh set of attempts. This budget is the
 * part that survives, and it is deliberately unconditional: it is a pure rolling window,
 * nothing clears it (not a success, not saving credentials again, not a restart), and
 * it counts every failed attempt whose password was sent, of any kind. Time is the only
 * way out.
 *
 * `<configDir>/login-guard.json` = { "v": 1, "rejected": [<ms epoch>, ...], "notBefore": <ms epoch> | null,
 *                                    "notBeforeKind": "challenged" | "transient" (only while notBefore is set) }.
 *   rejected       when each failed password submission happened (key name kept so an existing file loads)
 *   notBefore      a persisted cooldown: a rate limit, a server error or a challenge in one
 *                  process makes every process on this config dir wait, instead of each new
 *                  process starting its own sequence
 *   notBeforeKind  WHY the wait exists, one word from a closed set, so a new process can say
 *                  so. An older file without it loads as before (kind unknown = null).
 * It holds NO credential, no hash of one and no account id. Written atomically, mode 0o600.
 *
 * Two writers move notBefore, both only ever later: record() (a failed password submission:
 * adds a timestamp to the hourly count) and setCooldown() (a wait with NO timestamp: a bot-
 * protection challenge answered GET /login, so no password went out and nothing counts against
 * the hour, but every process must still wait). There is no operation that clears either.
 *
 * Never in the way of a login that is allowed: an unreadable or malformed file counts as
 * empty, and a write that fails is ignored.
 *
 * ponytail: two processes can each read the file before the other writes, so the cap can be
 * exceeded by one attempt per racing process. The upgrade path, if that ever matters, is a
 * lock file around read-modify-write.
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeAtomicWriteFileSync } from './safe-write.js';
import { getHomeDir } from './paths.js';

export const BUDGET_MAX = 5;
export const BUDGET_WINDOW_MS = 60 * 60_000;
const FILE_NAME = 'login-guard.json';
/** More timestamps than this are never useful: the newest few decide. */
const MAX_LOG = 50;
/** A notBefore further away than this is not ours (a corrupt or tampered file): ignore it. */
const MAX_COOLDOWN_MS = 3 * 60 * 60_000;
/** The only words notBeforeKind may hold: anything else is not stored and not read back. */
const COOLDOWN_KINDS = new Set(['challenged', 'transient']);
const cleanKind = (k) => (typeof k === 'string' && COOLDOWN_KINDS.has(k) ? k : null);

export function budgetPath(configDir) {
  return path.join(configDir, FILE_NAME);
}

const finite = (n) => typeof n === 'number' && Number.isFinite(n);

/** The file-backed store: read() -> { rejected, notBefore, notBeforeKind } (empty on any problem), write(state). */
function fileStore(configDir) {
  const file = budgetPath(configDir);
  return {
    read() {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !Array.isArray(parsed.rejected)) {
          return { rejected: [], notBefore: null };
        }
        return {
          rejected: parsed.rejected.filter(finite),
          notBefore: finite(parsed.notBefore) ? parsed.notBefore : null,
          notBeforeKind: cleanKind(parsed.notBeforeKind),
        };
      } catch {
        return { rejected: [], notBefore: null };
      }
    },
    write({ rejected, notBefore, notBeforeKind }) {
      try {
        fs.mkdirSync(configDir, { recursive: true });
        const kind = notBefore != null ? cleanKind(notBeforeKind) : null;
        safeAtomicWriteFileSync(
          file,
          JSON.stringify({ v: 1, rejected, notBefore: notBefore ?? null, ...(kind ? { notBeforeKind: kind } : {}) }),
          { mode: 0o600 },
        );
      } catch { /* a budget that cannot be saved must never fail a login */ }
    },
  };
}

/**
 * @param {object} opts
 * @param {string} [opts.configDir]  where login-guard.json lives
 * @param {() => number} [opts.now]
 * @param {{read(): {rejected: number[], notBefore: number|null, notBeforeKind?: string|null}, write(state): void}} [opts.store]
 *   tests pass memory
 */
export function createLoginBudget({ configDir, now = Date.now, store = fileStore(configDir) } = {}) {
  /** Timestamps still inside the window, oldest first. */
  const live = () => {
    const t = now();
    return store.read().rejected
      .filter((at) => t - at < BUDGET_WINDOW_MS && at - t < BUDGET_WINDOW_MS)
      .sort((a, b) => a - b);
  };
  /** The persisted cooldown while it still lies ahead, else null. */
  const cooldown = () => {
    const t = now();
    const nb = store.read().notBefore;
    return finite(nb) && nb > t && nb - t <= MAX_COOLDOWN_MS ? nb : null;
  };
  /**
   * The cooldown after moving it to `cooldownUntil` if that is later: { notBefore, notBeforeKind }.
   * The kind belongs to whichever wait is the later one; with no later wait the standing one and
   * its kind stay (a standing wait with no kind, from an older file, stays unlabelled).
   */
  const moved = (cooldownUntil, kind) => {
    const standing = cooldown();
    const wanted = finite(cooldownUntil) ? cooldownUntil : 0;
    if (wanted > (standing ?? 0)) return { notBefore: wanted, notBeforeKind: cleanKind(kind) };
    return { notBefore: standing, notBeforeKind: standing === null ? null : cleanKind(store.read().notBeforeKind) };
  };
  return {
    /** Failed attempts inside the window. */
    count() {
      return live().length;
    },
    /** Epoch ms before which no attempt may be made, or null while there is budget left. */
    exhaustedUntil() {
      const log = live();
      return log.length < BUDGET_MAX ? null : log[log.length - BUDGET_MAX] + BUDGET_WINDOW_MS;
    },
    /** Epoch ms of the persisted cooldown, or null. */
    notBefore() {
      return cooldown();
    },
    /** Why the persisted cooldown exists ('challenged' | 'transient'), or null (no wait, or a file that predates the word). */
    notBeforeKind() {
      return cooldown() === null ? null : cleanKind(store.read().notBeforeKind);
    },
    /**
     * An attempt failed with the password sent. `cooldownUntil` (ms epoch, optional) is the
     * wait its failure kind imposes and `cooldownKind` why; the persisted notBefore only ever
     * moves later.
     */
    record({ cooldownUntil, cooldownKind } = {}) {
      const next = moved(cooldownUntil, cooldownKind);
      store.write({
        rejected: [...live(), now()].slice(-MAX_LOG),
        notBefore: next.notBefore > 0 ? next.notBefore : null,
        notBeforeKind: next.notBefore > 0 ? next.notBeforeKind : null,
      });
    },
    /**
     * A wait with no password submission behind it (a challenge on GET /login): moves the
     * persisted notBefore later and adds NO timestamp, because the hourly count is "failed
     * password submissions". Same guards as record(): only ever later; a value more than
     * MAX_COOLDOWN_MS ahead is not trusted on read. Nothing clears it.
     */
    setCooldown({ cooldownUntil, kind } = {}) {
      const next = moved(cooldownUntil, kind);
      if (!(next.notBefore > 0)) return;
      store.write({ rejected: live(), notBefore: next.notBefore, notBeforeKind: next.notBeforeKind });
    },
  };
}

/**
 * Read-only view for the diagnosis tools (`doctor`, `credentials status`): no credential, no
 * hash. Never throws and never creates or changes the file: an unreadable or corrupt file is
 * the empty state.
 * @param {{configDir?: string, now?: number}} [opts]
 *   configDir defaults to the home dir; now is epoch milliseconds (a function returning that
 *   is accepted too) and defaults to Date.now()
 * @returns {{recentFailures: number, exhaustedUntil: string|null, notBefore: string|null, notBeforeKind: string|null}}
 */
export function readLoginBudgetState({ configDir = getHomeDir(), now = Date.now() } = {}) {
  try {
    const clock = typeof now === 'function' ? now : () => now;
    const budget = createLoginBudget({ configDir, now: clock });
    const until = budget.exhaustedUntil();
    const notBefore = budget.notBefore();
    return {
      recentFailures: budget.count(),
      exhaustedUntil: until === null ? null : new Date(until).toISOString(),
      notBefore: notBefore === null ? null : new Date(notBefore).toISOString(),
      notBeforeKind: notBefore === null ? null : budget.notBeforeKind(),
    };
  } catch {
    return { recentFailures: 0, exhaustedUntil: null, notBefore: null, notBeforeKind: null };
  }
}
