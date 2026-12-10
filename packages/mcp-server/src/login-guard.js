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
 *               It is about this machine, not the password; wait a long time.
 *   transient   Network, rate limit, 5xx, a changed page. Short exponential wait.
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
 * Nothing here is written to disk, logged, or handed back with a key or a secret.
 */
import crypto from 'node:crypto';

// ── Policy ──────────────────────────────────────────────────────────

/** Wait before the next attempt after the 1st, 2nd rejection. The 3rd latches. */
export const REJECTED_BACKOFF_MS = [15_000, 120_000];
/** Rejections after which the credential set is latched for the life of the process. */
export const REJECTED_LATCH_AT = 3;

/** First wait after a challenge; doubles on each consecutive one, up to the cap. */
export const CHALLENGED_BASE_MS = 15 * 60_000;
export const CHALLENGED_MAX_MS = 2 * 60 * 60_000;

/** First wait after a transient failure; doubles up to the cap. */
export const TRANSIENT_BASE_MS = 2_000;
export const TRANSIENT_MAX_MS = 5 * 60_000;

/** Credential sets remembered at once (most recently used win). */
export const MAX_KEYS = 8;

const MESSAGE_MAX = 200;

/**
 * Identity of a credential set: sha256 over email, password and TOTP secret,
 * NUL-separated. The hash is a map key and nothing else: it is never logged and
 * never leaves this module's users.
 */
export function credentialKey({ email, password, totpSecret } = {}) {
  return crypto
    .createHash('sha256')
    .update(`${email ?? ''}\0${password ?? ''}\0${totpSecret ?? ''}`)
    .digest('hex');
}

/** First line of a message, without its leading `CODE: `, capped. */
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

export class LoginGuard {
  constructor({ now = Date.now } = {}) {
    this._now = now;
    /** @type {Map<string, object>} key -> entry; Map order = least to most recently used */
    this._entries = new Map();
    this._recent = null;
  }

  /**
   * May a login be attempted with this credential set right now?
   * @returns {{allowed: true} | {allowed: false, error: Error}}
   */
  check(key) {
    const e = this._entries.get(key);
    if (!e) return { allowed: true };

    if (e.blocked) {
      return {
        allowed: false,
        error: guardError(
          'LOGIN_BLOCKED',
          `LOGIN_BLOCKED: no further Airtable login attempts will be made with the saved credentials (${e.lastCode} at ${new Date(e.lastAt).toISOString()}): ` +
          `${e.lastLine.replace(/\.$/, '')}. ` +
          'Fix that, then retry; changing the saved credentials (for example adding the TOTP secret) lifts this at once.',
        ),
      };
    }

    if (e.latched) {
      return {
        allowed: false,
        error: guardError(
          'CREDENTIALS_REJECTED',
          `CREDENTIALS_REJECTED: Airtable rejected the saved credentials ${e.rejected} times (last: ${e.lastRejectedCode} at ${new Date(e.lastRejectedAt).toISOString()}). ` +
          'No further login attempts will be made with them, to protect the account from a lockout. ' +
          'Re-enter the credentials in the Airtable Formula extension (or fix AIRTABLE_EMAIL / AIRTABLE_PASSWORD / AIRTABLE_TOTP_SECRET), then retry.',
        ),
      };
    }

    if (e.retryAt === null || this._now() >= e.retryAt) return { allowed: true };

    const wait = seconds(e.retryAt - this._now());
    if (e.lastKind === 'challenged') {
      return {
        allowed: false,
        error: guardError(
          'LOGIN_CHALLENGED',
          `LOGIN_CHALLENGED: Airtable is challenging automated logins from this machine (${e.lastCode}). ` +
          `Next automatic attempt after ${new Date(e.retryAt).toISOString()}; no request was sent now. ` +
          'Setting AIRTABLE_HTTP_CLIENT=impit or AIRTABLE_AUTH_MODE=browser may avoid the challenge.',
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

  /** A login with this credential set worked: forget everything about it. */
  recordSuccess(key) {
    this._entries.delete(key);
    this._recent = key;
  }

  /**
   * A login with this credential set failed. Reads err.loginFailureKind
   * ('rejected' | 'challenged' | 'transient' | 'blocked' | 'config'), err.code, err.message.
   * 'config' and an unclassified error are remembered for describe() and never block.
   */
  recordFailure(key, err) {
    const at = this._now();
    const kind = err?.loginFailureKind;
    const code = err?.code ? String(err.code) : 'UNKNOWN';
    const e = this._entries.get(key) ?? {
      rejected: 0, challenged: 0, transient: 0, failures: 0,
      latched: false, blocked: false, retryAt: null,
      lastRejectedCode: null, lastRejectedAt: null,
    };
    e.failures += 1;
    e.lastKind = kind ?? 'config';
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
        e.retryAt = null;
      } else {
        e.retryAt = at + REJECTED_BACKOFF_MS[e.rejected - 1];
      }
    } else if (kind === 'blocked') {
      // Nothing a retry can change: latched on the first occurrence, for good.
      e.blocked = true;
      e.latched = true;
      e.retryAt = null;
    } else if (kind === 'challenged') {
      e.challenged += 1;
      e.retryAt = at + Math.min(CHALLENGED_MAX_MS, CHALLENGED_BASE_MS * 2 ** (e.challenged - 1));
    } else if (kind === 'transient') {
      e.transient += 1;
      e.retryAt = at + Math.min(TRANSIENT_MAX_MS, TRANSIENT_BASE_MS * 2 ** (e.transient - 1));
    } else if (!e.latched) {
      // 'config' / unclassified: never blocks. Do not carry an older window over.
      e.retryAt = null;
    }

    // Most recently used last; forget the oldest beyond MAX_KEYS.
    this._entries.delete(key);
    this._entries.set(key, e);
    this._recent = key;
    while (this._entries.size > MAX_KEYS) {
      this._entries.delete(this._entries.keys().next().value);
    }
  }

  /**
   * State for diagnostics (manage_daemon status): the credential set last
   * touched, with no key and nothing derived from a secret.
   * state: 'ok' | 'backing-off' | 'challenged' | 'rejected' | 'blocked'. 'rejected' with
   * retryAt null is the latched state.
   */
  describe() {
    const e = this._recent ? this._entries.get(this._recent) : null;
    if (!e) return { state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null };
    let state = 'ok';
    if (e.blocked) state = 'blocked';
    else if (e.lastKind === 'rejected' || e.latched) state = 'rejected';
    else if (e.lastKind === 'challenged') state = 'challenged';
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
