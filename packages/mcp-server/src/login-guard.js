/**
 * Login guard: remembers, per credential set and in memory only, how the last
 * Airtable logins went, and decides whether the next one may be attempted.
 *
 * Why it exists. In direct-login mode every tool call that finds no session (or
 * a rejected one) runs a complete login, and a login sends the account password
 * to Airtable. An agent that retries a failing tool call fifty times with a wrong
 * password would send it fifty times, which is how accounts get locked and
 * CAPTCHA walls go up. The guard caps that, and it tells the three reasons for a
 * failed login apart, because each deserves a different schedule:
 *
 *   rejected    Airtable said no to these credentials. Retrying the same ones
 *               cannot help and costs the account a failed attempt each time:
 *               15 s, then 2 min, then never again in this process.
 *   challenged  Airtable's bot protection answered instead of the application.
 *               It is about this machine, not the password; wait a long time,
 *               and give up for good after CHALLENGED_LATCH_AT in a row.
 *   transient   Network, rate limit, 5xx, a changed page. Short exponential wait; a
 *               much slower one once the password was sent (30 s, x4, up to 30 min).
 *   blocked     The account cannot log in this way until the credentials or the
 *               mode change (SSO, 2FA without a TOTP secret). Latched after the
 *               FIRST occurrence. The TOTP secret is part of the key, so adding
 *               one is a different credential set and is tried at once.
 *
 * 'config' (a missing optional package: nothing was sent) and an unclassified
 * error are recorded for describe() and never block.
 *
 * State is kept per credential set (a hash, see credentialKey), so a different
 * set starts clean, and the SAME set pushed again by the editor (it re-pushes on
 * every daemon start) keeps its history and does not buy new attempts.
 *
 * Beside the per-key memory there is an optional `budget` (login-budget.js): a
 * persisted, credential-free, unconditional cap on failed password submissions per hour
 * for the whole config dir (and a persisted cooldown after a rate limit, an Airtable
 * error or a challenge), so restarting the daemon, a new session or saving the same
 * credentials again does not hand out fresh attempts. Nothing clears it.
 *
 * Nothing here stores a credential, logs one, or hands back a key or a secret. The
 * only thing written to disk is the budget's list of timestamps.
 *
 * An error nobody classified is treated as a REJECTION (three spaced attempts, then
 * latched): unknown must be the safe case, not the unbounded one.
 */
import crypto from 'node:crypto';
import { challengeAdvice } from './challenge-advice.js';

// ── Policy ──────────────────────────────────────────────────────────

/** Wait before the next attempt after the 1st, 2nd rejection. The 3rd latches. */
export const REJECTED_BACKOFF_MS = [15_000, 120_000];
/** Rejections after which the credential set is latched for the life of the process. */
export const REJECTED_LATCH_AT = 3;

/** First wait after a challenge; doubles on each consecutive one, up to the cap. */
export const CHALLENGED_BASE_MS = 15 * 60_000;
export const CHALLENGED_MAX_MS = 2 * 60 * 60_000;
/** Consecutive challenges after which the credential set is latched. */
export const CHALLENGED_LATCH_AT = 5;

/** First wait after a transient failure BEFORE the password was sent; doubles up to the cap. */
export const TRANSIENT_BASE_MS = 2_000;
export const TRANSIENT_MAX_MS = 30 * 60_000;
/**
 * After the password was sent: 30 s, then x4 each time, capped at TRANSIENT_MAX_MS (30 s,
 * 2 min, 8 min, 30 min), so an outage does not burn the hour's budget in the first minute.
 */
export const TRANSIENT_SENT_BASE_MS = 30_000;
export const TRANSIENT_SENT_FACTOR = 4;

/** Credential sets that are NOT latched remembered at once (most recently recorded win). */
export const MAX_KEYS = 8;
/** Latched / blocked sets are kept longer: forgetting one would hand its attempts back. */
export const MAX_LATCHED_KEYS = 64;

/** The codes of the errors check() throws; callers that rethrow them unwrapped use this. */
export const GUARD_ERROR_CODES = new Set([
  'LOGIN_BACKOFF',
  'CREDENTIALS_REJECTED',
  'LOGIN_CHALLENGED',
  'LOGIN_BLOCKED',
  'LOGIN_BUDGET_EXHAUSTED',
]);

const MESSAGE_MAX = 200;

// Random per-process secret for credentialKey(). Never exported, never written anywhere.
const KEY_SECRET = crypto.randomBytes(32);

