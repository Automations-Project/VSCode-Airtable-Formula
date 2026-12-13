/**
 * Browser-free direct login for AIRTABLE_AUTH_MODE=direct-login (Phase B).
 *
 * Replicates the HAR-verified Airtable cold-login flow over HTTP instead of
 * driving a Chromium profile. Airtable auth is COOKIE-ONLY (no bearer/api-key):
 *   1. GET /login                     — scrape csrfToken, collect cookies
 *   2. POST /auth/getLoginTypeForEmail — detect SSO vs password accounts
 *   3. POST /auth/login/               — email + password → 302 (to /2fa/… or /)
 *   4. POST /auth/verify2faCode        — TOTP, only when a 2FA challenge is returned
 *   → re-scrape csrfToken from an authed GET / so the returned credential matches the
 *     page Airtable renders for this session (defensive refresh, not a staleness fix).
 *
 * CSRF across the 2FA step — the step-1 token is reused for steps 2-4, and that is
 * CORRECT. Airtable uses the stateless csurf scheme (token = salt + '-' +
 * b64url(sha1(salt + '-' + csrfSecret))), and the HAR shows the session cookie is
 * RE-ISSUED at both /auth/login/ and /auth/verify2faCode with the csrfSecret
 * deliberately PRESERVED — it survives even the unauthenticated → authenticated
 * transition. So the /login token still verifies at 2FA time; login does NOT rotate it.
 * A real browser posts the /2fa page's token only because it follows the 302 and
 * re-renders that page with a fresh SALT — new salt, same secret. Pinned by the
 * "CSRF token across the 2FA step" suite in test/test-direct-login.test.js, whose
 * negative control fails if Airtable ever does start rotating.
 *
 * Transport DEFAULTS to Node's built-in `fetch` (no dependency), so direct-login works out of the
 * box; the fetch client sends Chrome-like page headers because PerimeterX gates the HTML routes on
 * User-Agent (2026-11), and impit remains the escalation when the TLS fingerprint itself is challenged. impit (Chrome TLS impersonation) is used ONLY when AIRTABLE_HTTP_CLIENT=impit — for the
 * rare account whose login endpoints challenge a non-browser TLS fingerprint (PerimeterX). impit
 * and otpauth are OPTIONAL deps, lazy-loaded, and injectable (impitFactory / otpFactory) for tests
 * so NO live Airtable call or real crypto runs under `node --test`.
 *
 * Returns { cookieHeader, csrfToken } — the exact shape auth._credentials wants.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from './paths.js';
import { scrapeCsrf, PAGE_HEADERS, isBotChallenge, DAEMON_DELIVERY_HINT, storeUnreadableClause, noticePlaintextFile } from './byo-credentials.js';
import { scrapeSessionUserId } from './session-user.js';
import { challengeAdvice } from './challenge-advice.js';
import { getInjectedCredentials, getStoredCredentials, primeStoredCredentials, waitForPushGrace } from './daemon/cred-store.js';
import { getProxyDispatcher, describeFetchError } from './proxy.js';

const BASE = 'https://airtable.com';

/**
 * Every failure of the login flow after the credentials were resolved is thrown
 * through this, so the caller can tell WHAT happened without parsing text:
 *   'rejected'   Airtable answered and said no to these credentials
 *   'challenged' Airtable's bot protection answered instead of the application
 *   'transient'  no usable answer (network, rate limit, 5xx, changed page)
 *   'blocked'    the account cannot log in this way until the credentials or the
 *                mode change (SSO, 2FA without a TOTP secret); the password was sent
 *   'config'     nothing was sent and a retry cannot help (impit / otpauth missing)
 * A flow that finished without a usable signed-in session (no session cookie, no
 * signed-in user) is 'rejected', like a wrong password: Airtable did not accept the login.
 * login-guard.js turns the kind into how soon the next password POST may go out.
 * `message` is the full text and starts with `code`.
 */
function loginError(kind, code, message) {
  const err = new Error(message);
  err.code = code;
  err.loginFailureKind = kind;
  return err;
}

/**
 * Which HTTP client the login flow uses, for advice only: impit exactly when makeHttpClient()
 * builds it (AIRTABLE_HTTP_CLIENT=impit), else Node's fetch.
 */
const httpClientInUse = () => ((process.env.AIRTABLE_HTTP_CLIENT || '').toLowerCase() === 'impit' ? 'impit' : 'fetch');

