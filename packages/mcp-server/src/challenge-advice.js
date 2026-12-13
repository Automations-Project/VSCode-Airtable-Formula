/**
 * What to tell a model (and through it the user) when Airtable's bot protection challenged a
 * login. One place, so the error the login flow throws, the login guard's refusals and the
 * doctor's fix cannot drift apart.
 *
 * Facts the text rests on: the challenge is Airtable's decision per network address and client
 * (the same request from another machine can get the normal sign-in page); the server waits
 * before it asks again, and that wait is shared by every process and survives a restart, so
 * restarting does not shorten it; a model must not retry, it reports to the user.
 *
 * The `byo` route names only the ways a cookie is really supplied (the editor extension, the
 * `credentials set` command, the environment of the process that runs the server). It never
 * recommends a plaintext file or a secret in an MCP client's config file. `command: false` names
 * the credentials command without spelling out a command line: the login guard's refusals and the
 * doctor's fixes keep their rule that no text a model reads is a command that saves credentials.
 */

/** Where the persisted wait is shown. */
export const CHALLENGE_WHERE_TO_SEE =
  'the time is in manage_daemon action="status" under session.loginBudget';

const byo = (command) =>
  'AIRTABLE_AUTH_MODE=byo with the cookie of a browser session that is already signed in to Airtable, so that no login is made from this machine ' +
  '(the cookie comes from the editor extension, from ' +
  (command ? '`npx airtable-user-mcp credentials set --mode byo`' : 'the airtable-user-mcp credentials command in byo mode') +
  ', or from AIRTABLE_COOKIE and AIRTABLE_CSRF in the environment of the process that runs the server)';
const BROWSER = 'AIRTABLE_AUTH_MODE=browser';

/**
 * The options and the way to proceed, for the HTTP client in use ('impit' | 'fetch'; anything
 * else, or nothing, is "not known": impit is offered with the proviso that it may already be in use).
 */
export function challengeAdvice(httpClient, { command = true } = {}) {
  const BYO = byo(command);
  const client = String(httpClient ?? '').toLowerCase();
  let options;
  if (client === 'impit') {
    options = `AIRTABLE_HTTP_CLIENT=impit is already in use and did not get past the challenge. Other options: ${BYO}; or ${BROWSER}.`;
  } else if (client === 'fetch') {
    options = `Options: AIRTABLE_HTTP_CLIENT=impit (Chrome TLS impersonation); or ${BYO}; or ${BROWSER}.`;
  } else {
    options = `Options: AIRTABLE_HTTP_CLIENT=impit (Chrome TLS impersonation) if it is not already in use; or ${BYO}; or ${BROWSER}.`;
  }
  return (
    'Airtable decides this per network address and client; the server now waits before it asks again ' +
    `(${CHALLENGE_WHERE_TO_SEE}), and restarting the server does not shorten the wait. ${options} ` +
    'Report this to the user; do not repeat the call.'
  );
}
