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
 * `<configDir>/login-guard.json` = { "v": 1, "rejected": [<ms epoch>, ...], "notBefore": <ms epoch> | null }.
 *   rejected   when each failed attempt happened (key name kept so an existing file loads)
 *   notBefore  a persisted cooldown: a rate limit, a server error or a challenge in one
 *              process makes every process on this config dir wait, instead of each new
 *              process starting its own sequence
 * It holds NO credential, no hash of one and no account id. Written atomically, mode 0o600.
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

export function budgetPath(configDir) {
  return path.join(configDir, FILE_NAME);
}

const finite = (n) => typeof n === 'number' && Number.isFinite(n);

/** The file-backed store: read() -> { rejected, notBefore } (empty on any problem), write(state). */
function fileStore(configDir) {
  const file = budgetPath(configDir);
  return {
    read() {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !Array.isArray(parsed.rejected)) {
          return { rejected: [], notBefore: null };
        }
        return { rejected: parsed.rejected.filter(finite), notBefore: finite(parsed.notBefore) ? parsed.notBefore : null };
      } catch {
        return { rejected: [], notBefore: null };
      }
    },
    write({ rejected, notBefore }) {
      try {
        fs.mkdirSync(configDir, { recursive: true });
        safeAtomicWriteFileSync(file, JSON.stringify({ v: 1, rejected, notBefore: notBefore ?? null }), { mode: 0o600 });
      } catch { /* a budget that cannot be saved must never fail a login */ }
    },
  };
}

/**
 * @param {object} opts
 * @param {string} [opts.configDir]  where login-guard.json lives
 * @param {() => number} [opts.now]
 * @param {{read(): {rejected: number[], notBefore: number|null}, write(state): void}} [opts.store]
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
    /**
     * An attempt failed with the password sent. `cooldownUntil` (ms epoch, optional) is the
     * wait its failure kind imposes; the persisted notBefore only ever moves later.
     */
    record({ cooldownUntil } = {}) {
      const next = Math.max(cooldown() ?? 0, finite(cooldownUntil) ? cooldownUntil : 0);
      store.write({
        rejected: [...live(), now()].slice(-MAX_LOG),
        notBefore: next > 0 ? next : null,
      });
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
 * @returns {{recentFailures: number, exhaustedUntil: string|null, notBefore: string|null}}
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
    };
  } catch {
    return { recentFailures: 0, exhaustedUntil: null, notBefore: null };
  }
}