const CHALLENGED_MESSAGE = (status) =>
  `DIRECT_LOGIN_CHALLENGED: Airtable's bot protection answered the login request (status ${status}) instead of the application. ` +
  challengeAdvice(httpClientInUse());

/**
 * Is this answer to the password POST or the 2FA POST Airtable's bot protection
 * speaking instead of the application? Stricter than isBotChallenge(), which was
 * written for GET /login (a missing csrf token plus ANY marker). `_pxAppId` is the
 * id of the protection script and sits on ordinary pages wherever the script is
 * loaded, so alone it proves nothing here: a wrong password page may carry it.
 * A challenge is a 403, or a page that says so (`px-captcha`, "Verify it's you").
 */
const LOGIN_CHALLENGE_BODY = /px-captcha|Verify it.s you/i;
function isLoginChallenge(status, body) {
  return status === 403 || (typeof body === 'string' && LOGIN_CHALLENGE_BODY.test(body));
}

/**
 * Classify a POST that was NOT a redirect (or the 2FA POST), before the generic
 * "rejected" verdict: a 429, a 5xx and a bot-challenge answer say nothing about
 * the credentials. Returns an Error to throw, or null when the reply is an
 * ordinary answer. The body is read only here, i.e. only for a non-redirect.
 */
async function classifyPostFailure(res) {
  const status = res.status;
  if (status === 429) {
    return loginError('transient', 'DIRECT_LOGIN_RATE_LIMITED', 'DIRECT_LOGIN_RATE_LIMITED: Airtable rate-limited the login request (status 429).');
  }
  if (status >= 500 && status <= 599) {
    return loginError('transient', 'DIRECT_LOGIN_UPSTREAM_ERROR', `DIRECT_LOGIN_UPSTREAM_ERROR: Airtable answered the login request with a server error (status ${status}).`);
  }
  let body = '';
  if (status !== 403) {
    try { body = await res.text(); } catch { /* an unreadable body is not a challenge */ }
  }
  if (isLoginChallenge(status, body)) return loginError('challenged', 'DIRECT_LOGIN_CHALLENGED', CHALLENGED_MESSAGE(status));
  return null;
}

// ── Lazy optional-dependency loaders ────────────────────────────────

// Test seam: how the optional packages are imported. The default is a plain dynamic
// import; a test swaps it to prove what happens when one is not installed. Setting it
// (or null to restore) also forgets the cached modules.
let importOptional = (name) => import(name);
export function setOptionalImporter(fn) {
  importOptional = fn || ((name) => import(name));
  _ImpitClass = null;
  _OTPAuth = null;
}

let _ImpitClass = null;
async function loadImpit() {
  if (_ImpitClass) return _ImpitClass;
  try {
    const mod = await importOptional('impit');
    _ImpitClass = mod.Impit || mod.default?.Impit;
    if (!_ImpitClass) throw new Error('the `impit` module did not export `Impit`');
    return _ImpitClass;
  } catch (err) {
    throw loginError('config', 'DIRECT_LOGIN_IMPIT_MISSING',
      'DIRECT_LOGIN_IMPIT_MISSING: AIRTABLE_AUTH_MODE=direct-login requires the optional `impit` ' +
      'package (Chrome TLS impersonation). Install it (`npm i impit`) or use AIRTABLE_AUTH_MODE=browser.\n' +
      `Original error: ${err.message}`
    );
  }
}

let _OTPAuth = null;
async function loadOtpAuth() {
  if (_OTPAuth) return _OTPAuth;
  try {
    const mod = await importOptional('otpauth');
    _OTPAuth = mod.default?.TOTP ? mod.default : mod;
    if (!_OTPAuth?.TOTP) throw new Error('the `otpauth` module did not export TOTP/Secret');
    return _OTPAuth;
  } catch (err) {
    throw loginError('config', 'DIRECT_LOGIN_OTPAUTH_MISSING',
      'DIRECT_LOGIN_OTPAUTH_MISSING: this account requires 2FA but the optional `otpauth` package ' +
      'is not installed. Install it (`npm i otpauth`) or use AIRTABLE_AUTH_MODE=browser.\n' +
      `Original error: ${err.message}`
    );
  }
}