/**
 * Identity of a credential set: HMAC-SHA256, keyed with a random 32-byte secret that exists
 * only in this process's memory, over email, password and TOTP secret, NUL-separated. The
 * result is a map key and nothing else: it is never logged and never leaves this module's
 * users. Because the key is secret and per process, it is worthless outside the process: it
 * cannot be used to test password guesses (a plain hash of a password would be exactly such a
 * verifier if it ever leaked, in a heap dump or a future log line), and it cannot be compared
 * across restarts, which nothing needs (the persisted budget holds no key).
 *
 * Normalised first so a trivial variant does not buy a fresh budget: the email is
 * trimmed and lowercased; spaces and dashes are removed from the TOTP secret and it
 * is uppercased (how a base32 secret is usually pasted). The password is used
 * exactly as given. Only the KEY is normalised, never what is sent to Airtable.
 */
export function credentialKey({ email, password, totpSecret } = {}) {
  const e = String(email ?? '').trim().toLowerCase();
  const t = String(totpSecret ?? '').replace(/[\s-]/g, '').toUpperCase();
  return crypto
    .createHmac('sha256', KEY_SECRET)
    .update(`${e}\0${password ?? ''}\0${t}`)
    .digest('hex');
}

/** First line of a message, capped; with `code` also without its leading `CODE: `. */
function summarise(err, code) {
  let text = String(err?.message ?? err ?? '').split('\n')[0].trim();
  if (code && text.startsWith(`${code}: `)) text = text.slice(code.length + 2);
  return text.slice(0, MESSAGE_MAX);
}

function guardError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));
const KINDS = new Set(['rejected', 'challenged', 'transient', 'blocked', 'config']);

export class LoginGuard {
  /**
   * @param {object} [opts]
   * @param {() => number} [opts.now]
   * @param {{exhaustedUntil(): number|null, record(): void, clear(): void}} [opts.budget]
   *   persisted cap on rejected/blocked attempts (login-budget.js); none = in-memory only
   */
  constructor({ now = Date.now, budget = null } = {}) {
    this._now = now;
    this._budget = budget;
    /** @type {Map<string, object>} key -> entry; Map order = least to most recently recorded */
    this._entries = new Map();
    this._recent = null;
  }

