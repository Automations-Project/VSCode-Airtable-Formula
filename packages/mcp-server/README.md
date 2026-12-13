<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)"  srcset="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/mcp-server/assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/mcp-server/assets/banner-light.svg">
  <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/mcp-server/assets/banner-light.svg" alt="airtable-user-mcp — 73 Airtable tools (plus manage_tools) your AI assistant can't get from the official Airtable REST API" width="900" />
</picture>

# airtable-user-mcp

**Community add-on to the official Airtable MCP — 73 tools + `manage_tools` your AI assistant can't get from the public REST API**

<table align="center">
<tr>
  <th align="center">npm · MCP</th>
  <th align="center">MCP Registry</th>
  <th align="center">MCP Protocol</th>
  <th align="center">VS Code Ext.</th>
</tr>
<tr>
  <td align="center">
    <a href="https://www.npmjs.com/package/airtable-user-mcp"><img src="https://img.shields.io/npm/v/airtable-user-mcp?style=for-the-badge&logo=npm&logoColor=white&label=Version&color=CB3837" alt="npm version" /></a><br/>
    <a href="https://www.npmjs.com/package/airtable-user-mcp"><img src="https://img.shields.io/npm/dw/airtable-user-mcp?style=for-the-badge&logo=npm&logoColor=white&label=DL%2FWeek&color=F43F5E" alt="npm downloads per week" /></a>
  </td>
  <td align="center">
    <a href="https://registry.modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP%20Registry-Listed-1D4ED8?style=for-the-badge" alt="MCP Registry listing" /></a>
  </td>
  <td align="center">
    <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-2025--11--25-4A90D9?style=for-the-badge" alt="MCP version 2025-11-25" /></a>
  </td>
  <td align="center">
    <a href="https://marketplace.visualstudio.com/items?itemName=Nskha.airtable-formula"><img src="https://vsmarketplacebadges.dev/version-short/Nskha.airtable-formula.svg?style=for-the-badge&label=Version&colorB=007ACC" alt="VS Code extension version" /></a>
  </td>
</tr>
</table>

