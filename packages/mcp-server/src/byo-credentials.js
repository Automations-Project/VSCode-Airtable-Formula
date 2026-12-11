/**
 * Bring-your-own (BYO) credentials for the browser-free auth mode.
 *
 * When AIRTABLE_AUTH_MODE=byo, the server never launches Chromium. Instead the
 * user pastes a raw session Cookie header (mint it from a logged-in browser's
 * devtools) and we drive all API calls through the direct-HTTP transport with
 * that cookie. Airtable auth is COOKIE-ONLY (HAR-verified: no bearer/api-key) —
 * the essential cookies are __Host-airtable-session + .sig + brw (~3KB total).
 *
 * The CSRF token is required for form POSTs (mutations). If the user supplies it
 * we use it verbatim; otherwise we scrape it from a GET of any authed Airtable
 * page — the same token embedded in the /login HTML that the browser flow reads.
 *
 * Source order (first hit wins for the cookie):
 *   0. injected in-memory store (daemon runtime channel — see cred-store.js)
 *   1. env AIRTABLE_COOKIE (+ optional AIRTABLE_CSRF)
 *   2. the stored slot: what the operating system's secret store held (see
 *      cred-store.js primeStoredCredentials and secure-store.js)
 *   3. file ~/.airtable-user-mcp/credentials.json  { cookie, csrf? } (plaintext:
 *      still read for existing users, but no message recommends it any more)
 * loadByoCredentials applies them in phases (see resolveByoCookieWithGrace): the
 * secret store is read before the file is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from './paths.js';
import {
  getInjectedCredentials,
  getStoredCredentials,
  getStoredCredentialsStatus,
  primeStoredCredentials,
  waitForPushGrace,
} from './daemon/cred-store.js';
import { scrapeSessionUserId } from './session-user.js';

/** Path to the BYO credentials file. */
export function getCredentialsPath() {
  return path.join(getHomeDir(), 'credentials.json');
}

/**
 * Scrape a csrfToken out of an authed Airtable page's HTML using the same
 * strategies as auth._extractCsrf (which reads them from the live DOM):
 *   1. any script/window JSON blob containing "csrfToken":"…"
 *   2. <meta name="csrf-token" content="…">
 * Returns the token string, or null if none matched.
 */
export function scrapeCsrf(html) {
  if (!html || typeof html !== 'string') return null;
  // 1. Script-tag / window.* JSON: "csrfToken":"…"
  const json = html.match(/"csrfToken"\s*:\s*"([^"]+)"/);
  if (json) return json[1];
  // 2. <meta name="csrf-token" content="…"> (either attribute order)
  const metaNameFirst = html.match(/<meta[^>]+name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i);
  if (metaNameFirst) return metaNameFirst[1];
  const metaContentFirst = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*name=["']csrf-token["']/i);
  if (metaContentFirst) return metaContentFirst[1];
  return null;
}

/** Headers for fetching Airtable HTML pages (login page, authed homepage) from Node.
 *  Airtable's bot protection (PerimeterX) answers Node fetch's default User-Agent with a
 *  403 "Verify it’s you" challenge page instead of the page — JSON API routes are not gated. */
export const PAGE_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
});

/** True when `html` is PerimeterX's challenge page rather than an Airtable page. */
export function isBotChallenge(html) {
  return typeof html === 'string' && /_pxAppId|px-captcha|Verify it.s you/i.test(html);
}

// The editor extension keeps saved credentials in SecretStorage and hands them
// to the shared daemon in memory; a stdio server never sees them. Without this
// sentence the error points only at env/files the user never set up.
export const DAEMON_DELIVERY_HINT =
  ' If your credentials are saved in the Airtable Formula editor extension, they are delivered only to the shared daemon while the editor is running: open the editor, then call manage_daemon with action="status" (or, with the "daemon" tool category, action="start").' +
  ' Credentials delivered to a daemon are kept in its memory unless they were saved in the secret store, so a daemon that was stopped or crashed, or a machine that rebooted, no longer has them.';

/**
 * Trailing clause for a *_CREDENTIALS_MISSING message when the secret store holds
 * saved credentials that could not be decrypted (empty string otherwise). The
 * reason is the first line of secure-store.js's error: it holds no secret.
 */
export function storeUnreadableClause() {
  const status = getStoredCredentialsStatus();
  if (status.state !== 'unreadable') return '';
  return ` The operating system's secret store holds saved credentials that could not be decrypted (${status.reason ?? 'no reason given'}); save them again.`;
}

let plaintextNoticeWritten = false;

/**
 * One stderr line per process when credentials were actually read from a plaintext
 * file (login.json / credentials.json). Names the path only, never a value.
 */
export function noticePlaintextFile(file) {
  if (plaintextNoticeWritten) return;
  plaintextNoticeWritten = true;
  process.stderr.write(
    `[airtable-mcp] credentials were read from the plaintext file ${file}. ` +
    'Move them to the operating system\'s secret store with `npx airtable-user-mcp credentials set` and delete the file.\n'
  );
}

/** Tests only: allow the plaintext-file notice to be written again. */
export function resetPlaintextNoticeForTest() {
  plaintextNoticeWritten = false;
}

/**
 * Synchronous cookie lookup: injected store -> env -> stored slot -> file. Only
 * READS the stored slot (loading it is the asynchronous caller's job); `scope`
 * ({ stored, file }, both on by default) lets that caller leave a source out of a
 * phase. Throws BYO_CREDENTIALS_MISSING when none holds a cookie.
 */