  /**
   * May a login be attempted with this credential set right now?
   * @returns {{allowed: true} | {allowed: false, error: Error}}
   */
  check(key) {
    const e = this._entries.get(key);

    if (e?.latched) {
      if (e.latchKind === 'blocked') {
        return {
          allowed: false,
          error: guardError(
            'LOGIN_BLOCKED',
            `LOGIN_BLOCKED: no further Airtable login attempts will be made with the saved credentials (${e.lastCode} at ${new Date(e.lastAt).toISOString()}): ` +
            `${e.lastLine.replace(/\.$/, '')}. Do not retry: ask the user to fix that and save the credentials again.`,
          ),
        };
      }
      if (e.latchKind === 'challenged') {
        return {
          allowed: false,
          error: guardError(
            'LOGIN_CHALLENGED',
            `LOGIN_CHALLENGED: Airtable is challenging automated logins from this machine (${e.lastCode}). No request was sent now. ` +
            'No further attempts will be made automatically. Do not retry: tell the user that Airtable is challenging logins from this machine; ' +
            'signing in to Airtable in a browser on the same network, or switching to AIRTABLE_AUTH_MODE=browser, usually clears it.',
          ),
        };
      }
      return {
        allowed: false,
        error: guardError(
          'CREDENTIALS_REJECTED',
          `CREDENTIALS_REJECTED: Airtable rejected the saved credentials ${e.rejected} times (last: ${e.lastRejectedCode} at ${new Date(e.lastRejectedAt).toISOString()}). ` +
          'No further login attempts will be made with them, to protect the account from a lockout. ' +
          'Do not retry: ask the user to check their Airtable email, password and 2FA secret, and to save them again in the Airtable Formula extension or with the airtable-user-mcp credentials command.',
        ),
      };
    }

    // Whatever the credential set, this machine has failed too often lately. Nothing lifts this but time.
    const until = this._budget?.exhaustedUntil();
    if (until != null && this._now() < until) {
      return {
        allowed: false,
        error: guardError(
          'LOGIN_BUDGET_EXHAUSTED',
          `LOGIN_BUDGET_EXHAUSTED: ${this._budget.count()} Airtable login attempts from this machine failed in the last hour. ` +
          `No further attempts will be made before ${new Date(until).toISOString()}, to protect the account from a lockout; nothing lifts this earlier. ` +
          'Do not retry: tell the user, and ask them to check their saved credentials in the meantime.',
        ),
      };
    }

    if (e && e.retryAt !== null && this._now() < e.retryAt) {
      const wait = seconds(e.retryAt - this._now());
      if (e.lastKind === 'challenged') {
        return {
          allowed: false,
          error: guardError(
            'LOGIN_CHALLENGED',
            `LOGIN_CHALLENGED: Airtable is challenging automated logins from this machine (${e.lastCode}). ` +
            `Next automatic attempt after ${new Date(e.retryAt).toISOString()}; no request was sent now. ` +
            challengeAdvice(undefined, { command: false }),
          ),
        };
      }
      if (e.lastKind === 'rejected') {
        return {
          allowed: false,
          error: guardError(
            'LOGIN_BACKOFF',
            `LOGIN_BACKOFF: the last Airtable login attempt was rejected (${e.lastCode}). Next automatic attempt in ${wait} s; no request was sent now.`,
          ),
        };
      }
      return {
        allowed: false,
        error: guardError(
          'LOGIN_BACKOFF',
          `LOGIN_BACKOFF: could not complete the Airtable login (${e.lastCode}: ${e.lastCause}). ` +
          `This looks temporary (network, rate limit or an Airtable error); next automatic attempt in ${wait} s.`,
        ),
      };
    }

    // A wait that ANOTHER process on this config dir started (or this one, before a restart),
    // after a rate limit, an Airtable error or a challenge: this process has no memory of it,
    // only the persisted time and the one word saying why.
    const notBefore = this._budget?.notBefore();
    if (notBefore != null && this._now() < notBefore) {
      if (this._budget.notBeforeKind?.() === 'challenged') {
        return {
          allowed: false,
          error: guardError(
            'LOGIN_BACKOFF',
            "LOGIN_BACKOFF: Airtable's bot protection challenged an earlier login attempt from this machine (by this process or another, possibly before a restart). " +
            `Next automatic attempt after ${new Date(notBefore).toISOString()}; no request was sent now. ` +
            challengeAdvice(undefined, { command: false }),
          ),
        };
      }
      return {
        allowed: false,
        error: guardError(
          'LOGIN_BACKOFF',
          'LOGIN_BACKOFF: an earlier Airtable login attempt from this machine did not succeed (a rate limit, a server error or a challenge). ' +
          `Next automatic attempt after ${new Date(notBefore).toISOString()}; no request was sent now.`,
        ),
      };
    }
    return { allowed: true };
  }

  /**
   * A login with this credential set worked: forget what this process remembers about it.
   * The persisted budget is NOT touched: a success gives no attempts back to anyone.
   */
  recordSuccess(key) {
    this._entries.delete(key);
    this._recent = key;
  }

  /**
   * Forget every credential set this process remembers (latches included), so a person who
   * saved the right credentials after an unlock gets a fresh in-process sequence. The
   * persisted budget is deliberately NOT touched: it is the bound that holds whatever anyone
   * does, including this.
   */
  reset() {
    this._entries.clear();
    this._recent = null;
  }