/**
 * Build the HTTP client for the login flow.
 *
 * Default = Node's built-in `fetch` (WHATWG) — NO optional dependency needed, so direct-login
 * works out of the box. The cookie-jar/Location helpers below already speak the WHATWG Response
 * shape (getSetCookie(), headers.get(...)). We drive the exact login sequence ourselves, so the
 * fetch client is created with `redirect: 'manual'` per request.
 *
 * impit (Chrome TLS impersonation) is used ONLY when explicitly requested via
 * AIRTABLE_HTTP_CLIENT=impit — for accounts where Airtable's login endpoints challenge a
 * non-browser TLS fingerprint (PerimeterX). If requested but not installed, loadImpit throws a
 * clear DIRECT_LOGIN_IMPIT_MISSING. `impitFactory` (tests) always wins.
 */
async function makeHttpClient(impitFactory) {
  if (impitFactory) return impitFactory();
  if (httpClientInUse() === 'impit') {
    const Impit = await loadImpit();
    // followRedirects:false — we read Location ourselves rather than chase redirects.
    return new Impit({ browser: 'chrome', followRedirects: false });
  }
  // Node fetch client — redirect:'manual' so a 302 is returned, not followed.
  // Node's fetch ignores HTTP_PROXY/HTTPS_PROXY; attach the proxy dispatcher so
  // browser-free login works on a network that only reaches the internet through
  // a proxy (null when none is configured → unchanged behaviour).
  const dispatcher = await getProxyDispatcher();
  return {
    fetch: (url, options) => fetch(url, {
      ...options,
      redirect: 'manual',
      ...(dispatcher ? { dispatcher } : {}),
    }),
  };
}

/**
 * One code from the saved secret. otpauth missing is DIRECT_LOGIN_OTPAUTH_MISSING
 * ('config'); a secret that cannot produce a code is DIRECT_LOGIN_TOTP_SECRET_INVALID
 * ('blocked'). The library's own message is NEVER passed on: it can quote a character
 * of the secret ("Invalid character found: 1").
 */
async function generateTotp(secret, otpFactory) {
  try {
    if (otpFactory) return await otpFactory(secret);
    const OTPAuth = await loadOtpAuth();
    const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) });
    return totp.generate();
  } catch (err) {
    if (err?.code === 'DIRECT_LOGIN_OTPAUTH_MISSING') throw err;
    throw loginError('blocked', 'DIRECT_LOGIN_TOTP_SECRET_INVALID',
      'DIRECT_LOGIN_TOTP_SECRET_INVALID: the saved TOTP secret is not a valid base32 secret. ' +
      'Save the secret again (the text code shown when 2FA was set up, not a 6-digit code).');
  }
}

// ── Cookie-jar helpers ──────────────────────────────────────────────

/**
 * Split a combined Set-Cookie header string into individual cookie strings,
 * respecting the comma inside an `Expires=Wed, 09 Jun 2021 …` date. Battle-
 * tested char scanner (set-cookie-parser style). Only used as a fallback — real
 * impit/WHATWG responses expose getSetCookie() as an array.
 */