function resolveByoCookie({ stored: useStored = true, file: useFile = true } = {}) {
  let cookieHeader = null;
  let csrfToken = null;

  // 0. Injected in-memory store — the daemon's runtime credential channel
  //    (POST /daemon/auth-credentials; never env/disk). Highest priority so a
  //    freshly-pushed cookie wins over stale env/file. In-memory only.
  const injected = getInjectedCredentials();
  if (injected && typeof injected.cookie === 'string' && injected.cookie.trim()) {
    cookieHeader = injected.cookie.trim();
    if (typeof injected.csrf === 'string' && injected.csrf.trim()) csrfToken = injected.csrf.trim();
  } else if (process.env.AIRTABLE_COOKIE && process.env.AIRTABLE_COOKIE.trim()) {
    // 1. Environment.
    cookieHeader = process.env.AIRTABLE_COOKIE.trim();
    const envCsrf = process.env.AIRTABLE_CSRF;
    if (envCsrf && envCsrf.trim()) csrfToken = envCsrf.trim();
  } else if (useStored && typeof getStoredCredentials()?.cookie === 'string' && getStoredCredentials().cookie.trim()) {
    // 2. What the operating system's secret store held (cred-store.js).
    const stored = getStoredCredentials();
    cookieHeader = stored.cookie.trim();
    if (typeof stored.csrf === 'string' && stored.csrf.trim()) csrfToken = stored.csrf.trim();
  } else if (useFile) {
    // 3. File (plaintext; still read so existing setups keep working).
    const file = getCredentialsPath();
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      raw = null;
    }
    if (raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `BYO credentials file ${file} is not valid JSON: ${err.message}. ` +
          'Expected { "cookie": "<Cookie header string>", "csrf"?: "<token>" }.'
        );
      }
      if (parsed && typeof parsed.cookie === 'string' && parsed.cookie.trim()) {
        cookieHeader = parsed.cookie.trim();
        if (typeof parsed.csrf === 'string' && parsed.csrf.trim()) csrfToken = parsed.csrf.trim();
        noticePlaintextFile(file);
      }
    }
  }

  if (!cookieHeader) {
    throw new Error(
      'BYO_CREDENTIALS_MISSING: AIRTABLE_AUTH_MODE=byo requires a session cookie, but none was found. ' +
      'Save it once with `npx airtable-user-mcp credentials set --mode byo` (kept in the operating system\'s secret store), ' +
      'or turn on "Keep credentials for the daemon" in the Airtable Formula extension\'s settings, ' +
      'or set AIRTABLE_COOKIE to a raw Cookie header string in this process\'s environment.' +
      DAEMON_DELIVERY_HINT +
      storeUnreadableClause()
    );
  }

  return { cookieHeader, csrfToken };
}

const isMissing = (err) => String(err?.message).startsWith('BYO_CREDENTIALS_MISSING');

/**
 * Resolve in phases, so a source that costs something is only used when the cheaper
 * ones came up short:
 *   a. injected and environment only. A cookie -> done: a process that already has
 *      one never starts an OS tool;
 *   b. otherwise load the operating system's secret store (primeStoredCredentials:
 *      once per process, re-read at most every 30 s after a negative result) and
 *      include the stored slot;
 *   c. otherwise include the plaintext credentials.json (with a one-line stderr
 *      notice when it supplies the cookie) - only after the store was read; a file
 *      that is not valid JSON throws its own error here;
 *   d. otherwise a freshly started daemon waits for the editor's credential push
 *      (~1 s after start-up) and runs a-c once more; still missing -> the error.
 */
async function resolveByoCookieWithGrace() {
  const round = async () => {
    try {
      return resolveByoCookie({ stored: false, file: false });
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    await primeStoredCredentials();
    try {
      return resolveByoCookie({ stored: true, file: false });
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    return resolveByoCookie({ stored: true, file: true });
  };
  try {
    return await round();
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  await waitForPushGrace();
  return round();
}

/**
 * Resolve a BYO cookie header + csrf token.
 *
 * @param {object}   [opts]
 * @param {Function} [opts.fetchImpl] test seam — overrides global fetch for the
 *                                    csrf-scrape GET.
 * @returns {Promise<{cookieHeader: string, csrfToken: string|null, userId: string|null}>}
 */
export async function loadByoCredentials({ fetchImpl } = {}) {
  let cookieHeader;
  let csrfToken;
  // Advisory only, and only when the csrf scrape below actually fetches HTML —
  // that page is the sole place a signed-in user id appears (getUserProperties
  // returns 8 feature-flag booleans and no identity: live probes, 2026-07). Null
  // is normal here (a supplied csrf means no fetch happens) and must never gate.
  let userId = null;

  ({ cookieHeader, csrfToken } = await resolveByoCookieWithGrace());

  // Scrape csrf if not provided — GETs work without it, but form POSTs need it.
  if (!csrfToken) {
    const fetchFn = fetchImpl || globalThis.fetch;
    try {
      const res = await fetchFn('https://airtable.com/', { headers: { ...PAGE_HEADERS, Cookie: cookieHeader } });
      const html = await res.text();
      if (isBotChallenge(html)) {
        console.error(
          '[byo] airtable.com answered the csrf scrape with a bot challenge (PerimeterX) instead of a page — ' +
          'set AIRTABLE_HTTP_CLIENT=impit (Chrome TLS impersonation) or supply "csrf" explicitly.'
        );
      }
      csrfToken = scrapeCsrf(html);
      userId = scrapeSessionUserId(html);
    } catch (err) {
      console.error(`[byo] Failed to fetch airtable.com for csrf scrape: ${err.message}`);
    }
    if (!csrfToken) {
      console.error(
        '[byo] WARNING: no csrfToken (none supplied and scrape failed). GET requests will work, ' +
        'but form POSTs (mutations) may be rejected. Add "csrf" to your credentials or AIRTABLE_CSRF.'
      );
    }
  }

  return { cookieHeader, csrfToken: csrfToken ?? null, userId };
}