  /**
   * A login with this credential set failed. Reads err.loginFailureKind
   * ('rejected' | 'challenged' | 'transient' | 'blocked' | 'config'), err.code, err.message.
   * Only 'config' (nothing was sent: a missing optional package) never blocks. `err.passwordSent`
   * says whether the password POST had gone out (see direct-login.js). An error
   * with no kind, or one this module does not know, is an unclassified failure after the
   * password may have gone out: it is treated as 'rejected'.
   */
  recordFailure(key, err) {
    const at = this._now();
    const given = err?.loginFailureKind;
    const kind = KINDS.has(given) ? given : 'rejected';
    // Did the password go out with this attempt? Only an explicit `false` (a failure before the
    // password POST) says no; an error nobody classified is assumed to have sent it. 'config'
    // (a missing package) never sends anything.
    const spends = kind !== 'config' && err?.passwordSent !== false;
    const code = err?.code ? String(err.code) : 'UNKNOWN';
    const e = this._entries.get(key) ?? {
      rejected: 0, challenged: 0, transientPre: 0, transientSent: 0, failures: 0,
      latched: false, latchKind: null, retryAt: null,
      lastRejectedCode: null, lastRejectedAt: null,
    };
    e.failures += 1;
    e.lastKind = kind;
    e.lastCode = code;
    e.lastCause = summarise(err, code);
    e.lastLine = summarise(err, null);
    e.lastAt = at;

    if (kind === 'rejected') {
      e.rejected += 1;
      e.lastRejectedCode = code;
      e.lastRejectedAt = at;
      if (e.rejected >= REJECTED_LATCH_AT) {
        e.latched = true;
        e.latchKind = 'rejected';
        e.retryAt = null;
      } else {
        e.retryAt = at + REJECTED_BACKOFF_MS[e.rejected - 1];
      }
    } else if (kind === 'blocked') {
      // Nothing a retry can change: latched on the first occurrence.
      e.latched = true;
      e.latchKind = 'blocked';
      e.retryAt = null;
    } else if (kind === 'challenged') {
      e.challenged += 1;
      if (e.challenged >= CHALLENGED_LATCH_AT) {
        e.latched = true;
        e.latchKind = 'challenged';
        e.retryAt = null;
      } else {
        e.retryAt = at + Math.min(CHALLENGED_MAX_MS, CHALLENGED_BASE_MS * 2 ** (e.challenged - 1));
      }
    } else if (kind === 'transient') {
      if (spends) {
        e.transientSent += 1;
        e.retryAt = at + Math.min(TRANSIENT_MAX_MS, TRANSIENT_SENT_BASE_MS * TRANSIENT_SENT_FACTOR ** (e.transientSent - 1));
      } else {
        e.transientPre += 1;
        e.retryAt = at + Math.min(TRANSIENT_MAX_MS, TRANSIENT_BASE_MS * 2 ** (e.transientPre - 1));
      }
    } else if (!e.latched) {
      // 'config': never blocks. Do not carry an older window over.
      e.retryAt = null;
    }

    // Most recently recorded last.
    this._entries.delete(key);
    this._entries.set(key, e);
    this._recent = key;
    this._evict();

    // Every failed attempt that sent the password spends the persisted budget; a rate limit, an
    // Airtable error or a challenge also persists the wait its schedule imposes, so a NEW process
    // continues the wait instead of starting its own sequence. A CHALLENGE persists its wait even
    // when no password went out (it answers GET /login, so that is the usual case): that spends
    // nothing, because the hourly count is "failed password submissions", but it must outlive a
    // restart, since asking a challenged address for /login again is what must not happen. A
    // transient failure before the password stays in memory only (a fast, cheap retry).
    if (this._budget) {
      const waits = kind === 'transient' || kind === 'challenged';
      const cooldown = waits ? { cooldownUntil: e.retryAt ?? at + CHALLENGED_MAX_MS } : null;
      if (spends) this._budget.record(cooldown ? { ...cooldown, cooldownKind: kind } : {});
      else if (kind === 'challenged') this._budget.setCooldown({ ...cooldown, kind });
    }
  }

  /**
   * Bound the memory. Ordinary keys: the MAX_KEYS most recently recorded. Latched or
   * blocked keys are never pushed out by those (a latch that a newer failing set could
   * evict would hand its attempts back); they have their own, larger bound.
   */
  _evict() {
    const drop = (latched, limit) => {
      const keys = [...this._entries].filter(([, v]) => v.latched === latched).map(([k]) => k);
      for (const k of keys.slice(0, Math.max(0, keys.length - limit))) this._entries.delete(k);
    };
    drop(false, MAX_KEYS);
    drop(true, MAX_LATCHED_KEYS);
  }

  /**
   * The message check() would throw for the credential set touched last, or null when
   * a login is allowed now (or nothing is known). For diagnostics that append the login
   * state to another error.
   */
  currentMessage() {
    if (!this._recent) return null;
    const verdict = this.check(this._recent);
    return verdict.allowed ? null : verdict.error.message;
  }

  /**
   * State for diagnostics (manage_daemon status): the credential set last
   * touched, with no key and nothing derived from a secret.
   * state: 'ok' | 'backing-off' | 'challenged' | 'rejected' | 'blocked'. A latched
   * set has retryAt null.
   */
  describe() {
    const e = this._recent ? this._entries.get(this._recent) : null;
    if (!e) return { state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null };
    let state = 'ok';
    if (e.latchKind === 'blocked') state = 'blocked';
    else if (e.latchKind === 'rejected' || e.lastKind === 'rejected') state = 'rejected';
    else if (e.latchKind === 'challenged' || e.lastKind === 'challenged') state = 'challenged';
    else if (e.lastKind === 'transient') state = 'backing-off';
    return {
      state,
      failures: e.failures,
      lastCode: e.lastCode,
      lastAt: new Date(e.lastAt).toISOString(),
      retryAt: e.retryAt === null ? null : new Date(e.retryAt).toISOString(),
    };
  }
}