function splitCombinedSetCookie(str) {
  const out = [];
  let pos = 0;
  const len = str.length;
  const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
  while (pos < len) {
    let start = pos;
    let separatorFound = false;
    while (pos < len) {
      while (pos < len && isWs(str.charAt(pos))) pos++;
      if (pos >= len) break;
      const ch = str.charAt(pos);
      if (ch === ',') {
        const lastComma = pos;
        pos += 1;
        while (pos < len && isWs(str.charAt(pos))) pos++;
        const nextStart = pos;
        while (pos < len) {
          const c = str.charAt(pos);
          if (c === '=' || c === ';' || c === ',') break;
          pos += 1;
        }
        if (pos < len && str.charAt(pos) === '=') {
          separatorFound = true;
          pos = nextStart;
          out.push(str.substring(start, lastComma));
          start = pos;
        } else {
          pos = lastComma + 1;
        }
      } else {
        pos += 1;
      }
    }
    if (!separatorFound || pos >= len) {
      out.push(str.substring(start, len));
    }
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Robustly extract the list of raw Set-Cookie strings from a response. */
function extractSetCookies(res) {
  const h = res && res.headers;
  if (!h) return [];
  // WHATWG Headers.getSetCookie() (impit / undici) → already an array.
  if (typeof h.getSetCookie === 'function') {
    try {
      const arr = h.getSetCookie();
      if (Array.isArray(arr)) return arr;
    } catch { /* fall through */ }
  }
  // node-fetch style raw().
  if (typeof h.raw === 'function') {
    try {
      const raw = h.raw();
      const sc = raw && (raw['set-cookie'] || raw['Set-Cookie']);
      if (Array.isArray(sc)) return sc;
      if (typeof sc === 'string') return splitCombinedSetCookie(sc);
    } catch { /* fall through */ }
  }
  // Headers.get('set-cookie') / Map.get.
  if (typeof h.get === 'function') {
    try {
      const sc = h.get('set-cookie');
      if (Array.isArray(sc)) return sc;
      if (typeof sc === 'string') return splitCombinedSetCookie(sc);
    } catch { /* fall through */ }
  }
  // Plain object.
  const sc = h['set-cookie'] ?? h['Set-Cookie'];
  if (Array.isArray(sc)) return sc;
  if (typeof sc === 'string') return splitCombinedSetCookie(sc);
  return [];
}

/** Update the jar Map(name→value) from a response's Set-Cookie header(s). */
function updateJar(jar, res) {
  for (const raw of extractSetCookies(res)) {
    if (!raw || typeof raw !== 'string') continue;
    const firstPair = raw.split(';')[0];
    const eq = firstPair.indexOf('=');
    if (eq < 0) continue;
    const name = firstPair.slice(0, eq).trim();
    const value = firstPair.slice(eq + 1).trim();
    if (name) jar.set(name, value);
  }
}

function jarToCookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Read a single response header case-insensitively (WHATWG or plain object). */
function getHeader(res, name) {
  const h = res && res.headers;
  if (!h) return null;
  if (typeof h.get === 'function') {
    try {
      const v = h.get(name);
      if (v != null) return v;
    } catch { /* fall through */ }
  }
  return h[name] ?? h[String(name).toLowerCase()] ?? null;
}

// ── Request helper ──────────────────────────────────────────────────

/**
 * Issue a single request through impit with the running cookie jar, then fold
 * the response's Set-Cookie header(s) back into the jar.
 * @param {'GET'|'POST'} method
 * @param {string} urlPath  path (joined to BASE) or a full URL
 * @param {object} [opts]
 * @param {Map} opts.jar
 * @param {object} [opts.form]  form-urlencoded body fields
 */
async function request(client, method, urlPath, { jar, form } = {}) {
  const url = urlPath.startsWith('http') ? urlPath : BASE + urlPath;
  const headers = { ...PAGE_HEADERS };
  const cookie = jarToCookieHeader(jar);
  if (cookie) headers['Cookie'] = cookie;
  const options = { method, headers };
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
    options.body = new URLSearchParams(form).toString();
  }
  let res;
  try {
    res = await client.fetch(url, options);
  } catch (err) {
    // describeFetchError unwraps undici's bare "fetch failed" to the real cause
    // (DNS, refused, TLS certificate ...) and adds the proxy / CA advice.
    throw loginError('transient', 'DIRECT_LOGIN_NETWORK', `DIRECT_LOGIN_NETWORK: could not reach Airtable to log in (${describeFetchError(err)}).`);
  }
  updateJar(jar, res);
  return res;
}

/** res.text() that reports a body that dies mid-read as the network failure it is. */
async function readBody(res) {
  try {
    return await res.text();
  } catch (err) {
    throw loginError('transient', 'DIRECT_LOGIN_NETWORK', `DIRECT_LOGIN_NETWORK: could not reach Airtable to log in (${describeFetchError(err)}).`);
  }
}

// ── Credential resolution ───────────────────────────────────────────

const nonEmpty = (v) => (typeof v === 'string' && v ? v : undefined);

function resolveCredentials({ email, password, totpSecret }, { stored: useStored = true, file: useFile = true } = {}) {
  // Priority, decided per field: injected in-memory store (daemon runtime channel —
  // cred-store.js) → explicit params → env (AIRTABLE_EMAIL/PASSWORD/TOTP_SECRET) →
  // the stored slot (what the operating system's secret store held, loaded by
  // resolveCredentialsWithGrace) → login.json (plaintext; still read, never recommended).
  // `scope` ({ stored, file }, both on by default) is how the asynchronous entry point
  // leaves a source out of a phase. This function only READS the slots, so it stays
  // synchronous for callers that cannot await. The injected store is
  // in-memory only (never env/disk) and empty for stdio, so the env/file path is
  // unchanged when nothing is injected.
  const injected = getInjectedCredentials() || {};
  const stored = (useStored && getStoredCredentials()) || {};
  let e = injected.email ?? email ?? process.env.AIRTABLE_EMAIL;
  let p = injected.password ?? password ?? process.env.AIRTABLE_PASSWORD;
  let t = injected.totpSecret ?? totpSecret ?? process.env.AIRTABLE_TOTP_SECRET;
  e = e || nonEmpty(stored.email);
  p = p || nonEmpty(stored.password);
  t = t || nonEmpty(stored.totpSecret);

  const file = path.join(getHomeDir(), 'login.json');
  let usedFile = false;
  let fileInvalid = false;
  if ((!e || !p) && useFile) {
    // File fallback: ~/.airtable-user-mcp/login.json { email, password, totpSecret }
    let raw = null;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { /* no file: fall through to the missing-creds error */ }
    if (raw !== null) {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { fileInvalid = true; }
      if (parsed && typeof parsed === 'object') {
        const fromFile = { e: nonEmpty(parsed.email), p: nonEmpty(parsed.password), t: nonEmpty(parsed.totpSecret) };
        usedFile = Boolean((!e && fromFile.e) || (!p && fromFile.p) || (!t && fromFile.t));
        e = e || fromFile.e;
        p = p || fromFile.p;
        t = t || fromFile.t;
      }
    }
  }

  if (!e || !p) {
    throw new Error(
      'DIRECT_LOGIN_CREDENTIALS_MISSING: AIRTABLE_AUTH_MODE=direct-login needs an email + password, and none was found. ' +
      'Save them once with `npx airtable-user-mcp credentials set` (kept in the operating system\'s secret store), ' +
      'or turn on "Keep credentials for the daemon" in the Airtable Formula extension\'s settings, ' +
      'or set AIRTABLE_EMAIL and AIRTABLE_PASSWORD (and AIRTABLE_TOTP_SECRET for 2FA accounts) in this process\'s environment.' +
      DAEMON_DELIVERY_HINT +
      storeUnreadableClause() +
      (fileInvalid ? ` (${file} exists but is not valid JSON.)` : '')
    );
  }
  if (usedFile) noticePlaintextFile(file);
  return { email: e, password: p, totpSecret: t || null };
}

/**
 * Resolve in phases, so a source that costs something is only used when the cheaper
 * ones came up short (decided per field, as in resolveCredentials):
 *   a. injected, explicit params and environment only. Complete -> done: a process
 *      that already has credentials never starts an OS tool;
 *   b. otherwise load the operating system's secret store (primeStoredCredentials:
 *      once per process, re-read at most every 30 s after a negative result) and
 *      include the stored slot;
 *   c. otherwise include the plaintext login.json (with a one-line stderr notice
 *      when it is what supplied them) - only after the store was read;
 *   d. otherwise a freshly started daemon waits for the editor's credential push
 *      (~1 s after start-up) and runs a-c once more; still missing -> the error.
 * Only a MISSING failure moves to the next phase; anything else propagates.
 */
export async function resolveCredentialsWithGrace(params) {
  const isMissing = (err) => String(err?.message).startsWith('DIRECT_LOGIN_CREDENTIALS_MISSING');
  const round = async () => {
    try {
      return resolveCredentials(params, { stored: false, file: false });
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    await primeStoredCredentials();
    try {
      return resolveCredentials(params, { stored: true, file: false });
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    return resolveCredentials(params, { stored: true, file: true });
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
 * Decide whether getLoginTypeForEmail's answer means this account cannot do a
 * password login (SSO / SAML / enterprise). Lenient: parse JSON when possible,
 * else sniff the raw body.
 */
function indicatesSso(body) {
  if (!body) return false;
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return /\b(sso|saml)\b/i.test(body) && !/password/i.test(body);
  }
  const type = String(
    data.loginType ?? data.type ?? data.strategy ?? data.method ?? ''
  ).toLowerCase();
  if (/sso|saml|enterprise|oidc/.test(type)) return true;
  if (type === 'password') return false;
  if (data.isSso === true || data.ssoRequired === true || data.requiresSso === true) return true;
  return false;
}

// ── Main flow ───────────────────────────────────────────────────────

/**
 * @param {object} [opts]
 * @param {string}   [opts.email]        defaults to env / login.json
 * @param {string}   [opts.password]     defaults to env / login.json
 * @param {string}   [opts.totpSecret]   base32 TOTP secret (2FA accounts)
 * @param {Function} [opts.impitFactory] test seam — () => ({ fetch(url,opts) })
 * @param {Function} [opts.otpFactory]   test seam — (secret) => code
 * @param {{email,password,totpSecret}} [opts.credentials] already-resolved credentials. The caller
 *   that rate-limits logins (auth.js) resolves them itself to key its failure memory on exactly
 *   what is about to be sent, and hands them in so nothing is resolved a second time.
 * @returns {Promise<{ cookieHeader: string, csrfToken: string|null, userId: string|null }>}
 */
export async function directLogin(options = {}) {
  // Every failure carries `passwordSent`: true for a failure at or after the moment the
  // password POST was issued (that includes the POST itself failing with a network error:
  // we cannot know it was not delivered, so it counts as sent), false for one before it
  // (the TOTP pre-flight, GET /login, SSO detection, a missing package). The login budget
  // counts exactly the failures with the password sent.
  const progress = { passwordSent: false };
  try {
    return await runDirectLogin(options, progress);
  } catch (err) {
    if (err && typeof err === 'object') err.passwordSent = progress.passwordSent;
    throw err;
  }
}

async function runDirectLogin({ email, password, totpSecret, impitFactory, otpFactory, credentials } = {}, progress) {
  const creds = credentials ?? await resolveCredentialsWithGrace({ email, password, totpSecret });
  // Everything that can fail locally fails BEFORE the first request, so a failure that
  // needs the user to act can never follow a password POST: a saved TOTP secret must be
  // able to produce a code now (otpauth installed, secret valid base32), and the HTTP
  // client must exist.
  if (creds.totpSecret) await generateTotp(creds.totpSecret, otpFactory);
  const client = await makeHttpClient(impitFactory);
  const jar = new Map();

  // 1. GET /login — scrape the csrfToken, collect the initial cookies (brw, …).
  const loginPage = await request(client, 'GET', '/login', { jar });
  const loginHtml = await readBody(loginPage);
  let csrf = scrapeCsrf(loginHtml);
  if (!csrf) {
    throw isBotChallenge(loginHtml)
      ? loginError('challenged', 'DIRECT_LOGIN_NO_CSRF', `DIRECT_LOGIN_NO_CSRF: Airtable's bot protection (PerimeterX) answered GET /login with a "Verify it’s you" challenge page (status ${loginPage.status}) instead of the sign-in page. ${challengeAdvice(httpClientInUse())}`)
      : loginError('transient', 'DIRECT_LOGIN_NO_CSRF', `DIRECT_LOGIN_NO_CSRF: could not scrape a csrfToken from GET /login (status ${loginPage.status}) — Airtable may have changed the login page.`);
  }

  // 2. getLoginTypeForEmail — bail early on SSO/enterprise accounts.
  const typeRes = await request(client, 'POST', '/auth/getLoginTypeForEmail', {
    jar,
    form: {
      _csrf: csrf,
      email: creds.email,
      shouldRedirectUnregisteredEmailToSignup: false,
      urlToRedirectTo: '/',
      didConsentToMarketing: false,
      didConsentToDataEnrichment: false,
    },
  });
  if (indicatesSso(await readBody(typeRes))) {
    throw loginError('blocked', 'DIRECT_LOGIN_SSO_UNSUPPORTED', 'DIRECT_LOGIN_SSO_UNSUPPORTED: this account uses SSO — use AIRTABLE_AUTH_MODE=browser');
  }

  // 3. POST /auth/login/ — expect a 302 (to /2fa/… on a 2FA account, else /).
  progress.passwordSent = true; // from here on a failure counts as "the password went out"
  const loginRes = await request(client, 'POST', '/auth/login/', {
    jar,
    form: { _csrf: csrf, urlToRedirectTo: '/', email: creds.email, password: creds.password },
  });
  const isRedirect = loginRes.status === 302 || loginRes.status === 303;
  const loginLocation = getHeader(loginRes, 'location') || '';
  const twoFaMatch = loginLocation.match(/\/2fa\/([^/?#]+)/);
  // A 429, a 5xx and a bot-challenge answer say nothing about the password.
  if (!isRedirect) {
    const notAnAnswer = await classifyPostFailure(loginRes);
    if (notAnAnswer) throw notAnAnswer;
  }
  // Any other non-redirect, or a redirect that bounces back to /login (without a
  // 2FA segment), means the email/password was rejected.
  if (!isRedirect || (/\/login/.test(loginLocation) && !twoFaMatch)) {
    throw loginError('rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS', `DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status ${loginRes.status})`);
  }

  // 4. 2FA, when challenged.
  if (twoFaMatch) {
    const twoFactorStrategyId = twoFaMatch[1];
    if (!creds.totpSecret) {
      throw loginError('blocked', 'DIRECT_LOGIN_2FA_REQUIRED', 'DIRECT_LOGIN_2FA_REQUIRED: set AIRTABLE_TOTP_SECRET (base32) for this account');
    }
    const code = await generateTotp(creds.totpSecret, otpFactory);
    const verifyRes = await request(client, 'POST', '/auth/verify2faCode', {
      jar,
      form: { _csrf: csrf, twoFactorStrategyId, code },
    });
    if (verifyRes.status !== 302 && verifyRes.status !== 303) {
      const notAnAnswer = await classifyPostFailure(verifyRes);
      if (notAnAnswer) throw notAnAnswer;
      throw loginError('rejected', 'DIRECT_LOGIN_2FA_REJECTED', `DIRECT_LOGIN_2FA_REJECTED: TOTP code rejected — check AIRTABLE_TOTP_SECRET/clock (status ${verifyRes.status})`);
    }
  }

  // 5. Must have a real session cookie now. NECESSARY BUT NOT SUFFICIENT — see
  //    the sessionUserId check below. A stale/partial profile cookie can still be
  //    accepted by Airtable while the sign-in never completed (that is the state
  //    issue #21's reporter hit), so cookie presence alone is not a verdict.
  if (!jar.has('__Host-airtable-session')) {
    throw loginError('rejected', 'DIRECT_LOGIN_NO_SESSION', 'DIRECT_LOGIN_NO_SESSION: login flow completed without a session cookie');
  }

  // Refresh the csrfToken from an authed GET / so the returned credential matches
  // the page Airtable renders for this session. NOT a staleness fix: login preserves
  // the csrfSecret (see the CSRF note in the module header), so the login-flow token
  // is still valid — hence best-effort, keeping that token if the re-scrape fails.
  //
  // The SAME HTML is the only place a signed-in user id ever appears (the API's
  // getUserProperties returns 8 feature-flag booleans and no identity at all —
  // live probes against airtable.com, 2026-07), so read it here for free and use
  // it as the real proof that this login completed. Tri-state on purpose:
  //   usr… → signed in;  null → the page says nobody is;  undefined → never read.
  // Only the middle case is a verdict. A transport blip must NOT be read as
  // "signed out" — confusing those two is precisely the bug that gating on an
  // unreadable page caused elsewhere.
  //
  // "Never read" therefore has to include every response we did not positively
  // serve. This client does NOT follow redirects (followRedirects:false /
  // redirect:'manual' above), so a perfectly good login whose GET / answers 302
  // hands us an empty body — which scrapes to null, not undefined. Gating on that
  // failed a SUCCESSFUL login and, via _recoverSession, fed the dead-session
  // breaker that aborts the long unattended jobs this mode exists to serve. Only
  // a 2xx page we actually read can say "nobody is signed in".
  let userId;
  try {
    const res = await request(client, 'GET', '/', { jar });
    const html = await readBody(res);
    const fresh = scrapeCsrf(html);
    if (fresh) csrf = fresh;
    if (res.status >= 200 && res.status < 300) userId = scrapeSessionUserId(html);
  } catch { /* keep the existing csrf; a failed read is not a login verdict */ }

  if (userId === null) {
    throw loginError('rejected', 'DIRECT_LOGIN_UNVERIFIED',
      'DIRECT_LOGIN_UNVERIFIED: the login flow finished but airtable.com served no signed-in user — '
      + 'a session cookie alone does not prove a completed login (an SSO/2FA step may be incomplete). '
      + 'Check AIRTABLE_EMAIL / AIRTABLE_PASSWORD / AIRTABLE_TOTP_SECRET, or use AIRTABLE_AUTH_MODE=browser.'
    );
  }

  return { cookieHeader: jarToCookieHeader(jar), csrfToken: csrf, userId: userId ?? null };
}