[![VSCode-Airtable-Formula MCP server](https://glama.ai/mcp/servers/Automations-Project/VSCode-Airtable-Formula/badges/card.svg)](https://glama.ai/mcp/servers/Automations-Project/VSCode-Airtable-Formula)

<p align="center">
  <a href="https://github.com/Automations-Project/VSCode-Airtable-Formula/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Automations-Project/VSCode-Airtable-Formula/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI" alt="CI status" /></a>
  <a href="https://github.com/Automations-Project/VSCode-Airtable-Formula/releases/latest"><img src="https://img.shields.io/github/v/release/Automations-Project/VSCode-Airtable-Formula?style=for-the-badge&logo=github&logoColor=white&label=Latest%20Release&color=10B981" alt="Latest release" /></a>
  <a href="https://github.com/Automations-Project/VSCode-Airtable-Formula/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Automations-Project/VSCode-Airtable-Formula?style=for-the-badge&logo=opensourceinitiative&logoColor=white&label=License&color=22C55E" alt="License" /></a>
</p>

<br />

> **Not affiliated with Airtable Inc.** This is a community-maintained project.
>
> **Active development** — Breaking changes may land between minor versions. Pin to a version if you need stability.

</div>



---

## TL;DR

```bash
npx -y airtable-user-mcp login          # one browser login
claude mcp add airtable --scope user -- npx -y airtable-user-mcp@latest
```

Without a version, `npx` accepts any copy of the package it already has, so it keeps running the one it downloaded the first time and never receives an update. The examples here therefore use `@latest`, which makes `npx` ask the registry for the newest release each time the client starts the server (the client needs network access at that moment). To pin a release instead, write an exact version (`airtable-user-mcp@<version>`). A global install is updated with `npm i -g airtable-user-mcp@latest`. The one-off commands in this document (`npx airtable-user-mcp login`, `credentials set`, `daemon stop`, …) take `@latest` the same way.

Done. Your AI assistant can now do things like:

> *"Create a rollup field on Projects called **Total Spend** that sums `{Amount}` from the linked Invoices table, and add a filter to the `Active` view that hides rows where Total Spend = 0."*

The official Airtable MCP can't — its REST API doesn't expose those surfaces. Run both MCPs side-by-side and your AI client sees every tool from each.

---

## Why this is an add-on, not a replacement

The official Airtable MCP is a thin wrapper over the public Web API. That API — by design — never exposed some of the most-requested automation surfaces in Airtable. `airtable-user-mcp` uses Airtable's **internal API** (the same one the web UI calls) to close the gap. The two servers cover different surfaces, so the intended setup is **both installed at once** — your MCP client sees the union of their tool sets.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)"  srcset="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/mcp-server/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/mcp-server/assets/architecture-light.svg">
  <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/mcp-server/assets/architecture-light.svg" alt="Architecture: AI Client → Official MCP + airtable-user-mcp → Airtable" width="900" />
</picture>
</div>

### Coverage map

| Capability | Official Airtable MCP | **airtable-user-mcp** |
|---|---|---|
| Total tools | ~17 | **74** (73 + `manage_tools`) |
| Auth | PAT or OAuth, per-scope | **Log in once with your normal account** (SSO/2FA supported) |
| Transport | HTTP (remote) | stdio (local, private) |
| Data routing | Through `mcp.airtable.com` | **Direct from your machine** |
| Schema read | Partial | **Full** incl. view state |
| **Read records** (up to 1 000/call, resolved values) | ❌ | ✅ `query_records` |
| **Search records by text** (incl. lookup & rollup fields) | ❌ `filterByFormula` silently fails on lookup fields | ✅ `query_records.search` — works on all field types |
| **Duplicate records** | ❌ | ✅ `duplicate_records` |
| Create formula fields | ❌ | ✅ |
| Create rollup / lookup / count fields | ❌ `UNSUPPORTED_FIELD_TYPE_FOR_CREATE` | ✅ |
| Update a formula's text | ❌ | ✅ |
| Validate a formula before apply | ❌ | ✅ |
| Rename / duplicate fields | Limited | ✅ |
| Safe delete with dependency preview | ❌ | ✅ `expectedName` guard, and a refusal that lists the dependents (`dependents`, `dependentCount`, `hint`) |
| Create views (8 types) | ❌ API has no endpoint | ✅ grid / form / kanban / calendar / gallery / timeline / list / gantt (a Gantt view is created without its date fields) |
| Set/append view filters (nested AND/OR) | ❌ | ✅ |
| Set sorts / grouping / row height | ❌ | ✅ |
| Change column order | ❌ | ✅ |
| Show / hide columns | ❌ | ✅ |
| Duplicate a view with full config | ❌ | ✅ |
| View descriptions, cell wrap, covers, color config, calendar dates, frozen columns | ❌ | ✅ |
| Sidebar sections (create, rename, move, delete) | ❌ | ✅ |
| Record templates (create, pre-fill, duplicate, apply, delete) | ❌ | ✅ |
| Form metadata (description, redirect, attribution, branding) | ❌ | ✅ |
| Extension & dashboard page management | ❌ | ✅ install, enable, rename, duplicate, remove |
| Daemon self-diagnosis (is the session dead, the browser busy, or the daemon gone?) | ❌ | ✅ `manage_daemon` `action=status`, and `action=doctor` for a verdict and a fix per check — plus start / restart / stop / tunnel / token rotation |
| Tool profiles & per-tool toggles | ❌ | ✅ `read-only` (11 tools) / `safe-write` (55 tools) / `full` (73 tools) / `custom` |
| Install effort | Manual PAT + JSON edit per client | Single `claude mcp add` or JSON snippet |
| Price | Free | Free, MIT |

*Backed by [Airtable's MCP docs](https://support.airtable.com/docs/using-the-airtable-mcp-server), the [Web API reference](https://www.airtable.com/developers/web/api/introduction), and the [rollup-field `UNSUPPORTED_FIELD_TYPE_FOR_CREATE` thread](https://community.airtable.com/development-apis-11/how-to-set-up-a-rollup-field-using-the-api-4879).*



---

## Demo

<div align="center">

[![Using Claude Code to manage base views, computed fields & extensions — Reddit demo](https://img.shields.io/badge/▶_Watch_Demo-Reddit-FF4500?style=for-the-badge&logo=reddit&logoColor=white)](https://www.reddit.com/r/Airtable/comments/1skmqe1/using_claude_code_to_manage_base_views_computed/)

</div>

---

## Quick Start

```bash
npx airtable-user-mcp@latest
```

That's it. Your MCP client connects via **stdio** and gets access to all 74 tools (73 Airtable tools + `manage_tools`).

`npx airtable-user-mcp` proxies its stdio to the shared daemon, so all clients share one Chromium session. If no
daemon is running it **starts one** (a detached background process that keeps running after the client that
started it exits; later clients attach to it). The VS Code extension starts the same daemon, and
`npx airtable-user-mcp daemon start` starts it by hand. If the daemon restarts (Restart in the extension, a
settings change such as the auth mode, `manage_daemon` `action=restart`) or crashes, the proxy reconnects on
the next request instead of exiting; a tool call that was running at that moment is answered with "may or may
not have completed" and is never run a second time for you.

Two things keep a client from starting or using the daemon, and make it serve in-process instead:
`AIRTABLE_NO_DAEMON=1 npx airtable-user-mcp`, and a daemon that was stopped on purpose (`manage_daemon`
`action=stop`, `npx airtable-user-mcp daemon stop`, or Stop in the VS Code extension; nothing starts one again
until you start it with `manage_daemon` `action=start` (needs the `daemon` tool category), `npx airtable-user-mcp daemon start` or Start in the
extension). Each of those stops leaves `daemon.stopped` in the config directory, written before the daemon is asked to
shut down (and removed again if the stop fails), because otherwise the next client to find no daemon would
start a new one; a restart, `logout` and a stop that failed do not leave it.

### Sharing one daemon across clients

**A client that attaches to a running daemon runs under *that daemon's* configuration, not its own.**

Only `AIRTABLE_NO_DAEMON` and `AIRTABLE_USER_MCP_HOME` are read on the attaching side. Everything else the
client was configured with — `AIRTABLE_AUTH_MODE`, `AIRTABLE_HTTP_CLIENT`, `AIRTABLE_SESSION_CACHE`, browser channel, idle-park tuning —
belongs to the process that actually executes the tool calls, which is the daemon. Since the VS Code extension
now starts a daemon whenever an MCP tool call needs one, a `daemon.lock` exists on essentially every session,
and a standalone client (Claude Desktop, Cursor, Cline, Amp) on the same machine will normally attach to it.
A standalone client that finds none starts one itself, so it attaches either way.

This is deliberate. Airtable's persistent browser profile is **single-owner**: a second process driving its own
Chromium against it crashes (Chrome exit 21, which surfaces confusingly as "session dead"). One shared browser is
what prevents that, so refusing the attach would trade a configuration surprise for a crash loop.

What you get instead is a notification. On attach, the client prints **one** stderr line naming every setting that
differs (`authMode`, `httpClient` and, when the daemon reports its `sessionCache` and runs in `direct-login` mode, `sessionCache`), for example:

```
[airtable-mcp] attached to the daemon already running at pid 41233 (port 8723); it was started with a
different configuration, and ITS settings apply, not this client's: authMode=browser (you configured byo).
Daemon configDir=/home/you/.airtable-user-mcp. To run under your own settings instead, set
AIRTABLE_NO_DAEMON=1 for this client, or stop the daemon (`npx airtable-user-mcp daemon stop`) and let it
restart from your env.
```

To check after the fact which settings are actually in force, `GET /daemon/health` or `manage_daemon`
`action=status` both report the daemon's effective `authMode`, `httpClient`, `sessionCache` and `configDir`.

**Two ways to opt out:** set `AIRTABLE_NO_DAEMON=1` for that client (it runs in-process under its own
settings and never starts a daemon — do not do this while another browser-mode daemon is live), or stop the
daemon and let it restart from the environment you want.

---

## Authentication

`AIRTABLE_AUTH_MODE` chooses how the server signs in to Airtable. API calls always go over direct HTTP; the mode only decides how the session cookie is obtained.

| Mode | How it signs in | What it needs from you |
|:--|:--|:--|
| `browser` (default) | A headless Chrome logs in once and mints the cookie (`npx airtable-user-mcp login`) | Nothing saved: the session lives in `~/.airtable-user-mcp/.chrome-profile/` |
| `direct-login` | Replays Airtable's email + password login over HTTP, with no browser. Not for SSO / Google accounts | Email, password and, for a 2FA account, the TOTP secret (the base32 text code shown when 2FA was set up, not a 6-digit code) |
| `byo` | Uses a session cookie you copy from a signed-in browser, with no browser; the CSRF token is scraped for you | The `Cookie` header string, and optionally the CSRF token |

**Getting the cookie and the CSRF token for `byo`.** In a browser where you are signed in to Airtable, open the developer tools, go to the Network tab, select any request to `airtable.com` and copy the whole value of its `cookie` request header: that is the `Cookie` header string. For the CSRF token, view the source of `https://airtable.com/` in the same browser and copy the value that follows `"csrfToken":"`. Supplying the token yourself matters on a machine where Airtable's bot protection challenges page requests: with it, `byo` requests no page at all, only the JSON API. The cookie is your whole Airtable session, so treat it like a password; it stops working when Airtable ends that session (for example when you sign out in that browser), and the server then reports `BYO_CREDENTIALS_EXPIRED`.

### Where credentials come from

For `direct-login` and `byo` the server looks in these places, in this order, and uses the first that has what it needs (`direct-login` decides field by field):

1. **What the editor extension pushed to the running daemon**, held in the daemon's memory only.
2. **The environment of the process that runs the server**: `AIRTABLE_EMAIL`, `AIRTABLE_PASSWORD` and `AIRTABLE_TOTP_SECRET` for `direct-login`; `AIRTABLE_COOKIE` (and optionally `AIRTABLE_CSRF`) for `byo`.
3. **The operating system's secret store**, if you saved credentials there (below).
4. **`login.json` (`direct-login`) or `credentials.json` (`byo`)** in the config directory. These plaintext files are still read so that existing setups keep working, but they are discouraged: the first time the server takes credentials from one it writes a line to stderr naming the file. Move the credentials to the secret store and delete the file.

A process that already has what it needs from 1 or 2 never touches the secret store. A daemon that has just started waits up to 10 seconds for the editor's push before it reports the credentials missing. A server that runs in its own process (no daemon) reads the store again, at most every 30 seconds, after a login it came from was rejected or its byo cookie was refused, so credentials you save afterwards are picked up without restarting it.

### Keeping credentials without the editor

The editor extension keeps your credentials in VS Code's SecretStorage and gives them only to a running daemon. When the editor is closed and an AI client restarts the daemon, there is nobody to give them again. The server can therefore keep a copy in your operating system's secret store, using only programs the OS provides (no extra package): **Windows DPAPI** (the encrypted copy is the file `credentials.secure` in the config directory), the **macOS login Keychain**, or the **Linux Secret Service** (`secret-tool` must be installed and a Secret Service must be running). **Nothing is stored unless you ask.** There are two ways to ask:

- In the extension, turn on the setting **Keep credentials for the daemon** (`airtableFormula.mcp.persistCredentials`, off by default). Turning it off, or signing out, removes the copy.
- Without the extension, run:

```bash
npx airtable-user-mcp credentials set                     # asks at a prompt that does not echo
npx airtable-user-mcp credentials set --mode byo          # save a cookie instead (default mode: AIRTABLE_AUTH_MODE if it is direct-login or byo, else direct-login)
npx airtable-user-mcp credentials set --stdin-json < airtable-login.json   # no terminal: one JSON object on stdin (delete the file afterwards)
npx airtable-user-mcp credentials status                  # what is saved and where (never a value); add --json for scripts
npx airtable-user-mcp credentials clear                   # remove the saved copy and tell a running daemon to forget
npx airtable-user-mcp logout                              # also removes the saved copy
```

The JSON object is `{ "email": "…", "password": "…", "totpSecret": "…" }` for `direct-login` (`totpSecret` only for 2FA accounts) or `{ "cookie": "…", "csrf": "…" }` for `byo` (`csrf` optional). Credentials are never accepted as command-line arguments (other processes can read a command line and your shell saves it), so do not put the password in the command that feeds stdin either: read it from a file you delete afterwards, or from the output of your secret manager. If a daemon is running, `set` hands it the new credentials in the same call, so they take effect at once (if the daemon refuses them with HTTP 400, nothing is saved; a daemon older than this feature takes them into memory only, and `set` says so). Every successful `set` ends with a reminder that saving does not reset the login limit below. `credentials status` also prints `login attempts: N failed in the last hour`, and the time before which none will be made when that applies. If this machine has no usable secret store, `set` looks for a running daemon. With none, it says why, asks for nothing, writes nothing and exits with 1 (use the `AIRTABLE_*` environment variables, or start a daemon and run `set` again). With one, it hands the credentials to that daemon over the route the editor uses, says that nothing was saved, and exits with 0: the daemon keeps them in memory only, so repeat the command after a stop or a reboot. If that daemon refuses them (HTTP 400 or another 4xx), nothing was delivered or saved; if it does not confirm (a server error, no answer, a dropped connection), nothing was saved but it may or may not hold them, so the message says so. The exit code is 1 in both cases.

**What this protects, and what it does not.** On Windows the copy is DPAPI ciphertext that only your Windows account on that machine can decrypt, so a copy of `credentials.secure` taken to another machine or user account decrypts to nothing. On macOS the login Keychain protects it, and on Linux whatever your Secret Service (GNOME Keyring, KWallet) provides. On all three, **any process running as your user can read the saved credentials** by asking the same OS tool for them. That is the same exposure as the editor's own SecretStorage, not a smaller one: the store keeps other user accounts out, not software you run. The password never appears on a command line, in an environment variable or in a log; it reaches the OS tool only on its stdin. On macOS the value is stored as several short Keychain items plus a head item, because the interactive line length of `security -i` is limited; an item written in the earlier single-item form still reads. The macOS and Linux backends are exercised on CI only; nobody has run them by hand yet.

### Where credentials live and what survives

| Where | Who sets it | Survives `manage_daemon restart` | Survives a stop, a crash or a reboot |
|:--|:--|:--|:--|
| The daemon's memory | The editor's push, or `credentials set` with a daemon running when the machine has no secret store or the store refused the write | Yes: the daemon hands them to its replacement over the same local, bearer-authenticated route they arrived by | No |
| The environment of the process that started the daemon | You, in the shell or client that starts it | Yes: the replacement inherits it | Only if whatever starts the daemon next has the same variables |
| The operating system's secret store | `credentials set`, or the editor setting **Keep credentials for the daemon** | Yes | Yes |
| `login.json` / `credentials.json` (discouraged, legacy) | You, by hand | Yes | Yes |
| The saved login session (opt-in: `AIRTABLE_SESSION_CACHE`, `direct-login` only) | The server itself, after a login | Only if the restarting process starts the daemon with the same `AIRTABLE_SESSION_CACHE` (a daemon without it removes the saved session at its start) | Under the same condition; with the switch off nothing is saved ([details](#keeping-the-session-across-restarts-opt-in)) |

`manage_daemon` with `action="status"` reports which of these supplies the credentials (`session.credentials.source`, never a value) and whether the daemon holds the only copy in memory. A restart done by another process than the daemon (a client that stops it and starts it again, or the editor's Restart button) cannot carry anything over, because no route hands credentials back out. When the previous daemon reported credentials in memory and the new daemon reports none when it first answers, the `manage_daemon` reply carries a `warning`; the editor, if it is running, delivers them again a moment later.

**A headless Linux machine** usually has no Secret Service, so there is no secret store to fall back on, and many MCP clients give the servers they launch only a small fixed set of variables (`PATH`, `HOME`, and a few more), not their whole environment. Start the daemon yourself from a shell that has `AIRTABLE_AUTH_MODE=direct-login`, `AIRTABLE_EMAIL`, `AIRTABLE_PASSWORD` and (for 2FA accounts) `AIRTABLE_TOTP_SECRET` set. A daemon runs under the environment of the process that started it, so the auth mode (and `AIRTABLE_SESSION_CACHE`) has to be set there too, not only in the client's configuration. `daemon start` stays in the foreground for as long as the daemon runs, so put it in the background:

```bash
AIRTABLE_SESSION_CACHE=file nohup npx -y airtable-user-mcp@latest daemon start >/dev/null 2>&1 &
```

`AIRTABLE_SESSION_CACHE=file` is how this machine needs fewer logins: the daemon saves the session after a login (in a private file, since there is no secret store) and a daemon started later reuses it for as long as Airtable accepts it, provided it is given the credentials again (the e-mail is what the session is bound to) ([Keeping the session across restarts](#keeping-the-session-across-restarts-opt-in)). Leave it out and every start logs in again. Clients then attach to that daemon. If a daemon is already running without the credentials, stop it first with `npx -y airtable-user-mcp@latest daemon stop`, or give it the credentials in place (next paragraph). After a reboot the daemon has to be started again the same way.

With a daemon already running, `npx airtable-user-mcp credentials set` (or `credentials set --stdin-json`, with one JSON object piped in) hands the credentials to it without any environment variable: this machine has no secret store, so nothing is saved and the daemon keeps them in memory only. A restart through `manage_daemon` carries them over; after a stop, a crash or a reboot the command has to be repeated. The server reads exactly `AIRTABLE_EMAIL`, `AIRTABLE_PASSWORD` and `AIRTABLE_TOTP_SECRET` (and `AIRTABLE_COOKIE` / `AIRTABLE_CSRF` for `byo`); a variable under any other name is ignored.

### Limits on login attempts

In `direct-login` mode every tool call that finds no session runs a full login, and a login sends your password to Airtable. To keep a wrong password from locking the account, the server limits how often it sends it:

- **The limit that always holds:** at most **5 failed password submissions in any rolling hour** for the whole config directory, whatever the kind of failure, as long as the password was sent. It is kept in `login-guard.json` (timestamps and one cooldown time, no credential), shared by every process and kept across restarts. **Nothing clears it: not a successful login, not saving the credentials again, not the CLI.** Only time does. So **five wrong tries within an hour, including wrong passwords typed into the editor, stop all login attempts from that machine until the oldest of them is an hour old** (`LOGIN_BUDGET_EXHAUSTED`). After a rate limit, an Airtable error or a challenge the file also stores a cooldown (and one word saying why), so a new process continues that wait instead of starting fresh.
- **Rejected** (wrong email, password or TOTP code): a second attempt after 15 seconds, a third after 2 minutes, then no more with those credentials in that process (`CREDENTIALS_REJECTED`).
- **Blocked** (SSO account, 2FA with no TOTP secret saved, a TOTP secret that is not valid base32): no second attempt (`LOGIN_BLOCKED`).
- **Challenged** (Airtable's bot protection answered): wait 15 minutes, doubling up to 2 hours, and stop after 5 challenges with no successful login in between (`LOGIN_CHALLENGED`). A challenge usually answers `GET /login`, before any password is sent, so it adds nothing to the hourly count, but its wait is still saved in `login-guard.json`: **every process on the machine shares it and it survives a restart of the server or the daemon** (restarting does not shorten it, and a restarted server refuses with `LOGIN_BACKOFF` and sends nothing to Airtable until it ends). The opt-in session cache ([Keeping the session across restarts](#keeping-the-session-across-restarts-opt-in)) makes logins rarer, because a new process reuses a saved session instead of logging in; it does not change the wait or the limit. To see it, call `manage_daemon` with `action="status"`: `session.loginBudget` shows the failures of the last hour, `exhaustedUntil`, and `notBefore` with `notBeforeKind` (`challenged` or `transient`); `session.login` is only the memory of the one process that answers.
- **Temporary** (network, rate limit, a 5xx, a changed page): before the password was sent, wait 2 seconds, doubling up to 30 minutes; once it was sent, wait 30 seconds, then 2 minutes, 8 minutes and 30 minutes. It never stops for good, but each attempt that sent the password counts against the hour (`LOGIN_BACKOFF`).

Saving the credentials again (in the extension's dashboard, or with `credentials set`) clears only the in-memory counters of the daemon it reaches, so the server may try again, but always inside the hourly limit. The per-credential counters are kept in memory by the process that runs the logins and a restart forgets them; the hourly count and the cooldown are what carry over. The codes are explained in [Troubleshooting](#troubleshooting).

### Keeping the session across restarts (opt-in)

In `direct-login` mode every new server process logs in to Airtable again: after an upgrade, a kill or a reboot. Airtable's bot protection can challenge a machine that logs in often, and while it does the server cannot log in at all. Set `AIRTABLE_SESSION_CACHE` and the server saves the session after a login. A new process reuses the saved session when it can: the server must still be given the credentials (their e-mail is what the session is bound to), the secret store must be readable, and Airtable must still accept it. Otherwise it logs in as before.

| Value | Where the session is kept |
|:--|:--|
| unset or `off` | Nowhere (default). Turning it off later does not by itself delete a session already saved: see below. |
| `secret-store` | The operating system's secret store (Windows DPAPI, macOS Keychain, Linux Secret Service). On a machine without one nothing is saved. |
| `file` | The secret store when the machine has one; otherwise `~/.airtable-user-mcp/session-cache.json`, created readable only by your user account (mode 0600; Windows has no mode bits, so there the folder's permissions apply). This is the value for a headless Linux machine with no `secret-tool`. |

- The saved session is a cookie that gives access to your Airtable account until Airtable ends it. Any program that runs as your user can read it, in the secret store as well as in the file. In the file it is stored unencrypted: keep `~/.airtable-user-mcp` out of backups, cloud sync and dotfile repositories.
- A secret store that exists but fails (a locked keyring) never falls back to the file: nothing is saved, and "status" shows the reason code.
- It is bound to the e-mail it was created with and checked with one request to Airtable's JSON API (repeated once after an HTTP 403) before it is used. A session of another account, or one Airtable refuses (a 401, a repeated 403, or any other 4xx except 408 and 429), is deleted and the server logs in. If that request gets no usable answer (no network, a timeout, a rate limit, a server error), the call fails with `SESSION_INVALID`, the saved session is kept and no login is attempted; if that persists, turning `AIRTABLE_SESSION_CACHE` off and restarting the daemon removes the saved session. That is the check when a process starts. Once the server runs on a session (whatever `AIRTABLE_SESSION_CACHE` says), a request that got no answer is followed by one request that checks that session, not the saved copy, which is not read: the server logs in only when Airtable refuses it, and a check that gets no answer fails the call with `SESSION_INVALID: the request got no answer and the session could not be checked (…)`, keeps the session and the saved copy and attempts no login. The text of these errors never contains a response body, a cookie, a token or your e-mail.
- `npx airtable-user-mcp credentials clear` and `logout` remove it, whatever the switch says; on macOS and Linux that can start the keychain tool once even if you never used the feature (a machine with no secret store stays silent, a store that fails is reported). Removing the saved copy deletes it from this machine only; it does not end the session at Airtable. A sign-out that reaches the running daemon (`credentials clear`, the editor's sign-out) also abandons a login or restore that is in flight: nothing of it is saved, and a copy saved a moment earlier is deleted.
- Turning the switch off removes the saved session the next time a daemon starts: a daemon without the variable, or whose auth mode is not `direct-login`, checks at its start whether a session saved earlier is there and removes it. A server that runs without a daemon does not remove it when you turn the switch off: run "npx airtable-user-mcp credentials clear" (or "logout"). `manage_daemon` with `action="status"` says so when it finds a session saved earlier while the cache is off.
- The private file is checked whenever it is read: a link, or (macOS and Linux) a file that is not yours or is readable by others, is refused and removed; leftovers of an interrupted save (`session-cache.json.*.tmp`) are removed by the next save (when older than a minute) and by `credentials clear` / `logout`.
- It does not change the login limits. Every login still goes through the hourly limit and any wait; a saved session that Airtable still accepts keeps working during a wait, because using it is not a login.
- In VS Code, the setting `airtableFormula.mcp.sessionCache` (`off`, `secret-store` or `file`; the dashboard's Settings tab shows it as **Keep the login session**, in the Connection group) sets the variable for the server the extension starts. Changing it rewrites the MCP entries the extension itself wrote for other clients and restarts a running daemon. Entries you wrote by hand are not touched, and a variable you added by hand to an entry the extension wrote is replaced by the setting's value (removed when the setting is `off`) at the next rewrite, so use the setting. If the editor adopts a daemon that another app started with a different value, it warns once and leaves that daemon alone.
- **Set the variable everywhere the daemon can be started.** The switch is read by the process that starts the daemon. A daemon started by a client or a shell that does not have `AIRTABLE_SESSION_CACHE` does not use the cache and removes the saved session at its start. So set it in the server entry of every MCP client (`"env": { "AIRTABLE_AUTH_MODE": "direct-login", "AIRTABLE_SESSION_CACHE": "file" }`; it is a switch, not a secret, so it may be written there) and in any shell command that starts the daemon. A client that attaches to a daemon that is already running does not change that daemon's switch: stop the daemon and start it with the variable set (the attaching client prints its one-line warning, which names `sessionCache` when the daemon runs in `direct-login` mode). `manage_daemon` with `action="status"` shows `session.sessionCache`.

---

## Run alongside the official Airtable MCP

`airtable-user-mcp` is designed to **add** capabilities, not replace anything. The official Airtable MCP handles records over HTTP with PAT/OAuth; this one handles schema, formulas, views, and extensions locally via Airtable's internal API. Register **both** in your MCP client so your AI assistant sees the union of their tool sets.

Add this entry to your `mcpServers` block:

```json
{
  "mcpServers": {
    "airtable-user-mcp": {
      "command": "npx",
      "args": ["-y", "airtable-user-mcp@latest"]
    }
  }
}
```

Then register the official server following [Airtable's setup guide](https://support.airtable.com/docs/using-the-airtable-mcp-server). The two servers are independent and share nothing — they just coexist under different names in your MCP client.

---

## Supported Clients

Works with any MCP-compatible client. Tested with:

<div align="center">

| <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/webview/src/assets/icons/claude.svg" width="28" /> | <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/webview/src/assets/icons/claude-code.svg" width="28" /> | <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/webview/src/assets/icons/cursor.svg" width="28" /> | <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/webview/src/assets/icons/windsurf.svg" width="28" /> | <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/webview/src/assets/icons/cline.svg" width="28" /> | <img src="https://raw.githubusercontent.com/Automations-Project/VSCode-Airtable-Formula/main/packages/webview/src/assets/icons/amp.svg" width="28" /> |
|:---:|:---:|:---:|:---:|:---:|:---:|
| Claude Desktop | Claude Code | Cursor | Windsurf | Cline | Amp |

</div>

### Advanced GUI

For a visual management experience, install the **[Airtable Formula](https://marketplace.visualstudio.com/items?itemName=Nskha.airtable-formula)** VS Code extension. It bundles this MCP server and adds:

- **One-click MCP registration** for Cursor, Windsurf, Claude Code, Cline, and Amp
- **Dashboard** with session status, version info, and setup wizard
- **Airtable login** with credentials in OS keychain and auto-refresh
- **Formula editor** with syntax highlighting, IntelliSense, and beautify/minify

---

## Claude Quick Start (no VS Code extension)

Five commands take you from zero → a working Airtable MCP in Claude Desktop or Claude Code. Everything below runs from a normal terminal.

### Prerequisites

- **Node.js 18 or newer** — `node -v` to check. Install from [nodejs.org](https://nodejs.org) if missing.
- An Airtable account (personal, team, or enterprise — anything you can log into at [airtable.com](https://airtable.com)).

### 1. Check what's already on your machine

```bash
npx -y airtable-user-mcp@latest doctor
```

`doctor` prints your Node version, platform, config dir, and whether the browser engine is installed. If `Patchright: not installed` appears, continue to step 2. If it says `installed`, skip to step 3.

### 2. Install the browser engine (one-time, ~170 MB)

```bash
npx -y airtable-user-mcp install-browser
```

This downloads [Patchright](https://github.com/Kaliiiiiiiiii/patchright-nodejs) (a stealth Chromium fork used only for the login flow). You only need to run this once per machine. If you already have Chrome, Edge, or Chromium installed and prefer not to download another browser, see [Browser Choice](#browser-choice) below.

### 3. Log in to Airtable

```bash
npx -y airtable-user-mcp login
```

A browser window opens on [airtable.com/login](https://airtable.com/login). Sign in like you normally would — password, SSO, 2FA, whatever your account uses. The window closes automatically when login is detected. Your session is stored in `~/.airtable-user-mcp/.chrome-profile/` and reused by every tool call.

Verify the session landed:

```bash
npx -y airtable-user-mcp doctor
```

You should see `Session: signed in as usrXXXXXXXXXXXXXX`. `doctor` actually probes Airtable, so it is the command that can tell you whether you are signed in.

`status` is a quick inventory of what is on disk (`Browser profile: present`, `Daemon: …`) and deliberately makes no claim about the session — the files exist whether or not the login completed.

### 4. Configure your Claude client

<details open>
<summary><strong>Claude Desktop</strong></summary>

Open `claude_desktop_config.json`:

| OS | Path |
|:--|:--|
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` |

Tip: in Claude Desktop, **Settings → Developer → Edit Config** opens this file.

Add the `airtable` entry to `mcpServers`:

```json
{
  "mcpServers": {
    "airtable": {
      "command": "npx",
      "args": ["-y", "airtable-user-mcp@latest"]
    }
  }
}
```

Save, then **fully quit and reopen Claude Desktop** (closing the window is not enough). A hammer/plug icon in the chat input confirms the server is connected — click it to see all 74 tools.

</details>

<details open>
<summary><strong>Claude Code</strong></summary>

Use the built-in `claude mcp add` command:

```bash
# Add for all projects on this machine:
claude mcp add airtable --scope user -- npx -y airtable-user-mcp@latest

# OR — add to the current project only (creates .mcp.json, safe to commit):
claude mcp add airtable --scope project -- npx -y airtable-user-mcp@latest
```

Verify:

```bash
claude mcp list
```

You should see `airtable: npx -y airtable-user-mcp@latest - ✓ Connected`. Start a Claude Code session in that directory and all 74 tools are available.

</details>

### 5. Try it out

Ask your Claude client:

> *"List all tables in my Airtable base `appXXXXXXXXXXXXXX`."*

It will call `list_tables` and return the names and IDs.

---

### Troubleshooting

| Symptom | Fix |
|:--|:--|
| `doctor` reports `Session: NOT signed in` | Re-run `npx -y airtable-user-mcp login` |
| `Session invalid (0): airtable.com could not be reached` | Network/TLS/proxy, *not* an expired login — behind a TLS-inspecting proxy set `NODE_EXTRA_CA_CERTS`, else check `HTTPS_PROXY`/`NO_PROXY` |
| `DIRECT_LOGIN_UNVERIFIED` (auth mode `direct-login`) | The login flow finished and a session cookie exists, but airtable.com then served no signed-in user — a cookie alone does not prove a completed login. Usually an incomplete SSO or 2FA step: check `AIRTABLE_EMAIL` / `AIRTABLE_PASSWORD` / `AIRTABLE_TOTP_SECRET`, or use `AIRTABLE_AUTH_MODE=browser` |
| `DIRECT_LOGIN_NO_CSRF` (auth mode `direct-login`) | `GET /login` did not contain a `csrfToken`. Since 2026-11 Airtable fronts its HTML routes with PerimeterX bot protection; the message says whether the response was a "Verify it’s you" challenge page. The server now sends Chrome-like page headers, so this should be rare — if it persists, see the next paragraph. **A challenge page is Airtable's decision about your network address and client** (the same request can get the normal sign-in page from another network), so restarting, reinstalling or saving the credentials again does not help, and the server waits before it asks again (see [Limits on login attempts](#limits-on-login-attempts); the time is in `manage_daemon` `action="status"` under `session.loginBudget`). Ways out: wait for that time; use `AIRTABLE_HTTP_CLIENT=impit` (Chrome TLS impersonation) if it is not already in use; use `AIRTABLE_AUTH_MODE=byo` with the cookie of a browser session that is already signed in to Airtable, so that no login is made from this machine (the cookie comes from the editor extension, `npx airtable-user-mcp credentials set --mode byo`, or `AIRTABLE_COOKIE` and `AIRTABLE_CSRF` in the environment of the process that runs the server); or use `AIRTABLE_AUTH_MODE=browser` |
| `[airtable-mcp] attached to the daemon already running at pid …` on stderr | Not an error — this client attached to a daemon started by another app (usually VS Code) and **that daemon's** auth mode / HTTP client apply, not this client's. See [Sharing one daemon across clients](#sharing-one-daemon-across-clients) |
| Your configured `AIRTABLE_AUTH_MODE` / `AIRTABLE_HTTP_CLIENT` / `AIRTABLE_SESSION_CACHE` seems ignored | Same cause as above — you are attached to someone else's daemon. `AIRTABLE_NO_DAEMON=1` runs under your own settings; `manage_daemon action=status` or `/daemon/health` reports whose settings are actually in force |
| `DIRECT_LOGIN_CREDENTIALS_MISSING` / `BYO_CREDENTIALS_MISSING` although your login is saved in the editor extension | The extension hands saved credentials only to a **running shared daemon**, in memory; a client serving in-process never receives them. Open the editor, then call `manage_daemon` with `action="status"` (or, with the `daemon` tool category, `action="start"`); a client without `AIRTABLE_NO_DAEMON` now starts the daemon itself and forwards the call to it. With the editor closed nothing can deliver them unless you saved them in the operating system's secret store: run `npx airtable-user-mcp credentials set` (or turn on **Keep credentials for the daemon** in the extension), or set the `AIRTABLE_*` variables in the client's `env`. `npx airtable-user-mcp credentials status` shows what is saved. If the message adds that the stored credentials could not be decrypted, save them again |
| `Daemon failed to start in … (exit code N). Last output: …` | The detached daemon process exited at start-up and the message quotes its last output. The full stderr of the latest spawn is in `daemon-spawn.log` in the config directory (`~/.airtable-user-mcp`, or `$AIRTABLE_USER_MCP_HOME`); each spawn adds one marker line to it, and it is emptied only once it passes 256 KiB. The message quotes only what the failed child wrote after its own marker, and says `Last output: (none)` when it wrote nothing. `Timed out waiting for daemon startup` quotes the same output when there is any, and `Cannot find the daemon entry point` (`DAEMON_ENTRY_NOT_FOUND`) means the install is incomplete |
| `the shared daemon was stopped on purpose (from the editor extension \| with the CLI (daemon stop) \| with manage_daemon action="stop", at <time>). Ask the user before starting it again. To start it: …` | A person stopped the shared daemon, and the message names how and when (from the stop sentinel `daemon.stopped`; `manage_daemon` `action="doctor"` adds the reason when one was given). When it comes back as the answer to a call this server forwarded to the daemon, it ends `(This server found no credentials of its own either.)`: this server could not log in by itself either, so saving credentials in the secret store (`npx airtable-user-mcp credentials set`) would make it work without the daemon. Nothing restarts the daemon, and restarting this MCP server does not either. **Ask the user first**; if they want it back: press Start in the extension's Airtable dashboard, run `npx airtable-user-mcp daemon start`, or call `manage_daemon` with `action="start"`, which needs the `daemon` tool category. In a profile without it the call is refused, and a refused `start` / `restart` does not lift the stop |
| `Action "<action>" of manage_daemon is not available in the active profile ("<profile>"): only status and doctor are. The other actions need the "daemon" tool category, which is off. Ask the user before enabling it with manage_tools.` | The active tool profile does not include the `daemon` category (it is on only in `full`, and off by default for `custom`), so `start`, `restart`, `stop`, `tunnel_enable`, `tunnel_disable` and `token_rotate` are refused; `status` and `doctor` work in every profile. Any other `action`, or none (shown as `Action "(none)"`), is refused the same way. Tell the user: Start / Stop in the extension's Airtable dashboard and `npx airtable-user-mcp daemon start` / `daemon stop` do the same and do not depend on the profile; or they can enable the category themselves. Do not enable it on your own |
| `CREDENTIALS_REJECTED: Airtable rejected the saved credentials 3 times …` | The email, password or TOTP code was refused three times (15 s, then 2 min apart), so the server stopped sending them to protect the account from a lockout. The message ends `Do not retry: ask the user to check their Airtable email, password and 2FA secret, and to save them again in the Airtable Formula extension or with the airtable-user-mcp credentials command.` Retrying cannot help, and it does not reset the hourly limit (see `LOGIN_BUDGET_EXHAUSTED`) |
| `LOGIN_BLOCKED: no further Airtable login attempts will be made with the saved credentials (<code> at <time>): …` | This account cannot log in this way, and the message names the cause: `DIRECT_LOGIN_SSO_UNSUPPORTED` (use `AIRTABLE_AUTH_MODE=browser`), `DIRECT_LOGIN_2FA_REQUIRED` (save the account's TOTP secret) or `DIRECT_LOGIN_TOTP_SECRET_INVALID`. It ends `Do not retry: ask the user to fix that and save the credentials again.` Adding a TOTP secret is a different credential set and is tried at once |
| `LOGIN_BACKOFF: the last Airtable login attempt was rejected (<code>). Next automatic attempt in N s; no request was sent now.` | The previous login with these credentials was rejected a moment ago, so nothing was sent. Do not repeat the call in a loop. Wait the N seconds, or correct the credentials and save them again |
| `LOGIN_BACKOFF: could not complete the Airtable login (<code>: <cause>). This looks temporary …` | Network, rate limit or an Airtable error. Nothing was sent now; the next automatic attempt is in N s (2 s doubling up to 30 min before the password was sent; 30 s, 2 min, 8 min, 30 min once it was). Wait; check the network or proxy if the cause says so |
| `LOGIN_BACKOFF: an earlier Airtable login attempt from this machine did not succeed (a rate limit, a server error or a challenge). Next automatic attempt after <time> …` | Another process on this config directory hit a rate limit, an Airtable error or a challenge, and the wait it stored applies here too. Nothing was sent now. Wait until the time in the message; do not repeat the call in a loop |
| `LOGIN_CHALLENGED: Airtable is challenging automated logins from this machine (<code>) …` | Airtable's bot protection answered instead of the sign-in. It is about this machine, not the password. While waiting, the message names the time of the next attempt (15 min, doubling up to 2 h) and suggests `AIRTABLE_HTTP_CLIENT=impit` or `AIRTABLE_AUTH_MODE=browser`. After 5 challenges with no successful login in between the server stops in that process, and the message ends `Do not retry: tell the user that Airtable is challenging logins from this machine; signing in to Airtable in a browser on the same network, or switching to AIRTABLE_AUTH_MODE=browser, usually clears it.` |
| `LOGIN_BUDGET_EXHAUSTED: <N> Airtable login attempts from this machine failed in the last hour. …` | Five failed password submissions in a rolling hour, counted for every kind of failure, across processes and daemon restarts. No attempt is made before the time in the message, and `nothing lifts this earlier`: saving the credentials again, a restart and the CLI do not. The message ends `Do not retry: tell the user, and ask them to check their saved credentials in the meantime.` Wrong passwords typed into the editor count too |
| `DIRECT_LOGIN_CHALLENGED: Airtable's bot protection answered the login request (status N) …` | The login POST got a bot-protection answer. Retry later, set `AIRTABLE_HTTP_CLIENT=impit`, or use `AIRTABLE_AUTH_MODE=browser` |
| `DIRECT_LOGIN_RATE_LIMITED` / `DIRECT_LOGIN_UPSTREAM_ERROR` | Airtable answered the login with HTTP 429, or with a 5xx. Neither says anything about your credentials, but the password was sent, so each counts against the hour. Wait: the next attempt is allowed after 30 s, then 2 min, 8 min, 30 min, and calls made sooner get `LOGIN_BACKOFF` without a request being sent |
| `DIRECT_LOGIN_NETWORK: could not reach Airtable to log in (<cause>).` | The login request never got an answer. Check the network; behind a proxy set `HTTPS_PROXY` / `NO_PROXY`, behind a TLS-inspecting one `NODE_EXTRA_CA_CERTS` |
| `DIRECT_LOGIN_TOTP_SECRET_INVALID: the saved TOTP secret is not a valid base32 secret.` | Checked before anything is sent. Save the secret again: it is the text code shown when 2FA was set up, not a 6-digit code |
| `SESSION_INVALID: the saved session could not be checked (…) — it was kept and no login was attempted; try again shortly. If this persists, turning AIRTABLE_SESSION_CACHE off and restarting the daemon removes the saved session.` (`AIRTABLE_SESSION_CACHE` is on) | A process started without a session found a saved one, but Airtable did not answer the one request that checks it (no network, a timeout, a rate limit, a server error), so it neither used the session nor logged in. The saved session is kept. Fix the network (behind a proxy set `HTTPS_PROXY` / `NO_PROXY`) or wait, and call again; if it persists, set `AIRTABLE_SESSION_CACHE` to `off` and restart the daemon (it removes the saved session when it starts) |
| `SESSION_INVALID: the request got no answer and the session could not be checked (…) — the session was kept and no login was attempted; try again shortly.` (`direct-login`) | A request to Airtable got no answer (a timeout, a network error), and the one request that checks the session the server is running on got no usable answer either (no network, a timeout, a rate limit, a server error). The server keeps its session (and any saved copy, which this check does not read) and does not log in on a guess. Fix the network (behind a proxy set `HTTPS_PROXY` / `NO_PROXY`; a TLS-inspecting proxy also needs `NODE_EXTRA_CA_CERTS`) or wait, and call again. The login limits and waits are not affected. |
| `SECURE_STORE_UNAVAILABLE: …` | This machine has no usable secret store (no Windows PowerShell 5.1, `/usr/bin/security` or `secret-tool`, or no running Secret Service). Nothing was saved. Use the `AIRTABLE_*` environment variables (on Linux, installing `secret-tool` and starting a Secret Service also works), or, with a daemon already running, run `credentials set` again: it then hands the credentials to that daemon, which keeps them in memory only |
| `SECURE_STORE_FAILED: …` | The OS tool failed, timed out or could not write. The first line says why; try again. `npx airtable-user-mcp credentials status` shows what the store reports |
| `SECURE_STORE_UNREADABLE: …` | The saved copy is damaged or belongs to another user or machine (a copied `credentials.secure`). Run `npx airtable-user-mcp credentials set` to replace it, or `credentials clear` to remove it |
| `SESSION_INVALID: Airtable rejected repeated requests even after re-authentication …` | The dead-session breaker latched after repeated failures. It is no longer permanent: the message ends with `An automatic retry will be attempted after <time>`, when one call is let through as a probe (cooldown 5 min, doubling per failed probe up to 30 min). The message says how to re-authenticate in your mode, and `manage_daemon` `action="doctor"` shows why |
| `BYO_CREDENTIALS_EXPIRED: cookie no longer valid …` | Airtable stopped accepting the saved cookie. Save a fresh one with `npx airtable-user-mcp credentials set --mode byo` (or paste it in the extension, or set `AIRTABLE_COOKIE`) |
| A tool call fails for an authentication or daemon reason and you are not sure which | Call `manage_daemon` with `action="doctor"` first: it checks the lockfile, the daemon, the file a daemon starts from, versions, the stop marker, configuration, credentials and the session, and gives each a status and a fix |
| `the shared daemon is unavailable (…)` | The proxy could not reach or start a daemon, and the text names the cause (`daemon-spawn.log` has the daemon's own output). When a daemon vanishes under an attached client, the proxy waits up to five seconds for another process, normally the editor, to bring a restarting daemon back before it starts one itself (a stop on record is refused at once, and `manage_daemon` `start` / `restart`, where the profile allows it, does not wait). A daemon that is shutting down refuses new calls with HTTP 503 `daemon_shutting_down` and the proxy resends them to the replacement. Restart this MCP server, or call `manage_daemon` with `action="start"` (needs the `daemon` tool category), or run under `AIRTABLE_NO_DAEMON=1` to bypass the daemon entirely |
| `the shared daemon went away while "<tool>" was running, so it may or may not have completed` (also `the connection to the daemon dropped while <tool> was running …`) | The daemon stopped, restarted or crashed while that call was running. The call is deliberately **not** run again for you, because a write (`create_records`, `update_records`, a sync apply) could be applied twice. Check the result first (read the records or the schema), then retry only what is missing. The connection is restored for the next call; if the text says it could not be restored, it also says why |
| The editor warns `The shared Airtable MCP daemon was started by another app and is not using this editor's settings: authMode=… (this editor: …)` | A client other than the editor started the daemon, and a daemon runs under the environment of the process that started it, so the editor's auth mode / HTTP client settings and the credentials it pushes do not apply. Press **Restart daemon** in the warning, or Restart in the dashboard; the editor never restarts it on its own. Shown once per daemon, and not at all when `airtableFormula.mcp.useDaemon` is off |
| Login window never loads | Check network / firewall, then `doctor` |
| Browser download fails on Windows | Run PowerShell as Admin once, then retry `install-browser` |
| Tools don't appear after config change | Fully quit and reopen Claude Desktop (not just the window) |
| `command not found: npx` | Install Node.js from [nodejs.org](https://nodejs.org) |

Run `npx -y airtable-user-mcp doctor` at any time for a full diagnostic.

### Browser Choice

If you already have Chrome, Edge, or a system Chromium and want to skip the 170 MB download:

```bash
# point the server at an existing Chromium-family browser
export AIRTABLE_BROWSER_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"   # macOS
# or on Windows (PowerShell):
$env:AIRTABLE_BROWSER_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"
```

### Useful environment variables

| Variable | Purpose |
|:--|:--|
| `AIRTABLE_USER_MCP_HOME` | Override config dir (default: `~/.airtable-user-mcp`) |
| `AIRTABLE_NO_BROWSER` | Skip Patchright entirely — uses cached cookies only (CI/headless) |
| `AIRTABLE_HEADLESS_ONLY` | Run the browser without a visible window |
| `AIRTABLE_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` |
| `AIRTABLE_NO_DAEMON` | Skip daemon; run in-process stdio directly (backwards-compatible mode). Also prevents the automatic daemon start and opts a standalone client out of attaching to another app's daemon — see [Sharing one daemon across clients](#sharing-one-daemon-across-clients) |
| `AIRTABLE_SESSION_CACHE` | `direct-login` only; ignored in the other modes. Whether the server saves the login session and reuses it in a new process: `off` (unset, default), `secret-store` (also `on`, `1`, `true`, `yes`) or `file`. Any other value counts as `off`. See [Keeping the session across restarts](#keeping-the-session-across-restarts-opt-in) |
| `AIRTABLE_BROWSER_IDLE_PARK_MS` | Idle time in **milliseconds** before the browser is parked to reclaim its ~300–600 MB. Default 30 minutes. Only an explicit, well-formed `0` disables parking; anything unparseable (`30m`, `1_800_000`) falls back to the default rather than switching parking off |

---

## Installation

### Via npx (recommended)

Already covered above — the `claude mcp add` command or the `mcpServers` JSON entry both use `npx -y airtable-user-mcp@latest` under the hood.

### Via VS Code / Windsurf / Cursor

Install the [Airtable Formula](https://marketplace.visualstudio.com/items?itemName=Nskha.airtable-formula) extension — it bundles this server and registers it automatically across all your IDEs. Login and status live in a visual dashboard.

### Global install

```bash
npm install -g airtable-user-mcp
airtable-user-mcp login
```

Then reference the binary directly in any MCP config:

```json
{ "mcpServers": { "airtable": { "command": "airtable-user-mcp" } } }
```

### From source

```json
{
  "mcpServers": {
    "airtable": {
      "command": "node",
      "args": ["/path/to/airtable-user-mcp/src/index.js"]
    }
  }
}
```

---

## All CLI commands

```
npx airtable-user-mcp                  Start MCP server (stdio)   ← what your Claude client runs
npx airtable-user-mcp login            Log in to Airtable via browser
npx airtable-user-mcp logout           Clear saved session and saved credentials
npx airtable-user-mcp credentials set [--mode direct-login|byo] [--stdin-json]
                                       Save credentials in the OS secret store (typed at a hidden prompt)
npx airtable-user-mcp credentials status [--json]
                                       Show what is saved, where, and what the daemon holds (no values)
npx airtable-user-mcp credentials clear
                                       Remove the saved credentials (and tell a running daemon)
npx airtable-user-mcp status           Show what's on disk (makes no session claim)
npx airtable-user-mcp doctor           Run diagnostics + probe whether you're signed in
npx airtable-user-mcp install-browser  Download Chromium (~170 MB)
npx airtable-user-mcp --version        Print version
npx airtable-user-mcp --help           Show this help
npx airtable-user-mcp daemon start     Start the shared background daemon
npx airtable-user-mcp daemon stop      Stop the running daemon
npx airtable-user-mcp daemon status    Show daemon status and port (JSON)
```

`daemon stop` also leaves `~/.airtable-user-mcp/daemon.stopped`, which tells every stdio client that this stop was
deliberate so none of them starts a new daemon; `daemon start` (or `manage_daemon` `action=start`, in a profile with the `daemon` category) removes it.

---

## Tools (73 + `manage_tools`)

73 tools are gated by the active [tool profile](#coverage-map) (`read-only` / `safe-write` / `full` / `custom`) and grouped by category below. `manage_tools` — list profiles, switch the active profile, toggle individual tools/categories — is a meta-tool always available regardless of profile, so a connected client's `tools/list` returns 74 tools total under the default `full` profile; its `list_profiles`, `switch_profile` and `get_tool_status` replies carry a `countNote` saying that the counts leave `manage_tools` out. In a profile without the `daemon` category, `tools/list` also returns `manage_daemon`, restricted to `action=status` and `action=doctor`; the counts here are counts of category-enabled tools and do not change.

### Schema Read (10)

| Tool | Description |
|:-----|:------------|
| `get_base_schema` | Full schema of all tables, fields, and views in a base |
| `list_tables` | List all tables in a base with IDs and names |
| `get_table_schema` | Full schema for a single table |
| `list_fields` | All fields in a table with id, name, and type (lightweight); pass `includeOptions: true` for full typeOptions |
| `list_views` | All views in a table with IDs, names, and types. A Gantt view is listed with type `block`. |
| `get_view` | Read a single view's full state — filters, sorts, grouping, visibility, description |
| `validate_formula` | Validate a formula expression before applying. Returns validity and result type; when Airtable says a formula is invalid it gives no reason, so the reply adds `diagnostics` (offline linter, up to 10), `unknownFields` (`{Field}` references that match no field of the table) and Airtable's own `details` when it sends a small one |
| `lint_airtable_code` | Offline static check of a formula, Scripting-extension script or automation script — 1-based line/column diagnostics, no base, login or browser needed |
| `list_view_sections` | List sidebar sections for a table with their view membership |
| `list_record_templates` | List record templates (saved row scaffolds) for a table, read fresh on every call. Each entry: `id`, `name`, `description`, `createdTime`, `cellObjectsByColumnId`, `visibleColumnIds` |

### Local File Write (2)

These tools read from Airtable but write to caller-chosen paths, so they are included in
`safe-write` and `full`, not `read-only`.

| Tool | Description |
|:-----|:------------|
| `download_formula_field` | Download a formula field to a local `.formula` file with an `AT:` metadata header — field refs resolved to real `{Field Name}` syntax. Pass `outputPath` to save; omit to read inline. |
| `download_base_formulas` | Download **all** formula fields in a base to `.formula` files, organised into per-table subfolders — field refs resolved to real `{Field Name}` syntax. Each file includes the `AT:` header for one-click upload. |

### Record Read (1)

Reads resolved record data via Airtable's internal readQueries endpoint — bypasses the REST API
`filterByFormula` limitation that silently fails on lookup and rollup fields.

| Tool | Description |
|:-----|:------------|
| `query_records` | Fetch up to 1 000 records from a view with all field values **already resolved** (lookup fields return the linked record's display string, not a raw ID). Pass `search` for case-insensitive substring matching across every field value including lookups, rollups, formula fields, and multi-select arrays. Increase `limit` (max 1 000) to widen the search window. |

#### Why `query_records` instead of the Official MCP's record search

```
// ❌ REST API filterByFormula — silently fails for lookup fields
//    FIND() operates on the raw cell value, not the resolved display string
filterByFormula: "FIND('John Smith', {Name Lookup})"   // returns 0 results

// ✅ query_records.search — works on all field types
{ "search": "john smith", "limit": 500 }   // matches any field containing "john smith"
```

### Record Write (4)

| Tool | Description |
|:-----|:------------|
| `duplicate_records` | Duplicate one or more existing records within the same table, with the request Airtable's own "Duplicate record" sends: Airtable copies the record (every field it copies in its UI, attachments included), one request per record. Pass `viewId` (the view the copies are added to) and a `sourceRowIds` array. The reply is `{ duplicated: [{ sourceRowId, newRowId }], failed, skippedAttachments? }` (before version 2.7.4 `duplicated` was `true`, with `count` and `rowIds`). A `failed` entry is `{ sourceRowId, error, possiblyCreatedRowId? }`: `possiblyCreatedRowId` marks a request that got no definite answer (no answer, or a status of 500 or above), so that row may exist. `skippedAttachments` lists, per record, the attachments Airtable did not copy. The copy is added where a new record lands: the request leaves out the position in the view and the select cell that Airtable's web app also sends, and this has not been tried against Airtable. |
| `create_records` | Create one or more records in a table. Each item supplies `cellValuesByColumnId` (computed fields are read-only and must be omitted). Cells are checked against the table schema when it can be read, before sending (a select takes a choice id or an exact choice name, a multiple-select an array of those; the schema is read fresh once per call before a row is refused for an unknown field or choice). Returns created record IDs; a failing row is reported, not fatal. A row Airtable refused wrote nothing; a failed entry with `mayExist: true` (its request got no answer, or Airtable answered with a status of 500 or above) carries the `rowId` that was sent, and that row may exist. |
| `update_records` | Update primitive / single-select cells of existing records via `cellValuesByColumnId`. Cells are checked before sending: a select takes a choice id or an exact choice name; unknown or computed fields and bad dates are refused. Multiple-select, attachment, linked-record and multiple-collaborator cells cannot be changed here and are refused up front (`create_records` sets multiple-select on a new record; `upload_attachment` adds files); a single collaborator cell (one user id) is written. Per-row isolation; when a row fails part-way, the failed entry lists `writtenColumnIds`, `failedColumnId` and `notAttemptedColumnIds`, and `failedCellMayHaveBeenWritten: true` when the failing request got no answer or a status of 500 or above. |
| `upload_attachment` | Upload attachments into an attachment cell by URL — Airtable's servers fetch each URL directly (bytes are never proxied through this server). The only way to set `multipleAttachments` fields; `update_records` cannot. Appends to the cell (calling twice adds two). |

Date fields: send `YYYY-MM-DD` or an ISO 8601 timestamp with `Z` or an offset; a bare date is written as midnight UTC.

### Record Destructive (1)

| Tool | Description |
|:-----|:------------|
| `delete_records` | Delete one or more records from a table in a single batch call. The returned deleted count equals `rowIds.length` (optimistic) — already-deleted rows are silently skipped by the server. |

### Table Management (3)

| Tool | Description |
|:-----|:------------|
| `create_table` | Create a new table with default fields |
| `rename_table` | Rename a table |
| `delete_table` | Delete a table (requires `expectedName` safety guard) |

### Field Management (9)

| Tool | Description |
|:-----|:------------|
| `create_field` | Create a field — auto-maps `url` / `email` / `phone` / `dateTime` aliases, plus formula, rollup, lookup, count. `dateFormat` takes `Local` / `Friendly` / `ISO` / `US` / `European` in any case (`US` and `European` are unverified); a `rating` needs no options. The reply keeps `type` and adds `storedType` (Airtable's internal name) when it differs |
| `create_formula_field` | Create a formula field (shorthand) |
| `update_formula_field` | Update the formula text of an existing field |
| `update_field_config` | Update the configuration of any field, computed or not. `dateFormat` is accepted in any case (`iso` is sent as `ISO`). |
| `rename_field` | Rename a field with pre-validation |
| `delete_field` | Delete with safety guards. When other objects depend on the field nothing is deleted and the reply is a short refusal naming the dependents (`dependents`, `dependentCount`, `hint`); the raw dependency graph is returned only with `debug` |
| `delete_fields` | Bulk-delete multiple fields in 1–2 API calls (more when a table batch is refused and is retried field by field). Takes a `fields` array of `{fieldId, expectedName}` pairs; validates names before deleting. Without `force`, only the fields that really have dependents are refused, each with its own `dependents` (at most 5 per field, listed for the first 20 refused fields only; `dependentCount` and a one-line `error` are always there); `force: true` overrides dependency blocks. Optional `checkpointFile` is rewritten after each field that is deleted (or fails for another reason) one by one and once when the call ends; fields refused for their dependents, and a table batch deleted in one request, are recorded when the call ends. Interrupted runs can resume from `remaining`. |
| `duplicate_field` | Clone a field, optionally copying cell values |
| `update_field_description` | Set or update a field's description text |

### View Configuration (20)

| Tool | Description |
|:-----|:------------|
| `create_view` | Create grid, form, kanban, calendar, gallery, timeline, list (`levels`) or `gantt` view. A Gantt view is created and Airtable stores it as type `block` (what `list_views` shows), but this tool cannot configure it: choose its start and end date fields in Airtable |
| `duplicate_view` | Clone a view with all configuration |
| `rename_view` | Rename a view |
| `delete_view` | Delete a view (cannot delete last view) |
| `update_view_description` | Set or clear a view's description |
| `update_view_filters` | Set or append filter conditions (AND/OR, nested groups, `isEmpty`/`isNotEmpty` auto-normalized for text/formula(text)/lookup/rollup) |
| `reorder_view_fields` | Change column order — accepts a partial map and merges with current order. A position counts all columns of the view (visible and hidden); the primary field is 0 and cannot be moved, 1 is the first position after it |
| `show_or_hide_view_columns` | Toggle visibility for an explicit list of columns |
| `apply_view_sorts` | Set or clear sort conditions |
| `update_view_group_levels` | Set or clear grouping. For Kanban views, "stack by" is implemented as a single group level |
| `update_view_row_height` | Change row height (small / medium / large / xlarge). Taller rows are how cell text wraps on a grid view (grid views have no cell-wrap setting). |
| `set_view_columns` | One-shot: hide all + show a curated list in left-to-right order + optional frozen-column count |
| `show_or_hide_all_columns` | Bulk hide-all / show-all primitive |
| `move_visible_columns` | Move column(s) to a target index in the visible-only ordering |
| `move_overall_columns` | Move column(s) to a target index in the overall (visible + hidden) ordering |
| `update_frozen_column_count` | Set the frozen-column divider position |
| `set_view_cover` | Set or clear cover-image field and `fit` vs `crop` (Kanban + Gallery) |
| `set_view_color_config` | Apply a color config (currently `selectColumn` type — cards colored by a single-select field's choice colors) |
| `set_view_cell_wrap` | `shouldWrapCellValues` (true to wrap, false to truncate) is the cell-wrap setting. `shouldWrapCellValues` does not exist on grid views (refused before any request), was refused by Airtable on a gallery view in one test (2026-12-11), and was recorded working on a kanban or gallery view in April 2026; which view types accept it is not known. Grid views have no cell-wrap setting: cell text wraps there when rows are taller (`update_view_row_height`). `shouldAutoWrapHeaders` wraps the header row (recorded on a grid view; this server has not sent it to Airtable yet). At least one of the two is required. With both parameters on a grid view, the header setting is applied, the cell-wrap request is not sent and the reply says so; on another view, when the second request fails, the error says which setting was applied and which was not. |
| `set_calendar_date_columns` | Set Calendar `dateColumnRanges` (single-date or range; multiple overlays supported) |

### Sidebar Sections (4)

| Tool | Description |
|:-----|:------------|
| `create_view_section` | Create a new sidebar section in a table |
| `rename_view_section` | Rename a sidebar section |
| `move_view_to_section` | Move view INTO a section, OUT to ungrouped (`targetSectionId` omitted or `null`), reorder within a section, or reorder sections among each other. At the top level the server assumes sections come first (Airtable refused index 0 and accepted index 2; the rule itself was never recorded), so a top-level move of a view refused at an index below the number of sections is retried once at the number of sections |
| `delete_view_section` | Destroy a section. Contained views are auto-promoted to ungrouped at the section's former position |

### Record Templates (8)

Saved row scaffolds Airtable surfaces under "+ Add record" and the row-create extension. Cell values can be static, linked rows, or references to other templates.

| Tool | Description |
|:-----|:------------|
| `create_record_template` | Create a new record template (client-side `rtp...` ID) |
| `rename_record_template` | Rename a template |
| `update_record_template_description` | Set or clear a template's description |
| `set_record_template_cell` | Set a cell value — `static` (text/number/select), `linkedRows`, or `linkedTemplates` |
| `set_record_template_visible_columns` | Choose which columns the template surfaces in its UI |
| `duplicate_record_template` | Clone an existing template |
| `apply_record_template` | Apply a template to create a new record using its cell defaults. Airtable does not return the new record's id; find it with `query_records` |
| `delete_record_template` | Delete a template |

### Form Metadata (2 — legacy form views only)

| Tool | Description |
|:-----|:------------|
| `set_form_metadata` | Bundled tool for `description`, `afterSubmitMessage`, `redirectUrl`, `refreshAfterSubmit`, `shouldAllowRequestCopyOfResponse`, `shouldAttributeResponses`, `isAirtableBrandingRemoved` |
| `set_form_submission_notification` | Per-user email-on-submit toggle |

### Extension Management (7)

| Tool | Description |
|:-----|:------------|
| `create_extension` | Register a new extension/block in a base |
| `create_extension_dashboard` | Create a new dashboard page |
| `install_extension` | Install an extension onto a dashboard page |
| `update_extension_state` | Enable or disable an installed extension |
| `rename_extension` | Rename an installed extension |
| `duplicate_extension` | Clone an installed extension |
| `remove_extension` | Remove an extension from a dashboard |

### Base Sync (1)

| Tool | Description |
|:-----|:------------|
| `sync_base` | Copy a base's schema, views, and records to another base. `mode=plan`/`diff`/`status` are read-only; `mode=apply` mutates the destination and, with `policy=mirror` plus the confirmation flags, can delete tables, fields, views, sections and records; `mode=reconcile` updates local mapping state. `mode=apply` and `mode=reconcile` refuse the same base as source and destination (`SAME_BASE`). `mode=diff` compares two bases and classifies every difference as **drift** (sync enforces), **best-effort** (sync applies, not guaranteed), or **not-synced** (view sections). Returns a token-budgeted digest (verdicts + class counts + driftSample); drill in with `detail="<table>"`. Verdicts: `identical` or `converged`. `mode=plan` snapshots both bases and produces a curatable **changeset** — each action has a stable `changeId` (`<op>\|<table>\|<target>`), a `class`, and an `apply:true` flag. New `direction` param (`to-dest` default \| `to-source`) selects which base is written. `mode=apply` executes a saved plan — creates tables, reconciles the primary field, creates scalar/link/computed fields with source→dest reference remapping and formula validation, applies non-destructive field updates, retypes a matched scalar field whose type diverges from source when `confirmRetypes:true` (non-scalar retypes — computed/link/attachment on either side — stay out of scope, reported as `RETYPE_DEFERRED`), syncs collaborative views (idempotent; personal views skipped; orphan views reported), then launches **background** record sync and returns a `jobId` immediately. Accepts a `skip:[changeId]` list (or `apply:false` entries in the changeset) to exclude specific changes; skipped dependencies degrade to UNRESOLVABLE_REF. Record sync: Pass 1 writes scalar + select cells (computed fields never written) and builds a persisted rec→rec id map; Pass 2 writes linked-record cells (unresolved targets reported); then attachments (download→re-upload, deduped by filename+size); then restores record-referencing view filters. Throttling via per-request 429 backoff; resumable (records journal, per-chunk persist); continue-on-failure. `mode=status` polls the background job by planId (running/done/failed + live count). `mode=reconcile` **prunes** dead record-id-map entries (existence-prune) and grows the map via **natural-key re-match** — matches dest↔source records by the `naturalKeys` key field's value, add-only and ambiguity-safe (never overwrites an existing mapping or claims an already-mapped dest row); does not de-duplicate. Schema orphans (dest-only tables/fields/views/sidebar sections) are deleted after `mode=apply`'s field/view sync, gated separately from record deletion. Drift-guarded and resumable via an on-disk journal. **New params:** `policy` (`mirror`\|`overlay`\|`preserve`, default `overlay`) — reconciliation preset: `mirror` deletes dest-only records/fields/views/sections and lets source win conflicts; `overlay` keeps dest-only data and lets source win (default); `preserve` keeps dest-only data and never overwrites dest edits. `policyOverrides` (`{ [tableName]: preset }`) overrides the global preset per table. `confirmDeletions` (boolean) — safety gate for record and field/view/section deletion under `mirror`: without it, deletions are reported as `DELETION_GATED` and nothing is deleted; set `true` to apply. `confirmTableDeletions` (boolean) — separate gate required to drop a whole dest-only table (`confirmDeletions` alone never does). `confirmRetypes` (boolean) — safety gate to retype a matched scalar field; without it the field is kept and reported as `RETYPE_GATED`. `naturalKeys` (`{ [tableName]: fieldName }`) — match dest↔source records by a stable key field's value instead of only by row-creation identity; use a field that never changes across bases (name, email, an injected ID) — **not** an `autoNumber`, which renumbers per base. `fieldMappings` (`{ [tableName]: { sourceField: destField } }`) — inject a source field's value (including computed sources like `autoNumber`) into a different writable scalar dest field; validated pre-flight with fail-fast abort on error (`FIELD_MAP_INVALID`); `mode=plan`/`mode=diff` run as dry-check and return `fieldMappingErrors`. Example: `{ "Games": { "Code": "InjectID" } }` injects a source autoNumber into a dest text field so a dest formula can reconstruct original identity. |

**Typical diff → curate → apply workflow:**
1. `mode=diff` — compare bases, review the digest. Verdict `converged` means no drift; `identical` means nothing to do.
2. `mode=plan` — generate the full changeset. Edit `apply:false` on any `changeId` entries you want to skip, or collect their IDs. When `direction=to-source`, the plan is persisted under the swapped base pair, so applying it requires calling `mode=apply` with `sourceAppId` and `destAppId` swapped accordingly.
3. `mode=apply skip=[...]` — execute the plan minus excluded changes.

### Daemon Control (1)

Administers this server's own process — no Airtable API surface. The `daemon` category gates the control actions (`start`, `restart`, `stop`, `tunnel_enable`, `tunnel_disable`, `token_rotate`): it is on only in the `full` profile and defaults to **off** for existing `custom` profiles. `action=status` and `action=doctor` are read-only and work in every profile, `read-only` and `safe-write` included; there the tool is listed with only those two actions, and any other action is refused with a message that says so.

| Tool | Description |
|:-----|:------------|
| `manage_daemon` | Inspect and control the MCP daemon this server runs in. `action=status` is read-only (it never launches a browser or rewrites the lockfile) and is the first thing to check when tools start failing: daemon running / am-I-the-holder, transport, port, uptime, version and build provenance, tunnel URL, plus the live session state — `sessionDead`, the last circuit-breaker trip **including Airtable's own response body** (a bare `403` hides whether it was permission, CSRF or rate limiting), and the browser/auth busy queue, and in `direct-login` mode the login guard's state (`session.login`) and when a latched breaker retries (`session.breakerRetryAt`). In `direct-login` mode it also reports `session.sessionCache`: whether the opt-in saved login session is on (`mode`), whether this process runs on a saved session or saved one after its login (`state`: `off`, `none`, `restored`, `saved` or `not-saved`, with a `reason` code for the last), where a saved session is kept (`backend`) and when it was saved (`savedAt`), with a one-sentence `note`; it holds no value, path or e-mail. In `byo` and `direct-login` mode it also reports where the credentials come from (`session.credentials`: `memory`, `environment`, `secret-store`, `plaintext-file`, `none` or `unknown`, with `memoryOnly` when the daemon holds the only copy in memory; never a value, a path or an account id). `action=doctor` is the interpreted version: one call runs eight checks (`lockfile`, `daemon`, `spawn-entry`, `version`, `stop-sentinel`, `config`, `credentials`, `session`), each answered `pass` / `warn` / `fail` / `skip` with what to do about it, chosen by cause (a network problem says to check the proxy and certificates, not to re-enter credentials). The summary says `All checks passed.` only when every check passed; otherwise it names the problems, the warnings and `Not tested: …`. It is read-only and sends nothing to Airtable unless you pass `probe: true`, which tests the login for real (in browser mode that can open a browser; without `probe` a browser profile that merely exists is a warning, because it exists after any browser launch). In `direct-login` mode it also reports the persisted login limit (and, in the `session` check, whether this process runs on a saved session or could not save one), and a plaintext credentials file counts only if it parses and is complete. With `AIRTABLE_NO_DAEMON` set, the daemon-related checks are skipped by configuration. Control actions (they need the `daemon` category): `start` (idempotent — reuses a healthy daemon rather than starting a second one), `restart`, `stop`, `tunnel_enable`, `tunnel_disable`, `token_rotate`. `stop`/`restart` answer first and exit afterwards, so the call returns normally; `stop` writes `~/.airtable-user-mcp/daemon.stopped` so the VS Code extension does not silently respawn what you just stopped. `token_rotate` and `tunnel_*` are loopback-only and are refused for callers arriving over the tunnel; `status` is answered for them with host-identifying fields blanked. The bearer token is never returned to anyone. Interactive tunnel setup (`cloudflared login`, creating a named tunnel) is deliberately **not** here — use `daemon setup-tunnel named` on the CLI or the VS Code dashboard. |

---

## Usage Examples

### Inspect a base schema

```
Tool: list_tables
Args: { "appId": "appXXXXXXXXXXXXXX" }
```

### Create and validate a formula

```
Tool: validate_formula
Args: { "appId": "appXXX", "tableId": "tblXXX", "formulaText": "IF({Price}>0,{Price}*{Qty},0)" }

Tool: create_formula_field
Args: { "appId": "appXXX", "tableId": "tblXXX", "name": "Total", "formulaText": "IF({Price}>0,{Price}*{Qty},0)" }
```

### Search records (including lookup fields)

```
Tool: query_records
Args: {
  "appId": "appXXXXXXXXXXXXXX",
  "tableId": "tblXXX",
  "viewId": "viwXXX",
  "search": "john smith",
  "limit": 500
}
```

Returns every record in the view where any field value contains "john smith" — including fields
whose value comes from a lookup, rollup, or formula. The Official Airtable MCP's `filterByFormula`
with `FIND()` or `SEARCH()` silently fails on lookup fields; `query_records` does not.

### Configure view filters

```
Tool: update_view_filters
Args: {
  "appId": "appXXX",
  "viewId": "viwXXX",
  "filters": {
    "filterSet": [
      { "columnId": "fldXXX", "operator": "isNotEmpty" }
    ],
    "conjunction": "and"
  }
}
```

---

## Safety

- **Destructive operations** (`delete_table`, `delete_field`, `delete_fields`, `delete_view`, `remove_extension`) include built-in safety guards
- `delete_table`, `delete_field`, and each entry in `delete_fields` all require an `expectedName` that must match the current field name exactly — prevents accidentally deleting the wrong object after a rename
- `delete_field` checks for downstream dependencies first; when there are any it deletes nothing and returns a short refusal (`reason`, `dependents`, `dependentCount`, `hint`; when Airtable sends no list of dependents, `dependents` come from the field's dependency edges and `edgeCounts` counts them per type); set `force: true` to delete anyway
- `delete_fields` is the preferred tool for bulk deletion (dozens to hundreds of fields). It uses Airtable's native batch endpoint, so N fields from the same table cost 1–2 API calls instead of N×3 (more when a batch is refused and is retried field by field). Without `force` a field with downstream dependencies is refused on its own (the others in the call are still deleted); set `force: true` to delete even those.
- Formula validation is available and recommended before creating/updating formulas
- All tools accept `debug: true` for raw response inspection

---

## ID Format Reference

| Entity | Prefix | Example |
|:-------|:-------|:--------|
| Base / App | `app` | `appXXXXXXXXXXXXXX` |
| Table | `tbl` | `tblXXXXXXXXXXXXXX` |
| Field | `fld` | `fldXXXXXXXXXXXXXX` |
| View | `viw` | `viwXXXXXXXXXXXXXX` |
| Block | `blk` | `blkXXXXXXXXXXXXXX` |
| Block Installation | `bli` | `bliXXXXXXXXXXXXXX` |
| Dashboard Page | `bip` | `bipXXXXXXXXXXXXXX` |

---

## Transport Modes

`airtable-user-mcp` supports three transport modes. The default behaviour is automatic — MCP clients
do not need to change their configuration whether or not a daemon is already running.

| Mode | How to use | When to use |
|:-----|:-----------|:------------|
| **stdio standalone** | `AIRTABLE_NO_DAEMON=1 npx airtable-user-mcp@latest` | Backwards-compatible; one process per client; no daemon |
| **stdio-proxy** | `npx airtable-user-mcp@latest` (default; starts the daemon if none is running, unless `AIRTABLE_NO_DAEMON=1` or the daemon was stopped on purpose) | Transparent; stdin/stdout bridged to the daemon, reconnecting if it restarts |
| **HTTP (daemon direct)** | `http://127.0.0.1:{port}/mcp` with `Authorization: Bearer {token}` | VS Code extension and other HTTP-capable clients |

The daemon stores its port and bearer token in `~/.airtable-user-mcp/daemon.lock`.

Clients that cannot send an `Authorization` header — e.g. claude.ai custom connectors, which
only support OAuth or no-auth — can pass the token in the URL instead:
`https://<tunnel-host>/mcp?token={token}`. The URL then IS the secret: share it only with the
client, and rotate via `manage_daemon action=token_rotate` if it leaks (that action needs the `daemon` tool category; see Daemon Control below).

## Protocol

| | |
|:--|:--|
| **Transport** | stdio + HTTP (StreamableHTTPServerTransport) |
| **MCP Version** | 2025-11-25 |
| **SDK** | `@modelcontextprotocol/sdk` v1.27.1 |

---

## Find Us

| Registry | Link |
|:---------|:-----|
| **npm** | [`airtable-user-mcp`](https://www.npmjs.com/package/airtable-user-mcp) |
| **VS Code Marketplace** | [`Nskha.airtable-formula`](https://marketplace.visualstudio.com/items?itemName=Nskha.airtable-formula) |
| **GitHub** | [`Automations-Project/VSCode-Airtable-Formula`](https://github.com/Automations-Project/VSCode-Airtable-Formula) |
| **MCP Registry** | [`io.github.automations-project/airtable-user-mcp`](https://registry.modelcontextprotocol.io) |
| **Glama** | [glama.ai/mcp/servers](https://glama.ai/mcp/servers/Automations-Project/VSCode-Airtable-Formula) |
| **PulseMCP** | [pulsemcp.com](https://www.pulsemcp.com/servers/automations-project-airtable-user) |
| **MCP.so** | [mcp.so](https://mcp.so/client/airtable-user-mcp/Automations-Project) |

---

## Related

- [**Official Airtable MCP**](https://support.airtable.com/docs/using-the-airtable-mcp-server) — Airtable's first-party remote server for records over HTTP; this add-on runs alongside it
- [**Airtable Formula** VS Code Extension](https://github.com/Automations-Project/VSCode-Airtable-Formula) — Dashboard, formula editor, MCP installer, and the AI skill (one folder for every AI client)
- [Model Context Protocol](https://modelcontextprotocol.io) — The open standard for AI tool integration

## Support This Project

This project is built and maintained with the help of AI coding tools. If you find it useful and want to support continued development (new tools, updates, bug fixes), you can contribute by gifting **Claude Code credits** — the primary tool used to build this project.

Interested? [Open an issue](https://github.com/Automations-Project/VSCode-Airtable-Formula/issues/new) or reach out to discuss feature requests and sponsorship.

## License

[MIT](https://github.com/Automations-Project/VSCode-Airtable-Formula/blob/main/LICENSE)
