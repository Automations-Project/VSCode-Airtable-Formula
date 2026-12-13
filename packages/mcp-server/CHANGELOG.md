# Changelog

## [Unreleased]

### Added — an opt-in cache of the login session for `direct-login` (2026-12-13)

In `direct-login` mode every new server process logged in to Airtable again (an upgrade, a kill or a reboot is one
login each), and Airtable's bot protection can challenge a machine that logs in often. **`AIRTABLE_SESSION_CACHE`**
makes the server save the session after a login. A new process reuses the saved session when it can: the server must
still be given the credentials (their e-mail is what the session is bound to), the secret store must be readable, and
Airtable must still accept it. Otherwise it logs in as before. **It is off by default**: with it unset (or `off`) the
server's operation (login, calls, `status`) stores, reads and starts nothing for it, and nothing about logging in
changes. A daemon with the switch off checks at its start whether a session saved earlier is there and removes it, and
`credentials clear` / `logout` remove it whatever the switch says. Only `direct-login` uses it; the other modes ignore it.

- **Values.** `secret-store` (also `on`, `1`, `true`, `yes`): the operating system's secret store only (Windows DPAPI,
  macOS Keychain, Linux Secret Service); on a machine without one nothing is saved, and one stderr line says so.
  `file`: the secret store when the machine has one, and only when it has none, the private file
  `session-cache.json` in the config directory, created with mode 0600 (Windows has no mode bits: the folder's
  permissions apply). A store that exists but fails (a locked keyring) never falls back to the file: nothing is saved, and
  `status` shows the reason code. In the file the session is stored unencrypted: keep `~/.airtable-user-mcp` out of
  backups, cloud sync and dotfile repositories. Any other value counts as `off`.
- **What is reused.** A saved session is used only when the switch allows its backend, it was created with the same
  e-mail as the credentials this process would log in with, and one request to Airtable's JSON API (`getUserProperties`,
  repeated once after an HTTP 403) answered 2xx. A session of another account, or one Airtable refuses (a 401, a
  repeated 403, or any other 4xx except 408 and 429), is deleted and the server logs in. If that request gets no usable
  answer (no network, a timeout, a rate limit, a server error, a redirect), the call fails with `SESSION_INVALID`, the
  saved session is kept and no login is attempted; the text says that turning `AIRTABLE_SESSION_CACHE` off and
  restarting the daemon removes the saved session. The check never changes the credentials a running call uses, and a
  health check that gets no answer or a throttle (only a 401 or 403 counts as a refusal) does not throw a good saved
  session away. `status` shows `restored` only when a saved session replaced what the process ran on. Reusing a saved
  session is not a login: the login guard is not consulted for it. The text of the unchecked-session error carries no
  response body: for an HTTP answer only its status; for no answer the transport's error text, with the Cookie header,
  every cookie value of 8 characters or more, the csrf token and the e-mail (any case, also with `@` written `%40`)
  replaced before the text is cut to length.
- **What it does not change.** The login limits (five failed password submissions per rolling hour, the cooldowns and the
  challenge wait in `login-guard.json`) are unchanged. Every login still goes through the hourly limit and any wait; a
  saved session that Airtable still accepts keeps working during a wait, because using it is not a login. The saved
  session is a cookie that gives access to the account until Airtable ends it, and any program running as the user can
  read it, in the secret store as well as in the file. Removing the saved copy deletes it from this machine only; it
  does not end the session at Airtable. There is no expiry kept locally: Airtable's answer to the check decides.
- **What removes it.** `credentials clear`, `logout` and the daemon's `clear` push remove it whatever the switch says. A
  daemon that does not use the cache (switch off, or an auth mode other than `direct-login`) removes a saved session
  when it starts; a server with no daemon does not, so run `credentials clear` or `logout` after turning the switch off.
  `manage_daemon` `status` says so (a note) when it finds a saved session while the cache is off. A `clear` push that
  reaches the daemon also abandons a login or restore that is in flight (nothing of it is saved; a copy saved a moment
  earlier is deleted); a normal credential push does not. When removing the plaintext file fails, that failure is the
  one reported, also on a machine with no secret store.
  The three removal commands call the store's delete whatever the switch says, so on macOS and Linux they can start the
  keychain tool once even for a user who never used the feature; a machine with no secret store stays silent there and
  a store that fails is reported (a code, no value). Leftover `session-cache.json.*.tmp` files of an interrupted save
  (they can hold the session) are removed by the next save when older than a minute and by every removal.
- **The variable must reach the daemon.** The switch is read by the process that starts the daemon. A daemon started by a
  client or shell without `AIRTABLE_SESSION_CACHE` does not use the cache and removes the saved session at its start, so
  set it in the server entry of every MCP client and in any shell command that starts the daemon (it is a switch, not
  a secret; the extension's setting writes it only into the entries the extension itself creates and rewrites when the
  setting changes). A client that attaches to a daemon that is already running does not change that daemon's switch:
  its one-line attach warning names `sessionCache` (when the daemon reports it and runs in `direct-login` mode), and
  the way out is to stop the daemon and start it with the variable set.
- **How the file is read.** The private file is opened without following a symlink and without blocking on a FIFO
  (`O_NOFOLLOW`, `O_NONBLOCK`, `O_NOCTTY`; each left out where the platform has none, as on Windows), and the checks (a regular file;
  on POSIX the user's own, no group or other permission bits, at most 256 KiB) are made on that open descriptor before
  anything is read, so what is checked is what is read.
- **See it.** `manage_daemon` `action="status"` has `session.sessionCache` (null unless the mode is `direct-login`):
  `mode`, `state` (`off`, `none`, `restored`, `saved` or `not-saved`), `reason` (a code, for `not-saved`), `backend` and
  `savedAt` (only when it parses as a date) of the saved session and a one-sentence `note`. It reads this process's memory and one small file; it starts
  no OS tool and holds no value, path or e-mail. `doctor`'s `session` check adds one sentence when this process runs on
  a saved session or could not save one (its status and fix are unchanged). `/daemon/health` has a new field
  `sessionCache`: the mode this daemon parsed from its environment.
- **Not covered.** Two processes that save at the same time can interleave (the last rename wins; a lock file around
  the save is the upgrade). The POSIX owner and permission checks of the file, and the macOS and Linux secret-store
  slot, have been run by CI only. Tested against fakes only; nothing was run against a live Airtable account.

### Fixed — direct-login: a request that got no answer no longer causes a login (2026-12-13)

In `direct-login` mode a request that got no answer from Airtable (a timeout, a network error) used to make the server
log in again, up to three times for one call. Frequent logins are what Airtable's bot protection challenges, and a
request that got no answer says nothing about the session. Now the server checks the session it has with one request
and logs in only when Airtable refuses that session (a 401, a repeated 403 or another 4xx other than 408 and 429); if
the check is accepted the session is kept and the call is retried, and if the check gets no answer either, the call
fails with `SESSION_INVALID: the request got no answer and the session could not be checked (…)`, the session is kept and
no login is attempted. This applies whatever `AIRTABLE_SESSION_CACHE` says: with the cache on, the saved copy is no
longer read after such a request (it is used when a process starts without a session, and after Airtable refuses the
session in use), so a locked keyring no longer turns a lost request into a login. The login limits and waits are not
touched.

### Fixed — the daemon's port search no longer gives up after five browser-blocked ports (2026-12-13)

`listenAvoidingBlockedPorts` retried an automatic port at most five times when the one it got was on the browser-blocked
list. An operating system whose dynamic port range starts low (1024 to 15000 on one development machine) hands ports out
in sequence, and the list holds five consecutive ports (6665 to 6669), so five blocked binds in a row can happen and the
daemon then failed with "could not bind a usable (non-browser-blocked) port". It now tries ten.

### Fixed — a login challenge now outlives a restart, shows in `manage_daemon status`, and its advice fits (2026-12-13)

A user's machine was challenged by Airtable's bot protection on `GET /login` (the "Verify it's you" page, HTTP 403),
with the `fetch` client and again with `AIRTABLE_HTTP_CLIENT=impit`. The first attempt was handled correctly
(`DIRECT_LOGIN_NO_CSRF`, kind `challenged`, a 15 minute wait), and then three things went wrong. All three are fixed and
tested against fakes; nothing was run against a live Airtable account, so the effect on the real challenge page (as
opposed to a challenge page answered by a fake) is not verified.

- **The wait survived only in the memory of one process.** The login guard saved a wait to `login-guard.json` only for
  a failure that had sent the password, and a challenge on `GET /login` has not: after a daemon restart the new process
  asked the challenged address for `/login` again at once. A challenge now saves its wait whether or not the password
  went out, through a new operation of the login budget that moves `notBefore` later and adds **no** timestamp, so the
  hourly count (failed password submissions) is unchanged. The file also keeps one word, `notBeforeKind`
  (`challenged` or `transient`), saying why the wait exists (never a credential, hash or account id; an older file
  without it loads as before). A new process refuses with `LOGIN_BACKOFF` before any request and, for a challenge, says that
  Airtable's bot protection challenged a login attempt from this machine, when the next automatic attempt may be made,
  that nothing was sent now and that restarting the server does not shorten the wait. Nothing clears the wait, and no
  text promises that saving the credentials again lifts it. A transient failure before the password is still kept in
  memory only.
- **`manage_daemon` `action="status"` shows the persisted state** as `session.loginBudget` in `direct-login` mode (null
  in the other modes): `recentFailures`, `exhaustedUntil`, `notBefore` and `notBeforeKind`, read from the file shared by
  every process, so a restarted daemon no longer reports `session.login` as `ok` with no sign of a wait. It is one small
  file read; it starts no OS tool and sends nothing. `doctor`'s `session` check names a challenge in its detail
  (statuses unchanged) and gives the fix below.
- **The advice fits the HTTP client.** The challenge error, the login guard's refusals and `doctor`'s fix now share one
  text: Airtable decides this per network address and client; the server waits before it asks again (the time is in
  `session.loginBudget`); restarting does not shorten the wait. With the `fetch` client the options are
  `AIRTABLE_HTTP_CLIENT=impit`, `AIRTABLE_AUTH_MODE=byo` with the cookie of a signed-in browser (from the editor
  extension, `npx airtable-user-mcp credentials set --mode byo`, or `AIRTABLE_COOKIE` / `AIRTABLE_CSRF` in the
  environment of the process that runs the server) and `AIRTABLE_AUTH_MODE=browser`; with `impit` already in use the
  text says so and offers only the other two. It no longer says "Retry"; it ends by telling the model to report to the
  user. The same text now ends the `DIRECT_LOGIN_CHALLENGED` error (a challenge answering the password request), which
  used to begin "Retry later". `doctor` and the guard name the credentials command without spelling a command line.

### Fixed — tool bugs found by a benchmark of every tool against a live base (2026-12-11)

On 2026-12-11 every tool of 2.7.3 was run against a live Airtable base (the "benchmark"); it found ten bugs and
several misleading messages. Everything below was built from the benchmark's report and from recorded Airtable
traffic and tested against fakes only: nothing in this release's fixes was run against a live Airtable account, and
the "Not verified" list at the end of this section names what that leaves open. No tool was added, removed or renamed, and no tool count or category changed.

- **`update_records` and `create_records` check every cell against the table (when it can be read) before sending it.** A select cell given
  by name (`"B"`) used to reach Airtable, which answered `FIELD_FORBIDDEN` (403) and left the caller guessing. Now a
  select value is accepted as a choice id (`sel…`) or as the exact name of one choice (the server sends the id); a
  name that matches no choice, or two choices, is refused before any request with the list of choices (at most 20
  names). A multiple-select cell in `create_records` takes an array of ids or exact names. An unknown field, a
  computed field and an invalid date are refused the same way, and every problem of a row is reported together.
  `update_records` writes one primitive cell per request and cannot set an array cell, so it now refuses, before
  sending anything, a multiple-select, attachment, linked-record or multiple-collaborator cell with a message that
  says what to use instead (`create_records` for multiple-select on a new record, `upload_attachment` for files);
  `null` still clears such a cell. A single `collaborator` cell is one user id and is written as before. A refused
  row sends nothing and the other rows go on. The check uses the table schema, which is cached for up to 15 seconds:
  before a row is refused for an unknown field or a value that is not a choice, the schema is read fresh once per
  call (not at all when every row passes), so a field or choice added in Airtable a moment ago is accepted. If the
  schema cannot be read at all, the values are sent unchanged. The sync engine does not use this check and sends the
  same requests as before.
- **`update_records` says which cells of a failed row were written.** It writes a row one cell per request, so a
  failure in the middle left the earlier cells written while the row was reported as not updated. A failed entry now
  lists `failedColumnId`, `writtenColumnIds` and `notAttemptedColumnIds`, and the reply `hint` says that some cells
  were written (a row that fails before its first request has only `rowId` and `error`). A failed row of
  `create_records` that Airtable refused still wrote nothing (a row is one request); its description says so.
- **A request with no definite answer is no longer reported as certainly not done.** `create_records` chooses each new
  row's id itself, so when a create request ends in a timeout or a network error (no answer from Airtable), or Airtable
  answers with a status of 500 or above (a 502 or 504 can come back after the write was carried out), the row may
  exist: that failed entry now carries `rowId` (the id that was sent) and `mayExist: true`, and its `error` says the row
  may or may not have been created and should be looked for before the record is created again. `update_records`
  does the same for a cell: when the failing request got no definite answer the failed entry has
  `failedCellMayHaveBeenWritten: true` and its `error` says that cell may be written. An answer below 500 (a 4xx, or
  `FIELD_FORBIDDEN`, which is a 403) is a definite refusal and keeps its old entry. The reply `hint` explains both keys. The sync engine reads only
  `error`, `sourceKey` and `rowId` of these entries and behaves as before; the text of a warning it writes for such a
  row now ends with the added sentence.
- **`duplicate_records` works again, with the request Airtable's own "Duplicate record" sends.** It always failed with
  `pasteCells failed (422) … Invalid data`. A first rebuild on 2026-12-11 read the rows and created copies cell by cell;
  on 2026-12-13 the owner recorded the web app duplicating a record, and the tool now sends exactly that: one
  `row/<new id>/create` per source record, the ordinary row create with one extra key,
  `serverShouldFillInMissingColumnsFromRowWithId` (the source record's id). Airtable itself copies every column the
  request leaves out, attachments included, and its answer lists the attachments it skipped. So there is no read, no
  1000-row limit and no per-column handling any more: the copy is whatever Airtable's own "Duplicate record" copies.
  The web app also sends the copy's position in the view (`afterOverallRowIndex`) and the value of the group's select
  cell; this tool sends neither, so the copy lands where a new record lands (see "Not verified"). The new records are
  created with the given `viewId` as the active view. Reply: `{ duplicated: [{ sourceRowId, newRowId }], failed: [{
  sourceRowId, error, possiblyCreatedRowId? }] }`, plus `skippedAttachments: [{ sourceRowId, newRowId, skipped }]` for a
  record whose attachments Airtable did not copy (at most 20 entries per record; `skippedOmitted` counts the rest).
  **The reply changed:** `duplicated` was `true` and is now the list of `{ sourceRowId, newRowId }`, and the old
  `count` and `rowIds` keys are gone, so anything that read the old reply breaks. A request with no definite answer
  (no answer, or a status of 500 or above) is listed in `failed` with `possiblyCreatedRowId` (the row may exist). What
  Airtable answers for a source id that does not exist was not recorded: whatever error comes back is that record's
  failure (the table is not read first). `createRecords` gained an optional per-row `copyFromRowId` for this, honoured only when the caller passes
  `allowCopyFrom: true` (`duplicate_records` does; a `create_records` row that carries the key is an ordinary row and
  sends no copy request); rows without it send what they always sent, and the sync engine does not use it.
- **`delete_field` gives a short refusal when other objects depend on the field.** The reply used to carry the
  whole dependency graph of the base (about 165 KB in the benchmark) and a summary whose ids were always `null`. It
  is now `{ deleted: false, fieldId, name, reason, dependents, dependentCount, hint }` (at most 50 dependents). When
  Airtable sends no list of dependents, `dependents` are the fields this field's dependency edges point to (an unverified
  reading of the graph) and `edgeCounts` counts all its edges per type. The raw graph is returned only with `debug`. The keys `hasDependencies`, `dependencies` and `message` are gone. `force: true` is unchanged.
- **`delete_fields` refuses only the fields that really have dependents.** Airtable refuses a whole table batch when
  one field in it has dependents, and every field of the batch was then reported as refused. Without `force` the server
  now asks about each field of a refused batch on its own, repeating for the refused ones for as long as a pass deletes
  something (a field whose only dependent was another field of the same call can then be deleted), and reports each
  field that stays refused with its own `dependents`. The reply carries one `hint` about `force`. The reply stays
  small when many fields are refused: at most 5 dependents per field (`dependentsOmitted` says how many more there
  were), a `dependents` list for the first 20 refused fields only (the others carry `dependentCount` and the one-line
  `error` `Field has schema dependencies; force=false`), written
  without indentation past 20 failures, and the `hint` says once how many entries were shortened (100 refused fields
  with 2 dependents each come to about 15 KB; with 8 each, about 19 KB; before this, a reply of that size was not
  bounded). With `checkpointFile`, the file is rewritten after each field that is deleted (or fails for another
  reason) one by one, and once when the call ends; fields refused for their dependents, and a table batch deleted in
  one request, are recorded when the call ends; `remaining` lists the fields not yet settled. A batch with one
  blocked and one free field in the sync engine's schema prune now deletes the free one in the first call.
- **`create_field` and `update_field_config` accept the date formats in any case.** `dateFormat` `iso` was sent as
  typed and rejected; `local`, `friendly`, `iso`, `us` and `european` (any case) are now sent as `Local`, `Friendly`,
  `ISO`, `US` and `European`, for `date` and `dateTime` fields. A `rating` field created with no options (or only
  some) gets `{ max: 5, icon: "star", color: "yellow" }` for the missing keys instead of a 422; `update_field_config`
  does not add defaults, because a partial update would reset icon and colour.
- **The `create_field` reply names the stored type.** It keeps `type` (the type you asked for) and adds `storedType`,
  Airtable's internal name (for example `date` for `dateTime`, `text` for `url`, `select` for `singleSelect`), only
  when it differs. Keep using the public names in later calls.
- **`list_record_templates` lists the templates.** It returned `[]` while templates existed because it read a payload
  that does not contain them. It now reads them from the table's schema, fresh on every call (a template just created,
  renamed or deleted shows at once), and returns `{ id, name, description, createdTime, cellObjectsByColumnId,
  visibleColumnIds }` per template. Cell contents are returned as stored (a collaborator cell holds its user ids).
- **`create_view` creates Gantt views and documents `timeline`.** On 2026-12-11 `gantt` was refused because
  Airtable answers 422 to that name. The owner recorded the web app creating a Gantt view on 2026-12-13: it is the
  ordinary view create with the internal type `block`. `create_view` now sends `type: "gantt"` as `block` (every
  other type as typed, `block` included, which the sync engine may pass) and the reply carries a `note`: the view is
  created, Airtable stores it as type `block` (that is what `list_views` shows), and its start and end date fields have
  to be chosen in Airtable itself. The web app configures a Gantt through a block installation (a
  `blockInstallation/bli…/updateMultipleKvStorePaths` request), and the id of the new view's installation is announced
  only on Airtable's realtime socket, which this server does not read, so this tool cannot set those fields.
  `timeline` rests on one call that worked in the benchmark; `levels` was never recorded.
- **`move_view_to_section` accepts `targetSectionId: null`** (the description already said so; the schema rejected it).
  In the benchmark Airtable refused a move of a view out of a section to top-level index 0 (`FAILED_STATE_CHECK`)
  while index 2 worked. The server assumes that sections come first in the table's top-level order, so a top-level
  move of a view (any view, not only one leaving a section) that is refused with `FAILED_STATE_CHECK` at an index
  from 0 up to the number of sections minus one is retried once at the number of sections; the reply says
  `requestedTargetIndex`, `targetIndex` and why. The ordering is an inference, not a recorded rule (see "Not
  verified"); a negative index is not retried. If the retry request itself gets no definite answer (no answer, or a
  status of 500 or above), the error keeps the first refusal's text and says the view may or may not have been moved to
  the retry's index.
- **`set_view_cell_wrap` is explained and corrected (2026-12-13).** The 403 it got on grid views is not a changed
  request: a grid view has no cell-wrap setting. The web app, recorded on 2026-12-13, sent no
  `updateShouldWrapCellValues` on a grid view; it wraps a grid's text through row height (`update_view_row_height`) and
  its header row through `view/<id>/updateShouldAutoWrapHeaders` with `{ shouldAutoWrapHeaders: true }`. The tool has a
  new optional parameter `shouldAutoWrapHeaders` that sends that request; `shouldWrapCellValues` is now optional, at
  least one of the two is required (otherwise it is refused before any request), and both may be given (cell wrap is
  sent first). `shouldWrapCellValues` alone on a grid view is refused before any request with a sentence that points to
  `update_view_row_height` and `shouldAutoWrapHeaders`; with `shouldAutoWrapHeaders` too, only the header request is sent
  and the reply carries a `note` saying so; when a view's type cannot be read from the cached schema the
  request is sent as before. When one of two requests fails, the error says which setting was applied and which was not
  ("may or may not have been applied" for a request that got no definite answer). For other view types the request is the one recorded in April 2026 and the 403 sentence now
  says what is known: the setting does not exist on grid views, Airtable refused it on a gallery view in a test on
  2026-12-11 (why is not known), and it was recorded working in April 2026 on a kanban or gallery view.
- **`reorder_view_fields` documents its index:** the position counts all columns of the view (visible and hidden), the
  primary field is position 0 and cannot be moved, and 0 is treated as 1.
- **`validate_formula` says more when Airtable says a formula is invalid.** Airtable answers `FAILED_STATE_CHECK` with
  no reason. The reply keeps `valid`, `error` and `message` and now adds, only when there is something to report:
  `diagnostics` (what the bundled offline formula linter finds, the same as `lint_airtable_code`; at most 10),
  `unknownFields` (the `{Field}` references that match no field of the table; at most 20; this reads the table, from
  the cache when it is there) and `details` (when Airtable sends one under 2 KB). A formula can still be invalid for a
  reason none of these shows.
- **`apply_record_template`'s description no longer says it returns the new record.** Airtable's answer carries no id
  of the created record; the reply now says so in a `note` and points to `query_records`.
- **`sync_base` refuses to sync a base onto itself.** `mode=apply` and `mode=reconcile` with `sourceAppId` equal to
  `destAppId` are refused with `SAME_BASE` before any job, lock or request, in the tool and in the engine entry points.
  `mode=plan` and `mode=diff` still accept it (they only read).
- **`manage_tools` explains its totals.** The counts (73) are the tools that profiles can turn on and off; the server
  lists one more, `manage_tools` itself, which is always available. `list_profiles`, `switch_profile` and
  `get_tool_status` now carry a `countNote` saying so. No count changed.

### Known issues (2026-12-11)

- **`set_view_cell_wrap` on gallery views.** Airtable refused it on a gallery view in a test on 2026-12-11, and it was
  recorded working in April 2026 on a kanban or gallery view; which view types accept it today is not known. Grid
  views never had the setting (see above).
- **A Gantt view made by `create_view` has no date fields.** It is created and listed (as type `block`), but this tool
  cannot configure it; the start and end date fields are chosen in Airtable.
- **`update_records` cannot change multiple-select, attachment, linked-record or multiple-collaborator cells.** It now
  says so before sending; `create_records` sets multiple-select on a new record and `upload_attachment` adds files. A
  single collaborator cell (one user id) is written. The sync engine can change such cells on existing records, but no
  tool exposes that.

### Not verified against a live Airtable account (2026-12-11)

Everything above was tested against fakes and recorded traffic. In particular:

- `duplicate_records` sends the recorded web-app request but not all of it: it omits `afterOverallRowIndex` (the
  copy's position in the view) and the one select cell the web app sends (most likely the value of the group the
  record sits in), so where the copy lands, and whether a grouped view needs that cell, was not run. The recording
  also does not show what Airtable answers for a source id that does not exist. That Airtable copies linked-record cells like every other field (and fills the inverse link field of the other table) is expected, and was not checked against Airtable.
- A Gantt view created through `create_view` (type `block`) was never created without the web app's follow-up
  configuration; what Airtable shows for such a view is not known. `shouldAutoWrapHeaders` was recorded from the
  web app on a grid view, but this server has never sent it to Airtable, and whether other view types accept it is not
  known.
- The date format spellings `US` and `European` were never seen in recorded data (`Local`, `Friendly` and `ISO` were).
  The rating defaults (`star`, `yellow`) are the values the benchmark's working call used.
- The `move_view_to_section` retry rests on two benchmark observations (index 0 out of a section was refused with
  `FAILED_STATE_CHECK`, index 2 worked) and on the assumption, read from recorded layouts, that sections come first in
  the top-level order; that rule was never recorded, and the retry applies to any top-level move of a view. If the second
  try also fails, the error carries both texts.
- `create_view` with type `timeline` was accepted in one benchmark call but never recorded; `levels` was never
  recorded.
- Where Airtable puts the dependents in a refused field delete is not recorded: the server reads a `dependents` array
  in the error details if there is one and otherwise lists the columns the field has dependency edges to. Which edge
  types really block a delete is unknown, so a listed field may not be what blocks the delete.
- Whether Airtable gives any reason for an invalid formula beyond `FAILED_STATE_CHECK` is unknown; `details` is passed
  through only if it exists.
- `row/create` was never recorded with a select given by name; the server always sends the choice id.

### Fixed — `credentials set` on a machine with no secret store, and two more senders that refuse redirects (2026-12-11)

- **`credentials set` now gives a running daemon its credentials when the machine has no secret store.** On a
  headless Linux machine without `secret-tool` it exited 1 with "The operating system's secret store is not
  available here" before it looked for a daemon, so the one command meant to hand credentials to a running daemon
  delivered nothing. The notes of 2.7.2 described `credentials set` with a daemon running as delivering to the
  daemon's memory when nothing could be saved: that was true only when the store was available and its write
  failed, not when there was no store at all. Now, with no store: no healthy daemon means the same refusal as
  before (exit 1, nothing asked, nothing sent) plus one sentence saying that a running daemon would be handed the
  credentials; a healthy daemon gets them through `POST /daemon/auth-credentials` with `userInitiated: true` and
  no `persist` and no `clear` key, the store is never written, and the command prints that nothing was saved, that
  the daemon holds them in memory only (a restart through `manage_daemon` carries them over; a stop, a crash or a
  reboot loses them) and the usual note about the login limit, exit 0. A daemon that answers HTTP 400 gives
  its reason and "Nothing was delivered or saved."; any other 4xx gives "The running daemon refused the request
  (HTTP <status>). Nothing was delivered or saved."; a 5xx, no answer within 30 s, a failure after the request was
  sent (a network error, a refused redirect) or a reply that does not confirm gives "The running daemon did not
  confirm that it took the credentials (<cause>): it may or may not hold them now. Nothing was saved.", because
  there the daemon may have taken them. Exit 1 in every failure. In an interactive session one line before the first prompt says where the credentials will go. The path with
  an available store is unchanged.
- **The default daemon request of the CLI (`adminRequest`) and the editor's credential push no longer follow
  redirects.** Node's `fetch` re-sends the body of a 307/308 to its `Location`, and these two requests carry the
  credentials; the restart hand-over already refused redirects in 2.7.2. Every sender of credentials to a daemon
  now does, and a redirect is reported like any failed request (no body, no credential in the message).
- **README:** the "who sets it" cell of the daemon-memory row now matches this; the headless-Linux paragraph says
  that `credentials set` gives a running daemon the credentials with no environment variable, and that the server
  reads exactly `AIRTABLE_EMAIL`, `AIRTABLE_PASSWORD`, `AIRTABLE_TOTP_SECRET` (and `AIRTABLE_COOKIE` /
  `AIRTABLE_CSRF` for `byo`): a variable with any other name is ignored.

### Fixed — a daemon restart no longer loses credentials held in memory (2026-12-11)

- **`manage_daemon action="restart"` now hands the credentials held in the daemon's memory to its replacement.**
  Credentials delivered at runtime (the editor's push, or `credentials set` with a daemon running) live in the
  daemon's memory only, and the replacement a restart spawns is a new process: it inherited the environment and
  re-read the secret store, but nothing carried the memory over. On a machine with no secret store (headless Linux
  without a Secret Service) whose credentials were not in the environment, the next tool call then failed with
  `DIRECT_LOGIN_CREDENTIALS_MISSING` while `status` showed a healthy daemon. Before it stops, the restarting daemon
  now takes a copy of what it holds (only if it is usable for its mode), and once the replacement is healthy it
  sends it over the route the credentials arrived by, `POST /daemon/auth-credentials`, with the replacement's own
  bearer token, to the loopback port in its lockfile. The body carries only `authMode` and the credential fields:
  no `persist` (no secret store is touched), no `userInitiated` (no login latch is cleared), no `clear`. A
  replacement that already reports `credentialsInjected: true` (the editor got there first) is left alone. The
  attempt is bounded (the wait for the replacement is up to 20 s plus one 1.5 s status probe, then one 5 s request:
  about 26.5 s at worst), the request refuses redirects (a 307/308 would re-send the body to its `Location`),
  it reads the replacement's health from the status poll that found it, writes one stderr line (`[airtable-mcp]
  credential hand-over: …`, never a value or the token) and cannot fail the restart. A stop, a crash or a reboot
  still loses memory-only credentials; a restart done by another process (`restartDaemon` from a client that is
  not the daemon; the editor delivers again by itself) cannot hand anything over, because no route returns credentials. New module
  `src/daemon/credential-handoff.js`.
- **`manage_daemon action="status"` now says where the credentials come from.** `session.credentials` is `null` in
  browser mode and otherwise `{ source, memoryOnly, note }`: `source` is the first of `memory`, `environment`,
  `secret-store`, `plaintext-file` that holds usable credentials, `none` when nothing does, or `unknown` while the
  secret-store slot was never read and nothing cheaper holds them; `memoryOnly` is true when memory supplies them and
  no other source is known to hold them (the note says when the secret store was not read). It is built from facts that cost no OS tool (status never starts `secret-tool`, PowerShell
  or `security`) and carries no value, path or account id. `session.login` stays the login guard's state ("no
  failed logins"), which says nothing about whether credentials exist.
- **`doctor` and the replies of `stop` and `restart` say what survives.** The `credentials` check names "this
  daemon's memory (delivered by the editor or by "credentials set")" instead of "the editor (in memory)" and, when
  memory is the only source, adds that a restart through `manage_daemon` carries them over while a stop, a crash or
  a reboot loses them (its status is unchanged: memory-only is a normal, chosen state for an editor user). `stop`
  on the daemon itself adds a `warning` when memory is the only known holder; `restart` on the daemon itself says the
  credentials are handed to the replacement; a restart done from another process adds a `warning` when the previous
  daemon held credentials in memory and the new one has none. The `*_CREDENTIALS_MISSING` messages and the
  `credentials set` message after an unsaved push now say that credentials delivered to a daemon are kept in its
  memory unless they were saved in the secret store (the old "uses them until it restarts" was wrong for a restart
  through `manage_daemon`). README: new section "Where credentials live and what survives", with the headless
  Linux advice (start the daemon from a shell that has the `AIRTABLE_*` variables).

### Fixed — dates written to date fields (2026-12-11)

- **`create_records` and `update_records` now accept `YYYY-MM-DD` and any ISO 8601 timestamp with a zone for date
  fields.** They convert the value to the form Airtable's internal API requires (`YYYY-MM-DDTHH:mm:ss.sssZ`; a bare
  date becomes midnight UTC, a timestamp with an offset becomes the same instant in UTC). Before, a bare date failed
  with a 403 that read like a permission error. Only date columns are touched (a text field holding `2026-12-11`
  keeps it), and the table is looked up only when a value needs converting. An impossible date (`2026-02-30`) now
  fails that row with a clear message and sends nothing for it. A response that contains a `FIELD_FORBIDDEN` failure
  carries one `hint` saying the 403 also means "wrong value format", not only "no permission". New module
  `src/record-cells.js`; the sync engine is unaffected.

### Added (2026-12-10 — credentials without the editor, bounded logins, `doctor`)

- **Credentials can be kept in the operating system's secret store, so a daemon restarted while the editor is
  closed can still log in.** `src/secure-store.js` uses only programs the OS ships, with no npm dependency and
  no native module: on Windows DPAPI through Windows PowerShell 5.1 (ciphertext in
  `<configDir>/credentials.secure`), on macOS the login Keychain through `/usr/bin/security`, on Linux the
  Secret Service through `secret-tool` (it must be installed and a Secret Service must be running). The
  macOS and Linux items are keyed by the config directory (account `default` for `~/.airtable-user-mcp`,
  otherwise `home-` plus 16 hex characters of a hash of its path), so a test home or a relocated home never
  touches the real item. On macOS a value is stored as pieces of at most 512 characters under accounts
  `<key>.<i>`, with a head item `<key>` that holds `v3:<count>:<total length of the value>`, all written in one
  `security -i` session: the interactive line length of that tool is limited (and its size could not be
  verified), so no line is longer than about 600 characters. No digest of the stored value is kept anywhere (a fast hash of a secret must not be stored, and a length check is enough to detect a missing or truncated piece); a value over 4 MiB is refused. An item written in the earlier single-item form, or with a `v2:<count>:<sha256>` head, still reads. It is opt-in: nothing is stored unless the user
  turns on the extension setting `airtableFormula.mcp.persistCredentials` ("Keep credentials for the daemon",
  off by default) or runs `npx airtable-user-mcp credentials set`.
- **What protects a saved secret, and what does not.** On Windows it is DPAPI ciphertext that only your Windows
  account on that machine can decrypt, so a copy of `credentials.secure` is useless anywhere else. On macOS it
  is protected by the login Keychain, and on Linux by whatever your Secret Service (GNOME Keyring, KWallet)
  does, which needs an unlocked keyring in your session. On all three, **any process running as your user can
  read the secret** by asking the same OS tool for it: this is the same exposure as the editor's own
  SecretStorage, not a smaller one. The store protects against another user account (and, on Windows, against
  the file being copied to another machine); it does not protect against software you run. The plaintext is
  never put on a command line, in an environment variable or in a log: it reaches an OS tool only on that
  tool's stdin and comes back only on its stdout, text from a tool is redacted and cut to one line before it
  is shown, and `credentials set` refuses `--password`-style arguments.
- **The order credentials are read in.** `direct-login`: what the editor pushed into the daemon's memory, then
  explicit parameters, then `AIRTABLE_EMAIL` / `AIRTABLE_PASSWORD` / `AIRTABLE_TOTP_SECRET`, then the secret
  store, then `login.json`, decided field by field. `byo`: the pushed cookie, then `AIRTABLE_COOKIE` (with
  `AIRTABLE_CSRF`), then the secret store, then `credentials.json`. The cheaper sources are tried first: a
  process that already has credentials never starts an OS tool, and the plaintext file is read only after the
  store was. The store is read once per process, and while it comes back empty, unavailable or failed it is
  read again at most every 30 s, so credentials saved with `credentials set` in another terminal are noticed
  without a restart. A server that runs in its own process (no daemon) also marks a loaded copy for re-reading
  when a login it came from was rejected, or its byo cookie was refused (`markStoredCredentialsStale`, the same
  30 s rule), so credentials saved afterwards are picked up without restarting it. A daemon started a moment
  ago still waits up to 10 s for the editor's push before it reports the credentials missing.
- **`POST /daemon/auth-credentials` takes three optional fields, and refuses a push without credentials.**
  `persist: true` also writes the pushed credentials to the secret store; the reply carries `persisted: true`
  and `store` (the backend), or `persisted: false` and `persistError` (`<CODE>: <first line>`) when the write
  failed, and the push itself still took effect. `persist: false` deletes the stored copy (`storeCleared`).
  With `persist` absent no store is touched, which is what an older extension sends. `clear: true` makes the
  daemon forget what it holds and deletes the stored copy (`{ ok, cleared, storeCleared }`); it cannot be
  combined with credential fields, `persist` or `userInitiated`. `userInitiated: true` says a person just saved
  these credentials; the daemon then forgets the login latches it holds in memory (it does not touch the login
  limit, below). A value that is not a boolean is a 400. A push that is not a `clear` must carry what its
  mode needs, as non-blank strings, or it is a 400 before anything changes: `direct-login credentials need
  email and password`, `byo credentials need cookie`. Anyone who can read `daemon.lock` holds the bearer
  token, and a push with no credentials used to replace what the daemon held, lift the login guard and, with
  `persist`, overwrite the saved credentials.
- **`POST /daemon/auth-credentials` is rate-limited.** At most 30 requests per 60 seconds (a fixed window, counted for every request that passed the bearer check, whatever its outcome); the 31st gets `429` with a `Retry-After` header, before the body is validated or anything changes. Each accepted push can start an OS tool through the secret store and resets the daemon's session, so whoever holds the bearer token must not be able to do that without bound.
- **`GET /daemon/health` reports where the daemon's credentials stand.** `credentialsInjected` (boolean, true
  only when the injected set could log in: an email and a password, or a cookie) and `credentialStore`
  (`{ state, backend, reason }`, with `state` one of `not-read`, `loaded`, `empty`, `unavailable`,
  `unreadable`, `failed`). Both come from memory: health is polled constantly and must not start an OS tool.
  Neither ever carries a value.
- **`npx airtable-user-mcp credentials set | status | clear` manages the saved copy without the editor.**
  `set [--mode direct-login|byo] [--stdin-json]` asks at a prompt that does not echo (the mode defaults to
  `AIRTABLE_AUTH_MODE` when that is `direct-login` or `byo`, else `direct-login`), or with `--stdin-json` reads
  one JSON object from stdin (`{ "email", "password", "totpSecret" }` or `{ "cookie", "csrf" }`), which is the
  form for scripts. It refuses to run when the machine has no secret store (exit 1, naming the reason and the
  `AIRTABLE_*` alternative). A running daemon is told in the same call, so the new credentials take effect at
  once; if the daemon refuses them (HTTP 400) nothing is saved; a daemon that predates the store takes them
  into memory only, and `set` says so (`Saved in <backend> and delivered to the running daemon (an older
  version, which holds them in memory only and cannot save them itself).`). It ends with `If Airtable rejected
  earlier login attempts, the server will try again with these within its limit of five failed attempts per
  hour.`: saving does not reset that limit. `status [--json]` prints the backend, whether something is saved
  and which fields (never a value), which `AIRTABLE_*` variables are set, whether a `login.json` /
  `credentials.json` exists, `login attempts: N failed in the last hour` (with the time before which none will
  be made, when that applies) and what the running daemon reports; it exits 1 when the saved copy cannot be
  read. `clear` removes the saved copy and tells a running daemon to forget what it holds. `logout` now removes
  the saved copy too, and says so.
- **Airtable logins are bounded, and a failed login says which kind of failure it was.** A wrong password used
  to be sent to Airtable on every tool call. The bound has two parts. **Persisted, and unconditional:** at most
  5 failed password submissions in any rolling hour for the whole config directory, counted for every kind of
  failure once the password was sent, and kept in `<configDir>/login-guard.json` (timestamps and one cooldown
  time: no credential, no hash). It is shared by every process and survives restarts, and **nothing clears
  it**: not a successful login, not saving the credentials again, not the CLI. Time is the only way out. A
  rate limit, an Airtable error or a challenge also stores a cooldown (`notBefore`) there, so a new process
  continues that wait instead of starting its own. **In memory, per credential set** (`src/login-guard.js`): a
  rejection (`DIRECT_LOGIN_BAD_CREDENTIALS`, `DIRECT_LOGIN_2FA_REJECTED`, `DIRECT_LOGIN_NO_SESSION`,
  `DIRECT_LOGIN_UNVERIFIED`, or a failure nobody classified) allows a second attempt after 15 s, a third after
  2 min and then no more in that process; a block (`DIRECT_LOGIN_SSO_UNSUPPORTED`, `DIRECT_LOGIN_2FA_REQUIRED`,
  `DIRECT_LOGIN_TOTP_SECRET_INVALID`) stops after the first one, and adding a TOTP secret is a different
  credential set; a challenge from Airtable's bot protection waits 15 min, doubling up to 2 h, and stops after 5
  challenges with no successful login in between; a transient failure (network, rate limit, 5xx, a changed
  page) waits 2 s, doubling up to 30 min, while the password has not been sent, and 30 s, 2 min, 8 min, 30 min
  once it has, and never stops for good. A failure counts against the hour only if the password was sent
  (`passwordSent` in `direct-login.js`: from the moment the password POST is issued, including that POST
  failing on the network); a missing optional package, an invalid TOTP secret, SSO detection and a failed `GET
  /login` happen before it and do not. **What this means for a user: five wrong tries within an hour, including
  wrong passwords typed into the editor, stop every login attempt from that machine until the oldest of them is
  an hour old.** Saving credentials again (`userInitiated`) only clears the in-memory latches of the daemon it
  reaches, so the server may try again, but always within that limit.
- **New error codes a failing tool call can show.** The five guard codes are thrown before anything is sent to
  Airtable, and each ends with what to do. `CREDENTIALS_REJECTED: Airtable rejected the saved credentials 3
  times (…)`: ends `Do not retry: ask the user to check their Airtable email, password and 2FA secret, and to
  save them again in the Airtable Formula extension or with the airtable-user-mcp credentials command.`
  `LOGIN_BLOCKED: no further Airtable login attempts will be made with the saved credentials (<code> at
  <time>): …`: this account cannot log in this way (SSO, 2FA without a TOTP secret, an invalid TOTP secret);
  ends `Do not retry: ask the user to fix that and save the credentials again.`
  `LOGIN_BUDGET_EXHAUSTED: <N> Airtable login attempts from this machine failed in the last hour.`: gives the
  time before which no attempt is made, says `nothing lifts this earlier` and ends `Do not retry: tell the
  user, and ask them to check their saved credentials in the meantime.` `LOGIN_CHALLENGED`: Airtable's bot
  protection answered. While it waits it names the time of the next attempt and suggests
  `AIRTABLE_HTTP_CLIENT=impit` or `AIRTABLE_AUTH_MODE=browser`; once latched it ends `Do not retry: tell the
  user that Airtable is challenging logins from this machine; signing in to Airtable in a browser on the same
  network, or switching to AIRTABLE_AUTH_MODE=browser, usually clears it.` `LOGIN_BACKOFF`: no request was sent
  because the last attempt was too recent; it says how many seconds to wait and whether the last attempt was
  rejected or looked temporary, or (a wait another process on this config directory started) `an earlier
  Airtable login attempt from this machine did not succeed (a rate limit, a server error or a challenge)` with
  the time of the next attempt. When a login is re-run in the middle of a session, these and the classified
  `DIRECT_LOGIN_*` failures reach the caller as they are, instead of inside `SESSION_INVALID: direct-login
  refresh failed`. New `DIRECT_LOGIN_*` codes: `DIRECT_LOGIN_CHALLENGED` (bot-protection answer to the login
  POST), `DIRECT_LOGIN_RATE_LIMITED` (HTTP 429), `DIRECT_LOGIN_UPSTREAM_ERROR` (HTTP 5xx), `DIRECT_LOGIN_NETWORK`
  (Airtable could not be reached), `DIRECT_LOGIN_TOTP_SECRET_INVALID` (the saved secret is not valid base32).
  The secret store raises `SECURE_STORE_UNAVAILABLE` (this machine has no usable store: no PowerShell 5.1,
  `security` or `secret-tool`, or no Secret Service), `SECURE_STORE_FAILED` (the OS tool failed, timed out or
  could not write) and `SECURE_STORE_UNREADABLE` (the stored copy is damaged or incomplete, or belongs to
  another user or machine: save it again). They appear in `credentials` output, in a push reply's
  `persistError` and in `manage_daemon action="doctor"`.
- **`manage_daemon action="doctor"` says what is wrong and what to do.** One call runs eight checks, each
  returning `pass`, `warn`, `fail` or `skip` with a detail and, when it is not a pass, a fix: `lockfile`,
  `daemon`, `spawn-entry` (the file a daemon is started from exists), `version` (daemon against this server),
  `stop-sentinel`, `config` (the daemon's `authMode` / `httpClient` against this process's), `credentials`
  (which source will supply them, checked in the order above; names the source or the variable, never a
  value) and `session`. The answer is `{ action, ok, summary, checks }`, with `ok` false when a check failed.
  The `summary` says `All checks passed.` only when every check passed; otherwise it names the failed checks,
  the warnings and `Not tested: <checks>.`. The fix is chosen by cause (network, rate limit, challenge,
  rejected credentials, exhausted budget): a proxy or certificate failure says to check `HTTPS_PROXY` /
  `NODE_EXTRA_CA_CERTS` and that the credentials need not be re-entered, and no fix is a command that saves
  credentials or restarts anything. In `browser` mode a profile folder that merely exists is a `warn` (it
  exists after any browser launch, signed in or not); it is a `pass` only with `probe: true`, and the `session`
  check then tests the login. In `direct-login` mode `session` also reports the persisted login limit
  (`fail` while it is exhausted, `warn` during a stored cooldown). A plaintext credentials file counts as a
  source only if it parses and holds what the mode needs; otherwise it is reported as present but unusable.
  With `AIRTABLE_NO_DAEMON` set (and this process not being the daemon) the `daemon`, `version`,
  `stop-sentinel` and `config` checks are skipped by configuration: a client that chose to run without the
  shared daemon is never told to start one. The `version` fix says to restart the daemon only when this process
  is the daemon. The tool is read-only and sends nothing to Airtable unless `probe: true` is passed, which
  tests the login for real (in browser mode that can open a browser). It does read the secret store, which can
  start an OS tool for under a second. For a caller that arrives through the tunnel the same verdicts come
  back with paths, pids, ports and the stop reason left out.
- **`manage_daemon action="status"` reports the login guard and the breaker.** `session.login` is the guard's
  state for the credential set last used (`state` is `ok`, `backing-off`, `challenged`, `rejected` or
  `blocked`, with `failures`, `lastCode`, `lastAt` and `retryAt`; no key, no secret), `null` outside
  `direct-login`. `session.breakerRetryAt` is when a latched breaker will try again, else `null`.
- **A deliberate stop says who stopped the daemon and when.** The `DAEMON_STOPPED` text now reads
  `the shared daemon was stopped on purpose (<who>, at <time>)`, from the stop sentinel, and `manage_daemon
  action="doctor"` reports the same facts, with the reason when one was given. When that error is the answer
  to a call that was forwarded to the daemon, the long missing-credentials advice is left out: it would send
  the model to start a daemon a person stopped. The sentence that follows it reads `(This server found no
  credentials of its own either.)`.
- **The build smoke covers the daemon's whole lifecycle, and packaging runs it against the VSIX.**
  `scripts/smoke-bundled-daemon.mjs` now continues after the attach: `manage_daemon` status, restart (a new
  pid, and the same client keeps working), stop (the daemon is gone, `daemon.stopped` exists and the client does
  not undo it) and an explicit start (the daemon is back, the marker is cleared, the same client works).
  `scripts/package-targets.mjs` extracts `dist/mcp` and `dist/node_modules` from the host target's packaged
  `.vsix` (refusing any entry whose path would leave the extraction directory) and runs the same smoke against
  that bundle, so a file dropped by packaging fails the release, not only a broken build. Other targets cannot
  load their native modules here and print one line saying the smoke was skipped.

### Changed (2026-12-10 — credentials without the editor, bounded logins, `doctor`)

- **No message recommends a plaintext password file any more.** `login.json` and `credentials.json` are still
  read, after the secret store, so existing setups keep working; the first time a process takes credentials
  from one it writes one stderr line naming the file and pointing to `credentials set`. The
  `DIRECT_LOGIN_CREDENTIALS_MISSING` and `BYO_CREDENTIALS_MISSING` texts now name `credentials set`, the
  extension setting "Keep credentials for the daemon" and the `AIRTABLE_*` variables, and add when the secret
  store holds a copy that could not be decrypted. `BYO_CREDENTIALS_EXPIRED` says to save a fresh cookie with
  `credentials set --mode byo` (or in the extension, or `AIRTABLE_COOKIE`).
- **`SESSION_INVALID` names the recovery that fits the auth mode and the next automatic try.** In
  `direct-login` it says to re-enter the credentials in the extension or with the airtable-user-mcp
  credentials command; in `byo` to paste a fresh cookie in the extension or with that command; in `browser`
  mode it still says to run `login`. While the breaker is latched it ends with `An automatic retry will be
  attempted after <time>.` and, when the login guard is the one refusing, with `Login state: <the guard's
  message>`.
- **`DIRECT_LOGIN_NO_CSRF` is classified.** The bot-protection page counts as a challenge; a page that simply
  has no token counts as transient.
- **A refused login aborts a records job the way `SESSION_INVALID` does.** `sync_base` records jobs stop, with
  the resume hint, on the guard codes (`CREDENTIALS_REJECTED`, `LOGIN_BLOCKED`, `LOGIN_BUDGET_EXHAUSTED`,
  `LOGIN_CHALLENGED`, `LOGIN_BACKOFF`), any `DIRECT_LOGIN_*` code and `BYO_CREDENTIALS_EXPIRED`, instead of
  writing rows as warnings until the breaker latches. These errors reach the caller unwrapped (not as
  `SESSION_INVALID`), so the abort now matches them by code.

### Changed (2026-12-10 — `status` and `doctor` in every tool profile)

- **`manage_daemon` `action=status` and `action=doctor` can be called in every tool profile.** The `daemon`
  category (on only in `full`, off by default for `custom`) used to hide the whole tool, so in the default
  `safe-write` profile the tool that tells "daemon gone" from "session dead" from "browser busy" was not there
  when a user's calls started failing. The category now gates the six control actions (`start`, `restart`,
  `stop`, `tunnel_enable`, `tunnel_disable`, `token_rotate`). In `read-only`, `safe-write`, a `custom`
  profile with the category off and an unknown profile name (which fails closed to `read-only`),
  `tools/list` returns `manage_daemon` with its `action` enum cut to `status` and `doctor` and a last
  paragraph in its description saying what the profile leaves out; a `custom` profile with the category off
  therefore lists the tool too. The list of such actions is `ALWAYS_ON_ACTIONS` in `tool-config.js`; an
  action may be in it only if it changes nothing. The tool counts (11 / 55 / 73) and the profile definitions
  do not change: they count category-enabled tools, and the restricted `manage_daemon` is listed in
  addition, as `manage_tools` is. `get_tool_status` rows for the tool carry `alwaysOnActions`, and the
  hidden-by-profile summary in the `manage_tools` description reads `daemon: manage_daemon (control actions;
  status and doctor stay available)`.
- **A control action called in a profile without the category is refused with a text that says so.**
  `Action "stop" of manage_daemon is not available in the active profile ("safe-write"): only status and
  doctor are. The other actions need the "daemon" tool category, which is off. Ask the user before enabling it
  with manage_tools.` A missing `action` is shown as `(none)`. One function (`callRefusal` in
  `tool-config.js`) is the `tools/call` gate for both the in-process server and the daemon; every other
  disabled tool keeps its old text.
- **An explicit `manage_daemon` `start` / `restart` no longer lifts a deliberate stop when the active profile
  does not allow it.** The stdio proxy acts on such a call before any gate sees it. It now asks the same gate
  first (`explicitStartAllowed`, passed to `reacquireDaemon` and `createDaemonProxy`, answered from
  `tools-config.json` at the time of the call), and a call the gate would refuse is handled like any other
  message: with a stop on record and no healthy daemon it is answered `DAEMON_STOPPED`, `daemon.stopped`
  stays and nothing is started. A check that fails counts as "not allowed". A caller that passes nothing keeps
  the earlier behaviour.
- **The "stopped on purpose" message now names the ways to start the daemon that work in every profile.**
  `DAEMON_STOPPED` ends `Ask the user before starting it again. To start it: manage_daemon with action="start"
  (needs the "daemon" tool category), the Start button in the editor's Airtable dashboard, or `npx
  airtable-user-mcp daemon start`.` The `doctor` fixes that told a model to call `start` or `restart`
  now name the CLI as well (there is no CLI restart: `daemon stop`, then `daemon start`); the "shared daemon
  is unavailable" text now reads `Restart this MCP server, or call manage_daemon with action="start" (needs the
  "daemon" tool category).`; and the `*_CREDENTIALS_MISSING` hint says `(or, with the "daemon" tool category,
  action="start")`.

### Docs (2026-12-10 — `@latest` in the `npx` examples)

- **The client configuration examples and quick-start commands use `airtable-user-mcp@latest`** (and
  `airtable-user-lsp@latest` where an editor launches the language server). With no version `npx` accepts any
  copy of the package it already has, so it keeps running the one it downloaded the first time and a
  standalone user never receives an update; `@latest` makes it ask the registry for the newest release each
  time the client starts the server, which needs network access then. A client entry that names the package
  without a version keeps the copy it has until you change the entry. To pin a release, write an exact version
  (`airtable-user-mcp@<version>`); a global install is updated with `npm i -g airtable-user-mcp@latest`. The
  one-off commands (`login`, `doctor`, `credentials …`, `daemon …`) stay as the server's own messages print
  them, and take `@latest` the same way.

### Fixed (2026-12-10 — credentials without the editor, bounded logins, `doctor`)

- **A wrong password is no longer sent to Airtable on every tool call.** See the login limit above: before it,
  an agent that retried a failing call fifty times sent the password fifty times, which is how accounts get
  locked and CAPTCHA walls go up. `resetSessionHealth()` deliberately does not clear the guard, because the
  records job calls it at the start of every sync.
- **The dead-session breaker heals.** It latches after `AIRTABLE_SESSION_DEAD_AFTER` consecutive failures
  (default 8) and used to stay latched until the daemon was restarted. After a cooldown of 5 min (doubling per
  failed probe, up to 30 min) the next call is let through as one probe. Any answer below 500 other than 401,
  403 and 429 clears the breaker; 401, 403, 429, a 5xx or no answer at all latches it again with the longer
  cooldown. Calls that arrive before the cooldown ends, or while the probe runs, are refused without a request.
- **Credential temp files on Windows are cleaned up.** A crash between writing `credentials.secure.<pid>.<random>.tmp`
  and renaming it left ciphertext behind, and `credentials clear` removed only a file name the writer never
  used. Writing or deleting now removes such files that are older than a minute.
- **Tests that await only an unref'd handle are no longer cancelled on Node 22.** The code under test unrefs
  its own timers and its detached daemon child on purpose; `test/keep-alive.js` holds the event loop open for
  the life of a test file. CI runs Node 22, where the runner cancels such a test (and every test after it in
  the file); Node 24 does not, which is how these passed locally. Separately, a test that constructs
  `AirtableAuth` or resolves credentials now uses `test/isolate-credentials.js` (a temporary home, the
  credential variables removed, the secret-store reader stubbed): without it the test read the developer's
  real credentials and wrote the result of a fake login into the real login budget.

### Fixed (2026-12-10 — daemon self-heal)

Reported against extension 2.2.3 / server 2.5.1: a client the extension had configured (Claude Code, Devin,
Windsurf — they all run `~/.airtable-user-mcp/start.mjs`) failed every Airtable call with
`DIRECT_LOGIN_CREDENTIALS_MISSING` although the credentials were saved in the extension, and
`manage_daemon action=start` timed out after 15 s with no reason.

- **The bundled server can start its own daemon.** In the extension's single-file bundle esbuild inlines
  every module into `dist/mcp/index.mjs`, so `import.meta.url` is that one file for every module.
  `resolveCliEntry()` (`daemon/launcher.js`) returned `../index.js`, which resolves to `dist/index.js`, a
  file that does not exist; the detached child died with `MODULE_NOT_FOUND` and the parent waited out its
  whole start timeout. It now tries `./index.mjs` (bundle) and `../index.js` (source / npm) and throws
  `DAEMON_ENTRY_NOT_FOUND`, listing both paths, when neither exists. Source and npm layouts were never
  affected, which is why no test caught it; `scripts/smoke-bundled-daemon.mjs` now runs the bundle itself
  (see below).
- **A daemon that fails to start says why.** The detached child used to run with `stdio: 'ignore'`, so the
  only symptom was `Timed out waiting for daemon startup`. Its stderr now goes to
  `<configDir>/daemon-spawn.log` (mode 0600). Each spawn appends one header line
  (`--- daemon spawn requested by pid N at <time> ---`) and then the child's output; the file is always
  opened for append and is emptied only when a spawn finds it larger than 256 KiB. A start failure quotes
  only what the failed child wrote after its own marker, and says `Last output: (none)` when it wrote
  nothing, so another client's spawn cannot be mistaken for the cause. Appending matters because several clients can start at
  once: when each truncated the file, the loser's "Unable to start daemon" overwrote the winner's lines and
  a later error quoted the wrong process. `ensureDaemon` stops waiting as soon as the child has exited with
  no daemon running and throws `DAEMON_SPAWN_FAILED`: `Daemon failed to start in <dir> (exit code N). Last
  output: <last lines of the log>`. A daemon that is still not up at the deadline throws
  `DAEMON_START_TIMEOUT` with the same output tail.
- **`npx airtable-user-mcp` starts the shared daemon when none is running.** The stdio entry used to try to
  attach only when a `daemon.lock` already existed and otherwise served in-process, where the credentials
  the editor extension holds cannot reach it: the extension pushes them to a running daemon
  (`POST /daemon/auth-credentials`), in memory, and nowhere else. The entry now calls `reacquireDaemon()`
  (`daemon/attach-proxy.js`), which returns a healthy daemon, or starts one. Opt out with
  `AIRTABLE_NO_DAEMON=1`. A daemon you stopped on purpose is respected: nothing starts it quietly, the call
  fails with `DAEMON_STOPPED` and the process serves in-process, as before. `reacquireDaemon` reads the stop
  sentinel again immediately before it spawns, so a Stop that lands while it is polling still wins. The
  `DAEMON_STOPPED` text names who stopped the daemon (from the sentinel's `by`: the editor extension, the CLI
  or `manage_daemon`) and tells the model to ask the user before starting it again. Only an explicit
  `manage_daemon` with `action=start` or `restart` clears the sentinel and starts one.
- **Every deliberate Stop writes the stop sentinel first.** `daemon.stopped` is written BEFORE the daemon is
  asked to shut down, and removed again if the stop fails. The daemon releases its lock and closes its
  listener on the way out; with the sentinel written afterwards there is a window with no lock and no
  sentinel in which an attached client whose request was just refused starts a replacement daemon, and that
  daemon's `startDaemon()` then deletes the sentinel that arrives a moment later: "Daemon stopped" while a
  new one runs. Readers ignore the sentinel while a healthy daemon exists, so writing it early costs nothing.
  This holds for `stopDaemonDeliberately()` in `daemon/launcher.js` (used by `daemon stop`), `doStop` in
  `daemon/manage.js` (for a `manage_daemon stop` that is not served by the daemon itself; the daemon
  answering its own stop writes it in `server.js` before closing), and the extension's `stopDaemon()`.
- **An attached client survives a daemon restart.** The proxy process used to exit the first time a send to
  the daemon failed, so every restart (Restart in the dashboard, a settings change such as the auth mode,
  `manage_daemon action=restart`) and every daemon crash cut every other client off until it was restarted by
  hand. `createDaemonProxy` now finds the daemon again, reconnects, and resends where that is safe. There are
  three outcomes for a failed send. The daemon answered with an HTTP status other than 401 or 503: it is
  alive, that one request gets an error naming the status, and the connection is kept. A 401 (a rotated
  token), a 503 (a daemon that is shutting down; see below) or a connection-level failure: reconnect; the
  401 and the 503 are refusals made before anything ran. Resend: a message that failed to reach the daemon
  is resent, except that a `tools/call` is resent only when the failure proves the daemon never received it
  (connection refused, the 401 or the 503). When a resent `tools/call` fails a second time without proof
  that it was not delivered, the client gets the "may or may not have completed" answer too. If the connection dropped while a tool call was running, the
  client gets "the shared daemon went away while <tool> was running, so it may or may not have completed",
  and the connection is restored for the next call; the proxy cannot tell a read-only tool from a write, and
  running `create_records` twice would duplicate rows. That answer is given even when the reconnect then
  fails (the text then appends why), so a write that may have run is never reported as not run. A failed send
  retires the old connection instead of closing it: closing aborts every other call in flight on it, so a
  rotated token or one slow call would tell healthy calls the daemon "went away"; the old connection closes
  when its last call finishes. When no daemon can be reached the client gets a JSON-RPC error naming the
  cause and saying to call `manage_daemon action=start`. When the client closes its stdin (end, close or
  error), the proxy first answers the requests still in flight (waiting at most 5 minutes) and then exits,
  so a client that writes its requests and half-closes stdin still gets every reply.
- **A vanished daemon is given five seconds to come back before the proxy starts one.** When the daemon
  disappears under an attached client, the likeliest cause is that someone is restarting it, normally the
  extension, which stops it and spawns its own with the editor's settings and port. A daemon started from the
  client runs under that client's launch-time environment and could win the lock, so `reacquireDaemon` takes
  `waitForOtherMs` (the proxy passes 5000) and polls every 250 ms for someone else's healthy daemon first. The order inside `reacquireDaemon`: a stop on
  record is refused at once (`DAEMON_STOPPED`) and an explicit `manage_daemon` `start` / `restart` goes
  straight to starting; the wait runs only when there is no stop on record and no explicit start, and ends
  immediately if a stop appears during it. The first attach at process start does not wait.
- **A stop or restart answers the calls still running.** `stop()` in `daemon/server.js` closes idle
  connections, gives in-flight requests two seconds (`stopGraceMs`), and then closes the remaining
  connections. Closing a per-request MCP server never settles its pending response in JSON-response mode,
  so before this a client whose call was running during a stop or restart waited for its own five-minute
  timeout (and `httpServer.close()` waited on that socket too, delaying a restart's replacement). The
  client now gets its answer, or "may or may not have completed", within seconds. A daemon that has started
  closing also refuses new work: `/mcp` answers new requests with HTTP 503 (`daemon_shutting_down`) before
  any client or browser is created, and `/daemon/health` keeps answering 200 but reports `closing: true`.
  The refusal exists because a call arriving during shutdown could otherwise start a new session inside
  the exiting process (in browser mode a new Chromium, on the profile the replacement daemon needs).
  `getDaemonStatus` counts a closing daemon as running but not healthy, so clients wait for its replacement,
  while the identity check a force-kill needs (a 200 carrying the uuid) still works for a daemon hung in
  `stop()`.
- **An unreadable or half-written `daemon.lock` no longer throws.** `acquire()` creates the file before it
  writes it, so a client polling at that moment read zero bytes and `getDaemonStatus` threw, which sent the
  process in-process for life. A lockfile that does not parse and is younger than five seconds now reads as
  "running, not healthy yet"; an older one is stale and is removed when the caller asked to reclaim stale
  locks.
- **An in-process server hands a call to the daemon when only the daemon can serve it.** A process that fell
  back to in-process serving never used a daemon that appeared later, and `manage_daemon action=start`
  answered "attached" while the process kept failing. When a tool call fails with
  `DIRECT_LOGIN_CREDENTIALS_MISSING` or `BYO_CREDENTIALS_MISSING` (and `AIRTABLE_NO_DAEMON` is not set), the
  server now finds or starts the daemon and forwards that one call to it (`forwardToolCall`). If the call
  never reached the daemon, the original error is returned with `(Tried the shared daemon instead: <cause>.)`
  appended. `forwardToolCall` says "could not reach the daemon" only for a refused connection; any other
  failure after the request was sent (a reset, `terminated`, a timeout) means the tool may have been running,
  and `forwardFailureText` then leads with "the connection to the daemon dropped while <tool> was running, so
  it may or may not have completed. Check the result before calling it again." so that the original
  "credentials missing" cannot be read as "nothing ran". A forwarded call has no timeout of its own: it is
  bounded by Node fetch's five-minute response-header timeout, because the daemon sends headers only when the
  call completes.
- **A new daemon waits for the editor's credential push.** The extension sends credentials about 1 s after it
  sees a new `daemon.lock`; a call that arrived in that window failed with `*_CREDENTIALS_MISSING` although
  the credentials were on their way. `startDaemonServer` now opens a 10 s window (`armPushGrace` in
  `daemon/cred-store.js`). A call that finds credentials missing waits until they are pushed or the window
  ends, whichever is first, and then looks once more. It waits only after a missing-credentials failure, so
  a daemon with credentials, or one past the window, answers at once.
- **The missing-credentials errors say where saved credentials live.** `DIRECT_LOGIN_CREDENTIALS_MISSING`
  and `BYO_CREDENTIALS_MISSING` listed only the environment variables and files, which a user who saved
  their login in the editor never set. Both now add that credentials saved in the Airtable Formula editor
  extension are delivered only to the shared daemon while the editor is running, and to open the editor and
  call `manage_daemon` with `action="status"` (or `action="start"`). The message prefixes are unchanged.
- **`manage_daemon action=start` no longer claims to have attached.** When a healthy daemon is already
  running it returns `noop` with a note that this MCP server process is serving in-process and is not a
  proxy to it, that calls needing the daemon's credentials are forwarded to it automatically, and that
  restarting this MCP server attaches fully. The tool description says `start` "reuses" a healthy daemon.
- **The bundle reports the server's version and provenance.** The version lookup used `../package.json`,
  which in the bundle is the extension's manifest, so the daemon lockfile and the MCP `initialize` answer
  reported the extension version (2.2.3) as the server's, and `--version` / `--help` read a manifest that is
  not there. `src/server-version.js` is now the one resolver: it reads `version.json` (bundle), then
  `../package.json` only when its `name` is `airtable-user-mcp` (source / npm), else `unknown`. `index.js`,
  `cli.js`, `daemon/launcher.js` and `daemon/server.js` use it. Separately, `manage_daemon action=status`
  reported null package name, build time and git SHA for the bundled build because `resolveProvenance` read
  keys the bundler does not write; it now reads `mcpServerName`, `bundledAt` and `bundledFromGitSha`.
- **`pnpm build` runs the bundle.** `scripts/smoke-bundled-daemon.mjs` (also `pnpm smoke:bundled-daemon`)
  starts `packages/extension/dist/mcp/index.mjs` against a temporary config dir with no credentials and
  fails unless the bundle started its own detached daemon: `daemon.lock` appears, its pid is alive and is not
  the stdio process, `/daemon/health` answers `ok`, `tools/list` is answered through the proxy, and the
  lockfile version equals `version.json`. It runs right after `bundle-mcp.mjs` and stops the daemon it
  started. Against the released 2.2.3 bundle it fails at "no daemon.lock appeared"; on a failure it prints
  the step that failed, the tail of `daemon-spawn.log` and the server's stderr.
- **Test hygiene.** Tests that start the server or the CLI as a process now remove every `AIRTABLE_*`
  variable from the child's environment (`test/scrub-env.js`): `logout` deletes the profile directory named
  by `AIRTABLE_PROFILE_DIR`, so a test inheriting it from a developer's shell could delete the real browser
  profile.

### Changed (2026-12-10 — daemon self-heal)

- **`npx airtable-user-mcp` with no daemon running now starts the shared daemon instead of serving
  in-process.** The daemon is a detached background process that outlives the client that started it; it
  keeps running after you close that client, and later clients attach to it (and run under its configuration,
  see "Sharing one daemon across clients" in the README). Set `AIRTABLE_NO_DAEMON=1` for the previous
  behaviour: one in-process server per client, nothing left running. `AIRTABLE_NO_DAEMON` now also prevents
  the in-process forwarding described above.
- **A Stop now sticks.** Because every stdio client starts a daemon when none is running, the stop sentinel
  `<configDir>/daemon.stopped` is the only thing that makes a deliberate Stop last across processes. It is
  written by `manage_daemon action=stop` (`by: 'manage_daemon'`), `npx airtable-user-mcp daemon stop`
  (`by: 'cli'`) and the extension's Stop command and dashboard Stop (`by: 'extension'`), always before the
  daemon is asked to shut down (see above). It is not written by the extension's restart,
  `manage_daemon action=restart`, `logout`, or a stop that failed. It is removed when a daemon is started
  deliberately: `startDaemon()` clears it when it takes the lock, the extension's Start and Restart clear it
  before they start, and `manage_daemon` `start` / `restart` clear it.

### Known limits (2026-12-10 — daemon self-heal)

- **With the editor closed, a `direct-login` or `byo` daemon has nobody to push credentials to it, unless the
  user has opted in to the secret store.** The extension keeps them in SecretStorage and delivers them only to
  a running daemon, in memory; nothing caches a session on disk. A call then still fails with the
  missing-credentials error, which says why. Either opt in (the setting "Keep credentials for the daemon", or
  `npx airtable-user-mcp credentials set`), or supply the credentials another way: `AIRTABLE_EMAIL` /
  `AIRTABLE_PASSWORD` / `AIRTABLE_TOTP_SECRET` or `AIRTABLE_COOKIE` in the client's `env`. `login.json` /
  `credentials.json` in the config directory still work but are discouraged.
- **The login limit is rolling and cannot be lifted; a wrong guess costs the whole machine.** At most 5 failed
  password submissions per rolling hour per config directory (`login-guard.json`), counted for every kind of
  failure once the password was sent. Nothing clears it, not a success, not saving the credentials again, not
  the CLI, so five wrong tries, including wrong passwords typed into the editor, stop every login attempt from
  that machine until the oldest is an hour old. Saving again only clears the in-memory latches of the daemon it
  reaches. The per-credential-set counters live in the memory of the process that runs the logins, so a restart
  forgets them; the file is what carries over. Two processes can each read it before the other writes, so the
  cap can be exceeded by one attempt per process that races (the `ponytail:` note in `login-budget.js` names a
  lock file as the fix if that ever matters).
- **How Airtable's answers are classified is conservative and was only tested against fakes.** What counts as a
  bot-protection page (HTTP 403, or a page saying so), as an SSO account or as a rate limit was written from the
  HAR-verified login flow and the existing code; the tests run against fake responses and send nothing to Airtable.
  Anything unrecognised is treated as a rejection, which means three spaced attempts and then a stop in that
  process, and it counts against the hour: a response that is really a challenge or a temporary failure can
  therefore stop logins earlier than it should.
- **The macOS and Linux secret-store backends have not been run by a person.** CI runs the tests on Linux, Windows and
  macOS; the cold-start test uses the real store of the machine it runs on and, where there is none (a Linux
  runner without a Secret Service), checks the missing-credentials message instead. The macOS piece layout
  exists because the interactive line length of `security -i` is limited; it has been exercised on CI only.
- **An extension older than this feature, used with a new daemon, keeps the user signed in after a sign-out.**
  Its sign-out restarts the daemon, and the new daemon loads a copy saved earlier by the CLI or by a newer
  extension from the secret store. Run `npx airtable-user-mcp credentials clear` to remove it.
- **`ai.autoInstallFiles` and `ai.installScope` remain per-workspace settings by design.** Unlike the
  `airtableFormula.mcp.*` and `airtableFormula.auth.*` settings (user level only), a repository's settings file can
  set them; the content they install is the extension's own skill folder.
- **A daemon runs under the environment of whichever process started it.** One started by an MCP client uses
  that client's launch-time `AIRTABLE_AUTH_MODE` and `AIRTABLE_HTTP_CLIENT`, and an automatic port instead of
  `airtableFormula.mcp.daemonPort` (only the extension's own spawn passes `--port`). The extension re-reads
  the port from the lockfile and warns once per daemon when `authMode` / `httpClient` differ from its
  settings; anything else that pinned the fixed port (an HTTP consumer on `127.0.0.1:8723`) must restart the
  daemon from the dashboard.
- **With `airtableFormula.mcp.useDaemon` off, a daemon started by a client is never given the editor's
  credentials:** the extension's credential push and its settings-mismatch warning both return early when
  that setting is off.
- **Tool calls that run longer than five minutes fail through the proxy** (Node fetch's response-header
  timeout; the daemon answers a tool call with plain JSON only when it completes). Long work must be a
  background job polled by a short call, as `sync_base` does.
- `daemon-spawn.log` is emptied only past 256 KiB, and a running daemon keeps appending its stderr to it
  for as long as it lives; it is not rotated.
- Not fixed here, found while checking bundle-relative paths: the language-server spawn in
  `daemon/launcher.js` looks for `lsp/index.mjs` and `lsp-server/dist/index.mjs` relative to the module, and
  neither directory exists in the source tree, so a daemon never starts the TCP language server and logs
  `airtable-user-lsp binary not found; LSP features unavailable` on every start (into `daemon-spawn.log`).
  And `login.js` decides it was "invoked directly" by comparing its own `import.meta.url` with `argv[1]`;
  in the bundle that is also true for `node dist/mcp/index.mjs login`, so the login would run twice.

### Added (2026-11-07 - `lint_airtable_code`)

- **`lint_airtable_code` tool: offline diagnostics for Airtable code.** Checks a formula, a Scripting-extension
  script or an automation script (`language: formula | script | automation`) and returns 1-based line/column
  diagnostics with severity `error | warning | info | hint`. It needs no base, no login and no browser, so it
  always answers, and it is in the `read` category: available in every profile, including `read-only`
  (tool counts: 72 to 73 overall, 10 to 11 in `read-only`, 54 to 55 in `safe-write`). Run it before
  `validate_formula`, which remains the authoritative check against a real table.

### Fixed (2026-11-07 — tunnel stayed "auto-disabled")

- **Re-enabling or disabling a tunnel now clears its "auto-disabled" state.** The 401-burst tripwire sets
  `autoDisabled` and a reason when it switches a tunnel off, but nothing ever cleared them, so the
  dashboard kept reporting the tunnel as auto-disabled whenever it was off, even after you re-enabled it
  and later disabled it normally. `enable-tunnel` and `disable-tunnel` now reset `autoDisabled` and
  `autoDisabledReason`.

### Fixed (2026-11-04 — Airtable bot protection on the login page)

- **Direct-login / BYO page fetches.** Airtable now fronts its HTML routes (`GET /login`, the authed
  `GET /`) with PerimeterX, which answers Node `fetch`'s default User-Agent with a 403 "Verify it's
  you" challenge page instead of the sign-in page — so `scrapeCsrf()` found no token and
  `AIRTABLE_AUTH_MODE=direct-login` failed with `DIRECT_LOGIN_NO_CSRF` (BYO's csrf scrape silently
  got no token). Page fetches now send Chrome-like `User-Agent`/`Accept`/`Accept-Language` headers
  (`PAGE_HEADERS`); the JSON API routes are not gated and are unchanged. When a challenge page is
  still served, `DIRECT_LOGIN_NO_CSRF` now names the bot protection and the remedies
  (`AIRTABLE_HTTP_CLIENT=impit`, or `AIRTABLE_AUTH_MODE=browser`) instead of blaming a changed page.
- **Dead-session breaker diagnostics.** A 403 that trips the breaker (`SESSION_INVALID`) now carries
  Airtable's captured response body in the error message, so the real reason is visible rather than
  a bare status. Region-restriction wording (`not available in your region`, `regional`) on a 403 is
  now classed as a per-request `FIELD_FORBIDDEN` — it fails just that row/cell — instead of being
  retried as throttle and escalating to session death.

### Security / dependencies (2026-11-04)

- **`pnpm audit --prod` is clean (was 1 critical + 19 high).** `@modelcontextprotocol/sdk` 1.x -> **1.32.2** and `undici` -> **7.30.1** (still 7.x). Clears: critical `proxy-addr` IP spoofing (via express); high MCP SDK request-body size-limit, OAuth and session advisories (bodies are now read with a 4 MiB cap and JSON-RPC batches are capped at 100 when the transport reads the body itself; the daemon passes its own pre-parsed 1 MB body, so it is unaffected), undici TLS-validation bypass + DoS, and the transitive `zod`, `body-parser`, `hono`, `fast-uri` and `ip-address` advisories. `zod` is a peer dependency of the SDK that the lockfile had frozen at 4.3.6, so it is now declared explicitly (`^4.6.6`) to pull the patched release.
- **`patchright` 1.58 -> 1.64.3, `otpauth` 9.5 -> 9.6** (in-range). `impit` and `@ngrok/ngrok` are intentionally not bumped (their native-binary digest pins are unchanged). Dev tooling: vitest 1.6 -> 3.2, esbuild 0.27 -> 0.28, vite 6.4.5.
- **`cheerio`, `fetch-cookie`, `node-fetch` and `tough-cookie` moved to `devDependencies`.** Nothing in `src/`, `test/`, `bin/` or the bundle imports them — only the local (gitignored) `dev-tools/` capture scripts do — so npm consumers no longer install them or their audit surface.
- Test hygiene: `test-http-proxy.test.js` no longer leaks the CONNECT-tunnel sockets (an `ECONNRESET` after the test ended marked the file failed although all 16 subtests passed).
- **Dev-tooling Dependabot alerts cleared (full `pnpm audit` is clean).** `vitest` 3.2 -> **4.1.12** in every package that declares it (drops the vulnerable `tinypool` and `@vitest/mocker`; the only test changes are `vi.fn(() => ...)` constructor mocks rewritten as `vi.fn(function () { ... })`, which vitest 4 requires for `new`). Scoped root `pnpm.overrides` carry the rest along the exact paths that held the old copies, so no global major bump: `@vscode/vsce>glob`/`archiver-utils>glob` -> 14.0.2+ (AbortSignal bypass), `@vscode/vsce>minimatch`/`readdir-glob>minimatch` -> 11.0.1+ (globparts DoS), `tsup>esbuild` -> 0.28.1+ (dev-server file read). None of this ships in the npm package. CI actions moved off Node 20: `actions/checkout` v7, `actions/setup-node` v7, `pnpm/action-setup` v6.

### Fixed (2026-08-01 — audit low-severity sweep)

- **Credentials.** `logout` wiped the browser profile, printed "Browser session cleared." and exited
  0 while `credentials.json` / `login.json` still held a live session — the next server start read
  them and was logged straight back in. It now reports those files and exits non-zero rather than
  claiming a cleared session (they are user-authored, so it does not delete them). `login` no longer
  accepts `--password` / `--otp-secret`: argv lands in world-readable `/proc/<pid>/cmdline` and shell
  history for the ~5-minute login poll, and a captured base32 TOTP seed is a permanent 2FA bypass —
  use environment variables (the separate `direct-login` mode reads `login.json`). The config directory is created 0700 (it holds those files), and
  the session-backup archive 0600 (it contains the cookie jar, `daemon.token` and `daemon.lock`).
  IDE config writes that carry an Airtable PAT are 0600 — the atomic rename replaces the destination
  inode, so without a mode any restrictive permissions the user had set were reset. All no-ops on Windows.
- **`sync_base` ids are validated.** `planId`/`diffId` are interpolated into on-disk filenames and
  `join()` normalises `..`, so `diffId: "x/../../tools-config"` overwrote
  `~/.airtable-user-mcp/tools-config.json` — which `ToolConfigManager.load()` then merges over a
  `defaultConfig()` whose `activeProfile` is `full`.
- **An unverifiable view no longer reads as "clean".** `snapshotViewFiltered` is the only signal that
  suppresses `pruneRecords`, and it was set only when every candidate view's filter state was KNOWN —
  a `getView` that threw left the view `unknown` and the row set was treated as complete, so mirror
  could delete real records as false orphans. Unverified picks are now flagged (`unverified: true`).
- **Attachment fetch checks `r.ok`.** A 403/404 body was uploaded to the destination cell as the file,
  counted as success, and written into the persisted dedupe map — so a re-run SKIPPED the corrupted
  cell instead of repairing it. Source signed URLs expire mid-job, which is exactly when this happened.
- **An unreadable `daemon.lock` is no longer deleted.** `acquire()` publishes the file with
  `openSync(...,'wx')` and fills it a moment later, so it legitimately exists with zero bytes in
  between — and the parse-failure branch removed it with no liveness check, letting a racing acquirer
  evict a lock a live daemon was mid-write. It now fails the attempt and lets the retry loop re-probe.
- **`apply.lock` no longer wedges forever on a recycled pid**, and the `APPLY_LOCKED` error finally
  names the lock file's path.
- **The daemon exit-intent slot** is now tied to its originating request with
  `AsyncLocalStorage`, so an older concurrent `/mcp` response cannot consume it and truncate the
  stop/restart caller's confirmation. Staging refuses to overwrite a still-pending intent (the
  second `manage_daemon stop`/`restart` gets a refusal naming the staged action), and an intent
  whose staging response closed without flushing is discarded — a confirmed stop can neither be
  stolen nor orphaned.
- **`offsetToPosition` no longer rescans from offset 0 for every diagnostic.** `makeRange` calls it
  twice per diagnostic, so N diagnostics cost O(N x document). Line starts are memoised per document
  and binary-searched: `')'.repeat(20000)` **~1000 ms → 28 ms**, `'IF('.repeat(10000)` **~3500 ms → 484 ms**.
- **`showToolStatus` reuses one OutputChannel** instead of minting a new identically-named one per
  invocation and never disposing it.
- **The transitive Ajv URI parser is patched in place.** `fast-uri` 3.1.0 → 3.1.5 clears four
  production audit findings without pulling an MCP SDK or browser-auth upgrade. No repository path
  accepts caller-supplied schemas or `$id` values, but the bundled parser no longer carries the
  advisory regardless.

### Changed (2026-08-01 — new `local-write` category; read-only is 12 → 10 tools)

- **`download_formula_field` and `download_base_formulas` moved out of `read` into a new
  `local-write` category.** They READ from Airtable but WRITE .formula files to a path the caller
  chooses, so a profile advertised as "Schema inspection, formula validation, and record reading
  only" had no business containing them — the annotation fix in the previous entry restored the
  client's consent prompt, but the profile itself was still mislabelled. `local-write` is included
  in **safe-write** and **full**, so those tool sets are UNCHANGED (54 / 72); only **read-only**
  changes, 12 → 10. Deliberately NOT added to `LEGACY_CATEGORIES_DEFAULT_ON`, so a pre-existing
  `custom` profile does not silently widen to include it, including when the VS Code extension
  imports or rewrites an older profile file. New setting:
  `airtableFormula.mcp.categories.localWrite` (default true).

### Fixed (2026-07-31 — sync prune could delete data it had not replaced)

- **`pruneRecords` had only a RUN-wide failure gate.** The "don't prune after a failed run" check
  was `failed > 0 && created === 0 && updated === 0 && skipped === 0` against global accumulators,
  so a single converged row in *any other table* (counted as `skipped`) disarmed it. A
  `FIELD_FORBIDDEN` 403 is a per-field permission property that fails every row of exactly one
  table by design, so "one table wholly failed, the rest fine" is routine — and under
  `mirror` + `confirmDeletions` that table's pre-existing dest rows were deleted while their
  replacement data was never written, with the job reporting `phase='done'`. Pass 1 now records
  per-table outcomes (`result.perTable`) and `pruneRecords` skips any table with
  `failed > 0 && created + updated + skipped === 0`, emitting `RECORDS_FAILED_PRUNE_SKIPPED` —
  the same shape as the existing truncation guard. The accounting is keyed by matched destination
  table ID; using source/destination names made the guard disappear when a matched table had been
  renamed between bases.
- **`pruneSchema` deleted the `fieldMappings` targets `apply()` had just validated.** A mapping
  target must exist on the dest and be writable but is *not* required to exist on the source — the
  documented injection pattern (source autoNumber `Code` → dest text field `InjectID`) is dest-only
  by construction and therefore always classified an orphan. `apply()` validated the mappings, then
  called `pruneSchema` without them and deleted the target; the background records job then
  re-validated, threw `FIELD_MAP_INVALID` and synced zero records. Net effect: a destination column
  destroyed and no data written. `fieldMappings` is now threaded through and targets are kept with
  `FIELD_MAP_TARGET_PROTECTED`.
- **The drift guard fingerprints only the DESTINATION, but `plan.orphans` is a statement about the
  SOURCE.** A source-side *addition* between plan and apply was invisible: the dest was untouched so
  the fingerprint matched, no `DRIFT`/`RESUME_DRIFT` fired, `applyPlan` had no create action for the
  new field (the plan predates it) — and `pruneSchema` then deleted the dest field that now
  legitimately matched, taking its data with it. `deleteField`'s `expectedName` guard cannot help,
  because the dest field kept its name. `apply()` now re-reads the source before any schema deletion
  and drops orphans that have regained a counterpart (`ORPHAN_STALE_SKIPPED`); if that read fails it
  skips all schema deletion for the run rather than trusting a stale list (`ORPHAN_RECHECK_FAILED`).
  The extra read is only paid when deletions are actually confirmed.

### Fixed (2026-07-31 — force-stop could kill an unrelated process; converged re-syncs re-posted every cell)

- **`stopDaemon --force` SIGKILLed a pid read from the lockfile with no identity check.** The only
  thing establishing that the pid was the daemon was `isStale()`'s bare `process.kill(pid, 0)`
  liveness probe, which cannot distinguish our daemon from a process that recycled the pid after an
  unclean death. In that state the lock persists with a live-but-foreign pid, the 10s wait never
  clears, and the force branch signalled a stranger — on Windows `SIGTERM` maps to
  `TerminateProcess`, so even the "graceful" first step is an unsavable hard kill. Now mirrors the
  extension's `_verifyDaemonIdentity`: probe `/daemon/health` and require the uuid to echo the
  lockfile's. Unproven ⇒ release the stale lock, leave the process alone, and say so.
- **`buildUpdateCells` performed no comparison against the destination.** `updateRecords` issues one
  serialized HTTP POST *per cell*, and every mapped writable scalar was re-posted on every re-sync
  even when nothing had changed — 1000 rows × 20 fields = 20,000 sequential requests for a run that
  changes nothing. Converged cells are now skipped, which collapses most rows to zero cells and lets
  the existing empty-row skip drop them entirely. Cleared-cell propagation is unaffected.

### Fixed (2026-07-31 — tunnel revocation reached only half the cases)

- **The daemon held TWO independent `activeTunnel` handles**, one in `daemon/server.js` (filled by
  `POST /daemon/enable-tunnel`) and one in `daemon/launcher.js` (filled by the boot auto-start).
  Neither closure could see the other, so every path that stops a tunnel reached only half the
  cases: `POST /daemon/disable-tunnel` was a **silent no-op on a boot-started tunnel** — it
  skipped `stop()`, nulled the lockfile `tunnelUrl`, published `daemon:tunnel-stopped` and
  returned `{ok:true}` while cloudflared kept serving the public hostname; the **401-burst
  tripwire** delegated to the launcher's callback and so could never stop a dashboard-enabled
  tunnel (it latched `tunnelAutoDisabled`, the UI showed "Auto-disabled", the URL stayed live);
  and `enable-tunnel`'s stop-the-existing guard was equally blind, leaving **two cloudflared
  children and two public URLs**. `getHealth()` reads the server closure, so `/daemon/health` and
  `manage_daemon action=status` corroborated the false state. `/mcp` still required the 256-bit
  timing-safe bearer throughout, so this was a **failed revocation control**, not open access —
  but with `/mcp?token=` secret URLs the URL *is* the shared credential. `startDaemonServer()` now
  exposes `adoptTunnel()`/`getActiveTunnel()`, the launcher hands its boot-started handle over,
  and the tripwire stops that single handle directly. Pinned by `test/test-tunnel-ownership.test.js`.
- **A boot-auto-started tunnel could kill the daemon by unhandled rejection.** `waitUntilReady` is
  created eagerly in `tunnel.js` and rejected when cloudflared exits before publishing a URL
  (offline boot, blocked egress, a trycloudflare 429). Nothing consumed it and the repo installs
  no `process.on('unhandledRejection')`, so Node's default throw took the daemon down ~1s after it
  began serving, killing in-flight MCP requests and orphaning the non-detached LSP child. Now
  consumed and logged.

### Security (2026-07-31 — `download_*` tools declared read-only while writing files)

- **`download_formula_field` and `download_base_formulas` were annotated `readOnlyHint: true`,
  `destructiveHint: false`** while writing (and overwriting) files at a caller-supplied path.
  `readOnlyHint` is exactly the signal MCP clients use to **auto-approve a call without
  prompting**, so the annotation removed the user's consent step from a filesystem write. Both are
  now `readOnlyHint: false, destructiveHint: true`. *(Their `read` category is unchanged and
  remains a judgement call — see the note below.)*
- **A table named `..` escaped the chosen output directory.** The filename sanitiser stripped
  separators (`/\:*?"<>|`) but not `.`, so `download_base_formulas` wrote every formula file one
  directory *above* `outputDir`. Table and field names come from the base, so they are attacker
  influenced by anyone who can edit a base the user can read. Both segments now go through
  `confineToDir()`, which rejects dot-only segments and asserts the resolved path stays under the
  chosen directory.
- **`fieldName` was interpolated into the `# AT:` header with only quotes escaped**, so a newline
  in a field name injected arbitrary header lines (`description` was already stripped). Both sites
  now use `headerSafe()`.
- Not changed: `outputPath`/`outputDir` themselves are still honoured as given. They are the
  user's explicit choice, and confining them to `cwd` would break legitimate "save to my Desktop"
  use; the consent step is restored by the annotation fix instead.

### Security (2026-07-31 — row-template IDs were missing the path-traversal guard)

- **All seven row-template client methods interpolated a caller-supplied `templateId` into the
  API URL path with no `assertAirtableId`.** `client.js` defines `AIRTABLE_ID_RE` with the
  comment "Prevents path traversal" and applies it at 128 call sites — but
  `renameRowTemplate`, `updateRowTemplateDescription`, `setRowTemplateCell`,
  `setRowTemplateVisibleColumns`, `duplicateRowTemplate`, `applyRowTemplate` and
  `deleteRowTemplate` validated only `appId`. Since the value reaches the client straight from
  tool arguments and `auth._rawApiCall` passes an absolute URL through unchanged (WHATWG parsing
  collapses `..` before the request), a crafted id reached arbitrary internal endpoints under
  the live session cookie — same-origin authorization bypass, not exfiltration, since the host
  is a literal. Notably `applyRowTemplate`'s request body is byte-identical to what
  `deleteTable` posts to `table/{id}/destroy`, so a `table-write`-only caller could destroy a
  table while skipping `deleteTable`'s `expectedName` confirmation. `createRowTemplate` was
  never affected — it generates its own id.

### Security (2026-07-31 — undici bumped past the TLS certificate-validation bypass)

- **`undici` floor raised `^7.0.0` → `^7.28.0`** (resolves 7.29.0). 7.24.5 was in range for
  GHSA-level advisories including a **TLS certificate validation bypass via dropped
  `requestTls`** — and that is not a theoretical transitive: `src/proxy.js` builds undici's
  `EnvHttpProxyAgent` for every proxied environment, which is the exact affected path. A
  corporate-proxy user could have had certificate validation silently skipped.
- **This shipped inside the extension, not just to npm users.** `undici` is not in the esbuild
  `external` list (`scripts/bundle-mcp.mjs`), so the vulnerable copy was compiled into
  `dist/mcp/index.mjs` and frozen into all 8 platform VSIXes — extension users could not have
  fixed it by updating a dependency. Reaching them requires a rebuild + republish.
- Deliberately **not** bumped: the `hono` / `@hono/node-server` advisories carried by
  `@modelcontextprotocol/sdk`. Their vulnerable code is `serve-static`, the CORS middleware and
  JSX; the SDK only uses `@hono/node-server`'s request/response conversion
  (`server/streamableHttp.js`), so none are reachable. Bumping them in-range pulled 24 unrelated
  upgrades (including `patchright` 1.59.4 → 1.61.1, the Chromium driver behind the default auth
  path) for zero security gain, so the change was reverted to an undici-only diff.

### Added (2026-07-31 daemon — secret-URL token for claude.ai custom connectors)

- **Daemon accepts the bearer token as `?token=` in the URL.** claude.ai custom connectors
  support only OAuth or no-auth — there is no header field, so a bearer-only server made
  Claude attempt OAuth discovery/registration against endpoints that don't exist
  ("Couldn't register with …'s sign-in service"). `requireBearer` now also checks
  `req.query.token` (same secret, same timing-safe compare, 401-burst tripwire unchanged),
  so a tunnel URL like `https://<host>/mcp?token=<bearer>` connects as a no-auth connector —
  the Zapier/n8n secret-URL pattern. Requests that present a query token get
  `Referrer-Policy: no-referrer` + `Cache-Control: no-store` so the URL never leaks via
  referrer or cache. The token rides the URL, so treat the URL as the secret (edge/proxy
  access logs will see it); `manage_daemon action=token_rotate` invalidates it.

### Fixed (2026-07-30 review finish — diff detail id, autoNumber update path, test isolation)

- **`sync_base mode=diff` with `detail` but no `diffId` returned `diffId:null` on success.**
  `diffDetail()` resolves the latest saved diff when the param is omitted, but the tool echoed
  the caller's absent param — and the detail branch's machine payload carried no id at all.
  `diffDetail()` now returns the resolved id (top-level and in `machine`) and the tool reports
  it, so a caller can pin follow-up `detail`/`offset` pages to the exact diff it was served.
- **A semantic `typeOptions` update on an existing autoNumber field shipped `maxUsedAutoNumber`.**
  The createField and reconcilePrimary paths already stripped the read-only runtime counter,
  but the generic updateField options path sent the raw remapped options — counter included —
  which the API 422s. The strip is now single-sourced (`stripAutoNumberCounter()`, apply.js)
  and applied at all three send sites.
- **`test-tool-config.test.js` wrote the LIVE `~/.airtable-user-mcp/tools-config.json`.**
  `switchProfile()`/`toggleTool()` persist on every call; the suite ran unsandboxed, so tests
  raced the real daemon for the file (Windows EPERM rename flake) and could flip the user's
  real active profile. The whole file now runs under an `AIRTABLE_USER_MCP_HOME` temp dir.

### Fixed (2026-07-30 sync drift detection — two ways a collaborator's edit got overwritten)

External review (PR #19) found both, with a reproduction. Sync's drift guard is what stops
`mode=apply` writing over changes made to the destination between `plan` and `apply`, and it had
two holes that compounded: the fingerprint usually could not see the change, and once a run was
resuming it stopped looking.

- **Third review round (same day): `2d` hashed autoNumber's runtime counter — fixed as engine `2e`.**
  `typeOptions.maxUsedAutoNumber` is a read-only counter the server advances whenever a row is
  created — including by this sync's OWN records phase — so hashing it raw made an unchanged
  schema abort with a phantom `DRIFT` (review repro: counter 7 → 8, apply aborted), and a
  re-apply after any records run could trip its own guard. The fingerprint now strips it via
  `fingerprintTypeOptions()`, the same strip `apply.js` already performs before every write;
  semantic `typeOptions` changes on the same field still drift. Regressions cover the synthetic
  shape, the `normalizeSchema` parity path, and a full plan→apply run with only the counter
  advanced. Plans saved by `2d` abort `PLAN_STALE` with a re-plan instruction. Fails safe
  either way — the bug refused legitimate applies; it never overwrote anything.
- **Second review round (same day): the widening itself had three defects, all fixed as engine `2d`.**
  (1) The fingerprint hashed `f.options` — a key NO normalized snapshot carries; the real key is
  `typeOptions` (`normalizeSchema`), so the widening was inert in production while its tests
  passed on synthetic shapes using the same wrong key. Fixed, and a normalizeSchema-parity test
  now fingerprints a snapshot produced by the real normalizer so the two can never drift apart
  again. (2) `applyJob()` accepted `resumeAfterDrift` but never forwarded it to `apply()` —
  the flag was unusable through `sync_base`, which only calls the background path (failed
  closed: it refused resumes rather than overwriting). Fixed + a background-path regression
  test. (3) Table **sections** were in neither fingerprint mode, while mirror prune deletes
  dest-only sections by id — a section renamed between plan and apply was deleted under its old
  identity. Sections are now in the DEFAULT fingerprint (they ride on the schema-only snapshot;
  free). Plans saved by `2c` abort with `PLAN_STALE` and a re-plan instruction.
- **The drift fingerprint now covers field `typeOptions` and `description`.** `fingerprintSchema()`
  hashed `id=name=type` only. A collaborator could rewrite a formula, retarget a link, add a
  select choice or edit a description and produce a **byte-identical** fingerprint — the guard
  passed and apply overwrote them. Both facets already ride on the schema-only snapshot, so this
  costs no extra API calls. Options are hashed with a key-order-stable serializer, so a
  re-serialization difference is not mistaken for a schema change.
- **Live view config is opt-in, via `strictDrift:true` on `mode=plan`.** Filters/sorts/groups/
  colors/column order are *not* in the default fingerprint: `apply` deliberately uses
  `snapshotSchemaOnly` to skip one ~1s `getView` per view, and folding config in unconditionally
  would reintroduce that storm on every apply. The plan records which basis built it and `apply`
  reuses that setting — it cannot infer it, because `plan` snapshots *with* view config and
  `apply` *without*, so an inferred flag would mismatch every time and abort every apply with a
  phantom `DRIFT`.
- **Resuming past drift is now gated by `resumeAfterDrift:true`.** One `done` journal action used
  to switch the drift guard off for the whole remaining run, silently. Prior progress proves *this
  plan* mutated the destination; it does not prove a collaborator did not also, and the remaining
  actions — deletions included — would overwrite them. `apply` now aborts with `RESUME_DRIFT` and
  says what to do (re-run `mode=plan`, preferred; or pass the flag to overwrite). This matches how
  every other destructive path here is gated (`confirmDeletions` / `confirmTableDeletions` /
  `confirmRetypes`). Known limit: still a whole-run decision — per-action preconditions are the
  tracked follow-up.
- **A plan from an older engine aborts with `PLAN_STALE`, not `DRIFT`.** An older plan hashed
  fewer facets, so its digest can never match a current one. Reporting that as `DRIFT` blamed a
  collaborator; mid-resume it invited the user to wave an overwrite through to fix what was really
  a version mismatch. `ENGINE_VERSION` is exported (now `2e` — see the rounds above), so test
  fixtures track it instead of pinning a literal that goes stale on the next bump.

### Changed (2026-07-30 — `mirror` no longer claims more than it does)

- The `policy: "mirror"` description said "make dest identical to source". It does not, and the
  code already knew: dest-extra **linked-record** entries are never unlinked (Pass 2 only adds),
  and a source row that **cleared** its attachments leaves the dest attachment cell untouched.
  Both are reported rather than performed. The preset is now described as "converge dest toward
  source" with those two exclusions stated inline. Implementing them remains a deferred follow-up;
  the contract no longer overstates it in the meantime.

### Added (2026-07-30 `manage_daemon` — model-facing daemon control)

- **New tool `manage_daemon`, in a new `daemon` category, `full` profile only.**
  Tool counts move **71 → 72** (`read-only` stays 12, `safe-write` stays 54);
  categories move 15 → 16. Actions: `status`, `start`, `restart`, `stop`,
  `tunnel_enable`, `tunnel_disable`, `token_rotate`.
  - `action="status"` is the read-only diagnostic and the reason the tool exists:
    it reports daemon liveness, **whether this process is the daemon**, transport,
    uptime, version/provenance and tunnel URL, plus the live session state
    (`sessionDead`, the last circuit-breaker trip *including Airtable's captured
    4xx response body*, and the browser/auth busy queue). Those three were
    previously reachable only by the VS Code extension over HTTP, so a model
    watching a sync job die could not tell *daemon gone* from *session dead* from
    *browser busy*. It never launches a browser and never mutates the lockfile.
  - `stop`/`restart` answer **first** and exit afterwards, from a `res.on('finish')`
    hook in `daemon/server.js`. Exiting from inside the handler deadlocks: closing
    the transport clears the request map without resolving the SDK's
    `enableJsonResponse` promise, so the response never flushes and the socket
    never closes. `stop` also writes a `daemon.stopped` sentinel, so the VS Code
    extension does not silently respawn the daemon the model just stopped.
  - `token_rotate` and `tunnel_*` are **loopback-only** and are refused for callers
    arriving through the tunnel; `status` is returned to them with host-identifying
    fields blanked. `/mcp` is the one route a tunnel caller can reach — every other
    `/daemon/*` route 404s for them — so putting daemon administration on the `/mcp`
    plane without this guard would have handed back exactly what that allowlist
    takes away. The bearer token is never returned to any caller, in any mode.
  - Interactive tunnel setup (`cloudflared login`, creating a named tunnel) is
    deliberately **not** exposed: readline prompts, an up-to-10-minute block, and a
    new Cloudflare tunnel per call. Use the CLI or the VS Code dashboard.
- **Standalone `airtable-user-mcp` npm/CLI users on the `custom` profile will not
  get `manage_daemon` automatically** — and that is intended. `daemon` is a new
  category, so it is correctly excluded from the frozen
  `LEGACY_CATEGORIES_DEFAULT_ON` allowlist and an absent `customTools` key resolves
  to **disabled**, exactly as `sync` and `record-destructive` did when they shipped.
  A tool that can stop or restart the server the caller is talking through must
  never arrive by upgrade alone. **To enable it:** run
  `manage_tools toggle_category daemon true`, or add an explicit
  `"manage_daemon": true` to `~/.airtable-user-mcp/tools-config.json`. VS Code
  extension users are unaffected: `syncSettingsToFile()` always writes an explicit
  key for every tool, and the new `airtableFormula.mcp.categories.daemon` setting
  ships **off** by default.

### Fixed (2026-07-30 stale category/tool enumerations)

- **`manage_tools`' own `category` parameter listed 8 of the 15 categories.** It was
  a hand-written string that nobody updated when a category shipped, so a model had
  no way to discover that `record-write`, `view-section`, `sync` or `daemon` were
  toggleable at all. It is now derived from `CATEGORY_LABELS` — both the prose and a
  real JSON-Schema `enum`, so the list cannot go stale again and clients can
  validate the argument.
- **The published MCP Registry manifest (`server.json`) advertised 32 of 72 tools at
  version 2.1.1 while the package was at 2.4.15.** `mcp-publisher publish` reads this
  file, so that was the tool list shown on registry.modelcontextprotocol.io. The
  `tools` array is regenerated (all 72 + `manage_tools`) and both version fields now
  track `package.json`. `check:tool-sync` guards the tool-name set and the versions
  from now on; the blurbs stay free prose, so ordinary copy edits do not fail the
  build.

### Fixed (2026-07-30 cross-client config override is no longer silent)

- **A standalone client that attach-proxies into someone else's daemon now says so,
  once, on stderr.** Since the daemon is now started on MCP request, a
  `daemon.lock` exists on essentially every VS Code session — so a standalone client
  (Claude Desktop, Cursor, Cline, Amp) that finds one attaches to **VS Code's**
  daemon and every tool call runs under **that** process's environment. The attach
  path reads only `AIRTABLE_NO_DAEMON` and `AIRTABLE_USER_MCP_HOME` from the
  client's own env; its configured `AIRTABLE_AUTH_MODE`, `AIRTABLE_HTTP_CLIENT`,
  browser channel and idle-park tuning were silently void. The attach still
  happens — refusing it would send the process down the in-process path and put a
  **second** Chromium on the shared persistent profile, which is the Chrome-exit-21
  failure this codebase has historically mis-reported as "session dead" — but the
  mismatch is now named explicitly, with the two ways to opt out
  (`AIRTABLE_NO_DAEMON=1`, or stop the daemon and let it restart from your env).
- **`/daemon/health` now reports the daemon's effective `authMode`, `httpClient` and
  `configDir`**, so a caller can ask "whose settings am I actually running under?"
  after the fact. `manage_daemon action="status"` reports the same three.
- **This is deliberate, not a bug to be fixed later.** A standalone client that
  attaches inherits **that daemon's** auth mode and HTTP client, and its own
  `AIRTABLE_AUTH_MODE` / `AIRTABLE_HTTP_CLIENT` are not applied — because the whole
  point of the shared daemon is that exactly **one** browser owns the persistent
  Chrome profile. Two processes on that profile is the crash class, so the shared
  configuration wins by design. The stderr line is the discovery mechanism: it is
  the only place that mismatch is ever announced.

### Changed (2026-07-30 the daemon now starts on an MCP request)

- **An MCP tool call can now bring the daemon up; previously only the VS Code
  dashboard or a formula command could.** `registration.ts` called a passive
  `getDaemonStatus()`, so unless the user had already opened the dashboard, *every*
  session fell through to the stdio branch — and that branch spawns an in-process
  server **per VS Code window**, each with its own Chromium on the single-owner
  `.chrome-profile`. That is the Chrome exit-21 collision this project has
  repeatedly mis-reported as "session dead". Starting the daemon here makes profile
  collisions **less** likely, not more: one shared daemon replaces N stdio servers.
  - **What changes for users:** a `daemon.lock` now exists on essentially every VS
    Code session, browser logins are shared instead of duplicated, and standalone
    clients on the same machine attach to it (see the cross-client note above).
  - The start is **implicit**: it preserves the `_userStopped` latch, so a daemon
    you deliberately stopped is *not* resurrected by the next tool call, and it
    keeps the spawn-suppression window that closed the runaway-spawn OOM.
  - **If the daemon cannot start, MCP still works** — the provider falls through to
    stdio rather than returning no server at all.
- **`byo` / `direct-login` users no longer get a credential-less stdio server when
  the daemon is unavailable.** The credential-injection branch used to test the
  `useDaemon` *setting*; it now tests whether a daemon is *actually serving this
  registration*. Those were the same thing until the daemon could fail to start.
  With the old test, a `byo`/`direct-login` user whose daemon failed to start (or
  who had pressed Stop) got a stdio server with no credentials and no browser to
  fall back on — `*_CREDENTIALS_MISSING` on every single tool call. When the daemon
  *is* serving, `/daemon/auth-credentials` remains the single credential channel and
  secrets are still never duplicated into the child environment.

### Fixed (2026-07-30 daemon lifecycle hardening)

- **A malformed `AIRTABLE_IDLE_PARK_MS` disabled idle parking instead of being
  ignored.** Anything unparseable — `"30m"`, `"1_800_000"`, a stray quote — fell
  through to `0`, and `0` means *never park*. So the env var meant to **tune**
  parking silently **switched it off**, pinning a ~300–600 MB Chromium tree
  resident forever. Unparseable input now returns the 30-minute default; only an
  explicit, well-formed `0` (or negative) disables parking.
- **A cookie-less idle park no longer reads as a stranded browser.** The abort path
  logs "deferred … will retry when idle again" and is genuinely re-armed by the
  busy→idle edge, rather than claiming it is "keeping browser up" forever.
- **The tool-config watcher is awaited at daemon startup.** `startWatching()` only
  assigns its watcher after an internal `await mkdir`, so the un-awaited call let
  `stop()` run `stopWatching()` while the handle was still null. The watcher was
  then created with nobody left to close it, the fs handle kept the process alive
  past shutdown, and `stopDaemon()` waited out its timeout and escalated to
  SIGKILL.

### Fixed (2026-07-30 issue #21 — login reported success without checking who was signed in)

- **`login` declared success on the first 2xx and printed `User: undefined` even
  when it worked** ([#21]). The root cause is counter-intuitive, so state it
  plainly: **`/v0.3/getUserProperties` carries no identity at all.** Its
  *authenticated* 200 body is eight feature-flag booleans
  (`{"gemini":false,"libra":false,…}`) — there is no `userId` in it, anywhere. The
  `data.data.userId` that every probe read was a **phantom field that never
  existed**, which is why the success line printed `undefined` on *successful*
  logins too. The checkmark had never been reporting identity; it was reporting an
  HTTP status and labelling it a user.
  - **Consequence for the reporter:** because any 2xx counted, `login` closed the
    browser roughly 2 s after opening it — before an SSO round trip or a
    hand-typed 2FA code could possibly finish — and then reported success.
  - **The fix:** identity now comes from the page bootstrap, where it actually
    lives (`"sessionUserId":"usr…"` in the served HTML — the SPA reads it there
    and builds its own `/v0.3/user/<usr…>/…` URLs from it). New module
    `src/session-user.js` holds the scrape, the predicate, and the single poll
    loop that `login.js` (×2), `login-runner.js` and `manual-login-runner.js` each
    used to keep a private copy of. Those copies had already drifted — one polled
    60 s while the other three polled 300 s — and that divergence is how #21
    survived this long. All four now poll for the same 5 minutes, which is what
    SSO plus a typed 2FA code actually needs.
- **The identity check is STRICT at the login and health probes, ADVISORY at
  session verify — and that asymmetry is the design, not an inconsistency.**
  - **STRICT** (`login`, the spawned `health-check`): a real `usr…` id is
    *required*. A human is waiting on a green light here, and a false green **is**
    the bug being fixed. A cookieless caller gets `401` from `getUserProperties`,
    so an accepted call carries real signal — but not conclusive signal: the
    reporter demonstrably reached a state where a stale/partial profile cookie was
    still accepted while the session was not usable.
  - **ADVISORY** (`auth._verifySession` at server init): a missing id is logged and
    ignored. The cookie has *already* been accepted over direct HTTP by that point,
    and a missing marker is equally what you see when the wrong page loaded, the
    render had not finished, or Airtable renamed the key. Gating there would turn
    one scrape drift into a total outage of all 72 tools.
  - The same reasoning is why the VS Code extension takes the daemon's verdict as
    given and does **not** add its own "no userId ⇒ signed out" gate: `byo` and a
    parked browser may never have had a page to read an id from.
- **`userId` is never invented and never inherited.** It is dropped on `close()`,
  so a leftover id from a previous login cannot stand in as proof about a session
  it knows nothing about; `byo` reports `(user id unavailable — byo has no page to
  read it from)` instead of a fabricated one. It is read in the same
  `page.evaluate()` that already scrapes the CSRF token rather than via
  `page.content()`, which serializes the entire multi-MB DOM over CDP and throws
  mid-navigation.
- **`direct-login` can now fail with `DIRECT_LOGIN_UNVERIFIED`.** It fires when the
  HTTP login flow completes and a `__Host-airtable-session` cookie **is** present,
  but the page airtable.com then serves carries **no** signed-in user — i.e. a
  session cookie exists while the sign-in never actually completed (an incomplete
  SSO or 2FA step). A cookie alone was previously treated as a completed login;
  that is the same false-green as #21, on the browser-free path. **Remedy:** check
  `AIRTABLE_EMAIL` / `AIRTABLE_PASSWORD` / `AIRTABLE_TOTP_SECRET`, or switch to
  `AIRTABLE_AUTH_MODE=browser`.
  - Deliberately **tri-state**, because getting this wrong breaks working logins:
    `usr…` = signed in, `null` = the page says nobody is, `undefined` = never read.
    **Only the middle case raises the error.** This client does not follow
    redirects, so a perfectly good login whose `GET /` answers `302` hands back an
    empty body; treating that as "signed out" failed successful logins and, through
    `_recoverSession`, fed the dead-session breaker that aborts exactly the long
    unattended jobs this mode exists to serve.
- **`health-check` probes up to three times instead of once.** The marker arrives
  with the page bootstrap, so a single shot reports a healthy session as signed out
  on a slow render — and the extension answers an `expired` verdict by relaunching
  Chrome, so a false red costs a full launch against the single-owner profile.
- **`login-runner` is given 330 s by the extension, matching the runner's own
  5-minute poll.** The previous 120 s default sent it `SIGTERM` mid-poll and threw
  away the diagnostic it was about to print.

### Changed (2026-07-30 `status` and `doctor` now tell you different, true things)

- **`doctor` actually probes the session.** It previously reported all-green for
  precisely the broken profile in #21, because it never checked the session at all.
  It now prints one of `Session: signed in as usr…`, `Session: signed in, user id
  unavailable in this auth mode`, or `Session: NOT signed in — <reason>`, and says
  which route it used (`via the running daemon` / `checked directly`).
  - It **prefers the running daemon** over opening its own browser. The persistent
    profile is single-owner: launching a second Chromium against it collides
    (Chrome exit 21), and auth's lock recovery would then kill the live daemon's
    browser as a "stale holder". Only with no healthy daemon does `doctor` open its
    own.
- **`status` stopped lying in the other direction.** It reported
  `Session: found`/`not found` from the existence of `session.json` — a file
  nothing has written for several versions, so healthy installs read `not found`.
  It now reports what the login flow actually produces (`Browser profile: …`,
  `Daemon: …`) and explicitly claims **nothing** about whether you are signed in:
  those files exist whether or not the login completed. `doctor` is the command
  that can answer that, and `status` now says so.

[#21]: https://github.com/Automations-Project/VSCode-Airtable-Formula/issues/21

### Known limitations (2026-07-25 tool profile safety — standalone CLI users)

- **`LEGACY_CATEGORIES_DEFAULT_ON` is category-granular, not tool-name-granular —
  a *new tool in an already-adopted category* can still be silently regained.**
  This only affects **standalone `airtable-user-mcp` npm/CLI users** with a
  hand-edited or pre-existing `~/.airtable-user-mcp/tools-config.json` on
  `activeProfile: "custom"` — **not** the VS Code extension, whose
  `syncSettingsToFile()` always writes an explicit `true`/`false` for all 71
  tools, so it never hits the absent-key resolution path described below.
  - **Who's affected:** a standalone user who set `activeProfile: "custom"` and
    explicitly turned the **Record Write** category off (`table-write`,
    `field-write`, `view-write`, etc. are equally affected — Record Write is
    just the concrete case that shipped on this branch) before this branch's
    new tools existed in their on-disk config.
  - **What they gain:** on upgrade, `upload_attachment` (new tool) — and
    `create_records`/`update_records` if those also postdate their config —
    resolve their absent `customTools` key to *enabled*, because
    `LEGACY_CATEGORIES_DEFAULT_ON` allowlists the whole `record-write`
    *category* (frozen at the 13 categories that existed when per-tool
    overrides were introduced), not the individual tool names within it. A
    tool with no key at all is judged solely by whether its *category* is
    legacy — it has no way to know the user's config predates the *tool*
    specifically, only the *category*.
  - **What they do NOT gain:** `delete_records` — `record-destructive` is a
    brand-new category on this branch and is correctly excluded from the
    allowlist, so it resolves absent keys to disabled as intended. Only
    record-**write** tools are affected, never destructive ones.
  - **Net effect vs. pre-hardening-pass behavior:** strictly better. Before this
    pass, ALL new tools (including `sync_base` and `delete_records`) resolved
    absent keys to enabled with no category gate at all; this pass closed that
    for every *new category*. The residual is narrower: only new *tools* inside
    a category the user had already adopted (and then explicitly disabled) can
    still slip through.
  - **Remedy:** re-run `manage_tools` (`get_tool_status` to see what's enabled,
    `toggle_tool`/`toggle_category` to turn `upload_attachment` back off if
    unwanted) or hand-edit `~/.airtable-user-mcp/tools-config.json` to add an
    explicit `"upload_attachment": false` entry. The real fix — a frozen
    tool-**name** allowlist alongside (or instead of) the category allowlist —
    is deliberately deferred: it is a semantic change to credential-adjacent
    tool-gating logic and does not belong in the closing commits of a
    pre-merge hardening pass. See the `ponytail:` comment on
    `LEGACY_CATEGORIES_DEFAULT_ON` in `src/tool-config.js`.

### Changed (2026-07-25 tool profile safety, pre-merge hardening pass)

- **`safe-write` no longer includes `sync_base`.** `sync_base` reaches
  destructive operations (`mode=apply` under `policy=mirror` can delete
  tables, fields, views, sections and records), so it never belonged in a
  profile whose own description promises "no deletes". It now lives in
  `full` only; `safe-write` drops from 55 to **54** tools (`read-only` stays
  12, `full` stays 71).
- **`sync` and `recordDestructive` — both new categories on this branch — no
  longer silently widen an existing `custom` profile on upgrade.** A
  pre-existing `~/.airtable-user-mcp/tools-config.json` with
  `activeProfile: "custom"` and no key at all for `sync_base`/`delete_records`
  (because those tools didn't exist when the file was written) previously
  resolved the absent key to *enabled* — so an upgrade alone handed an
  existing custom-profile user two destructive/gated tools they never opted
  into. `enabledToolNames()`'s absent-key resolution is now driven by a
  frozen `LEGACY_CATEGORIES_DEFAULT_ON` allowlist of the 13 categories that
  predate this change: an absent key for `sync`/`record-destructive` now
  resolves to disabled, while every pre-existing category keeps its legacy
  enabled-by-default behavior for absent keys (so a new *tool* added to an
  already-adopted category still "just works"). A future category is safe by
  construction — nothing to remember to update. `toggleTool`/`toggleCategory`
  also now derive their "did this actually change" check from
  `enabledToolNames()` itself (previously a separate, disagreeing rule could
  silently skip the `tools/list_changed` notification when toggling an
  absent-key tool on a legacy config).
- **`sync_base`'s `destructiveHint` is now `true`.** It was `false`, and the
  tool-category comment described `sync_base` as "read-only plan mode" —
  true for 3 of its 5 modes (`plan`/`diff`/`status`) but not for `apply`
  (which mutates the destination and can delete under `policy=mirror` + the
  confirmation flags) or `reconcile` (which updates local mapping state).
  MCP clients that gate tool calls on `destructiveHint` now correctly prompt
  for `sync_base`.

### Fixed (2026-07-25 corporate proxy / TLS)

- **The dead-session circuit-breaker resets on re-authentication.** Once `_sessionDead` latched, `_apiCall` short-circuited every request, and the only production `resetSessionHealth()` callers were the daemon's byo/direct-login credential endpoint and the sync records engine — so a browser-mode session stayed dead until the process restarted. It is now cleared by `close()` (the `/daemon/release-browser` teardown the extension runs before an interactive login) and by a completed initialization that is neither driven by the internal `_recoverSession()` loop nor merely mid-streak — only an already-latched breaker is un-stuck, so a partial failure count still accumulates to the threshold and the breaker keeps bounding recovery storms.
- **`airtable-user-mcp logout` now stops a running daemon** before wiping the browser profile. It previously deleted the profile directory only, leaving the daemon serving the session from memory (and, on Windows, leaving the profile un-deletable because the daemon's Chromium held it open). A removal that genuinely fails is now reported as a failure with a non-zero exit code — the old code printed "No session to clear.", which was the opposite of the truth, since `fs.rm(..., {force:true})` does not throw on a missing directory.
- **`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` are now honoured** by the direct-HTTP transport (`src/http-transport.js` + new `src/proxy.js`). Node's global `fetch` ignores them by design (Node ≥24 needs an explicit `NODE_USE_ENV_PROXY=1`; this package targets Node ≥22), so on a proxy-only network every API call failed while the browser login — which uses the OS proxy — still succeeded, and the auth layer reported the result as `SESSION_INVALID`. undici's `EnvHttpProxyAgent` is now attached as the fetch dispatcher whenever those variables are set, with `NO_PROXY` bypass matching handled by the agent itself. `undici` is an **optionalDependency**, lazy-loaded like `patchright`/`otpauth`/`impit`: if it is missing, the transport logs one actionable warning and behaves exactly as before. Browser-free login (`AIRTABLE_AUTH_MODE=direct-login`) uses the same dispatcher.
- **Network errors are diagnosable.** undici reports every network/TLS failure as `fetch failed` with the real reason buried in `err.cause`; the cause chain is now unwrapped into the returned error, and certificate failures ("TLS certificate rejected …") name `NODE_EXTRA_CA_CERTS` while an unreachable network with no proxy configured names `HTTPS_PROXY`.

#### Known limitations (tracked and accepted)

- **TLS interception needs `NODE_EXTRA_CA_CERTS`.** Node uses its own bundled CA list, not the OS trust store, so a proxy that re-signs HTTPS with a private root is rejected even when routing works. **Workaround:** `NODE_EXTRA_CA_CERTS=/path/to/corp-root.pem` in the environment that starts the server (the VS Code extension spawns the daemon with the full inherited environment, so setting it before launching VS Code is enough). Not fixed in code: Node exposes no supported OS-trust-store API.
- **`AIRTABLE_HTTP_CLIENT=impit` ignores the proxy environment.** impit takes an explicit `proxyUrl` and has no `NO_PROXY` support, so a partial implementation would be misleading. **Workaround:** use the default `fetch` client behind a proxy.
- **`ALL_PROXY` is not honoured** (undici's env contract does not include it). Setting it alone logs a warning pointing at `HTTPS_PROXY`.

### Fixed (2026-07-25 sync column-visibility)

- **`sync_base mode=diff`/`mode=apply` — column-visibility comparison no
  longer produces a false negative on an absent `visibility` key.**
  Airtable's internal API omits the `visibility` key entirely for a visible
  column in some responses (absent key = visible; visibility is only ever
  explicitly `false` for a hidden column) — `client.js`'s `getView` has
  always honoured this correctly, but `sync/remap.js`'s
  `canonicalizeViewConfig` (feeds `mode=diff`'s classified compare) and
  `sync/apply.js`'s `applyViewConfig` columns facet both treated an absent
  key as **hidden**, backwards from `getView`'s semantics. A source column
  returned without the key therefore canonicalized as hidden, which
  **matched** a dest column explicitly `false` and reported convergence —
  silently masking real column-visibility drift — and `apply` never
  re-showed that column on the destination. All four read sites
  (`client.js`'s `getView` + `_showColumnsWithRetry`, `sync/apply.js`,
  `sync/remap.js`) now share one predicate, `isColumnVisible()` in the new
  `src/column-visibility.js`, so the semantics cannot re-diverge.
  **This is a correctness fix that surfaces previously-hidden drift, not a
  regression:** a base pair previously reported `converged` or `identical`
  by `mode=diff` may correctly report column-visibility drift on the next
  run for any column whose source `columnOrder` entry omits `visibility`;
  re-run `mode=apply` to converge it.

### Fixed (2026-07-09 field-ref & upload bug report)

- **`download_base_formulas` / `download_formula_field` now emit real field names.** Airtable's internal API stores formulas with opaque `{column_value_fldXXX}` refs; downloads previously wrote them verbatim, producing unreadable files that Airtable rejected on re-upload ("Unknown field names: column_value_…"). Field refs are now resolved to `{Field Name}` (Airtable's native syntax) via a base-wide id→name map (`src/formula-refs.js`); an unknown id — or a name that cannot round-trip (contains braces, or is itself shaped like a ref token, e.g. a field literally named `fldXXX…`) — falls back to the `{fldXXX}` id form, which the write API accepts. Non-field placeholder tokens (e.g. n8n's `{ACCOUNT_TITLE_PLACEHOLDER}`) never match the fld-id pattern and pass through verbatim.
- **Formula writes accept the legacy `{column_value_fldXXX}` form.** `create_formula_field`, `update_formula_field`, `update_field_config`, `create_field`, and `validate_formula` now normalize `{column_value_fldXXX}` → `{fldXXX}` at the write boundary (`normalizeFieldType` + `validateFormula`), so `.formula` files downloaded before this fix round-trip without manual rewriting.
- **Daemon `/mcp` no longer 406s lenient clients.** Two-part fix: (1) `enableJsonResponse: true` — the endpoint is stateless (a fresh Server per request, nothing streamed mid-call), so POSTs are answered as plain JSON instead of an SSE stream; (2) a Postel shim upgrades an incomplete `Accept` header (e.g. curl, n8n HTTP nodes, hand-rolled `fetch` sending only `application/json`) to the spec-required `application/json, text/event-stream` before the SDK's 406 check, instead of failing the call. (Spec-conformant clients are unaffected.)
- **`list_fields` is lightweight by default**: returns `{ id, name, type }` per field; the full `typeOptions` (formula dependency graphs, select choice maps — ~350K chars on a wide table, past the MCP response window) is now opt-in via `includeOptions: true`.

### Added

- **`sync_base mode=plan` and `mode=apply` now run as background jobs** (`src/sync/job-status.js`): both were minutes-long and synchronous on real/view-heavy bases (plan snapshots every view's config on both bases; apply runs the whole schema phase before backgrounding records) — long enough that the MCP call returned `Connection closed` even though the work completed and persisted server-side. Both now return `{ jobId, status:"running" }` immediately and run detached; poll `mode=status` with the planId for phase progress (`planning → schema → records → done`/`failed`), with pid-liveness so a job whose worker died is reported failed with resume advice (not stuck "running"). `mode=diff`/`mode=reconcile` stay synchronous. `mode=status` returns a structured `{ planId, phase, status, recordsMapped, planDigest?, schemaResult?, recordsResult? }`. *(Live-verified: `planJob` returns in 3 ms; a ~2.3-min plan completes in the background and `mode=status` reports `done` with the digest.)* Note: `FIELD_MAP_INVALID`/`APPLY_LOCKED` now surface via `mode=status` (`phase:"failed"`) instead of synchronously, since apply runs in the background.
- **Direct-HTTP transport + browser-free auth modes** (`AIRTABLE_AUTH_MODE`, `AIRTABLE_HTTP_CLIENT`): Airtable API calls no longer run inside a headless Chrome page — they go through a direct node HTTP transport (`src/http-transport.js`; `fetch` by default, opt-in Chrome-TLS-impersonation via `impit` behind `AIRTABLE_HTTP_CLIENT=impit`). The browser is demoted to login/credential-capture only, which removes the class of failures where the browser was both auth store and transport (profile-lock crashes, single-profile no-parallelism, session death during long applies). Three credential modes:
  - `browser` (default, unchanged): patchright login mints + refreshes the session; all calls run direct-HTTP with the captured cookies. Backward-compatible — `new AirtableAuth()`, the daemon, and the extension are untouched.
  - `AIRTABLE_AUTH_MODE=byo`: **cookie-only, no browser**. Reads a session cookie from `AIRTABLE_COOKIE` or `~/.airtable-user-mcp/credentials.json` (`{cookie, csrf?}`); auto-scrapes the CSRF token from an authenticated page if not supplied. Log in once anywhere, paste the cookie, run with zero Chrome. *(Live-verified: 27 MB read + field create/delete with no browser launched.)*
  - `AIRTABLE_AUTH_MODE=direct-login`: **browser-free login** via `impit` + `otpauth` TOTP — replays Airtable's login flow over HTTP (`GET /login` → `getLoginTypeForEmail` → `login` → `verify2faCode`) from `AIRTABLE_EMAIL`/`AIRTABLE_PASSWORD`/`AIRTABLE_TOTP_SECRET` (or `~/.airtable-user-mcp/login.json`). Built + unit-tested; live verification pending real credentials. SSO accounts fall back to `browser` mode.
  - Also: dropped the (live-proven unnecessary) `secretSocketId` browser-navigation capture that added ~8s to the first mutation; and `sync_base mode=status` now returns the record-sync result as a structured `result` object + `recordsMapped` count instead of a JSON blob stringified into `summary`.
- **`upload_attachment`** (record-write category): new MCP tool for URL-based attachment uploads into `multipleAttachments` fields. Accepts `appId` + `updates[]` (`rowId`, `columnId`, `url`, optional `filename`). Fetches each URL's bytes and appends to the target cell via the existing 5-step multipart upload flow. Per-update isolation: individual fetch/upload failures are collected in `failed` and do not abort the rest. The general `update_records` tool cannot write attachment cells; use `upload_attachment` instead.
- **Scalar field retypes** (`sync_base mode=apply`): a matched field whose **scalar** type diverges from source is now retyped to match (via `updateFieldConfig`), gated by a new `confirmRetypes` param (boolean, default `false`). Without it the field is kept and a `RETYPE_GATED` warning is emitted; the applied count surfaces as `retyped`. Non-scalar retypes (either side computed/link/attachment) stay `RETYPE_DEFERRED`; select retypes converge their choice map on re-sync like created selects; per-field failures are continue-on-failure (`RETYPE_FAILED`); primary-field retypes remain the separate `reconcilePrimary` path. This is the last schema-drift category sync can fix (records data migration remains `pruneRecords`/Pass 1).
- **View-section orphan deletion** (`sync_base mode=apply`): completes the M4 deletion story — under `mirror`+`confirmDeletions`, dest-only sidebar view-sections (a section name absent from the source) are now deleted by `pruneSchema` (step 0, before views; `deleteViewSection` auto-promotes any contained views to top-level, so a promoted orphan view is then caught by the view step). Gated by `confirmDeletions` like fields/views (NOT `confirmTableDeletions`); counts into `schemaDeleted`; continue-on-failure (`SCHEMA_DELETE_FAILED`). The snapshot now captures the section id, and `mode=diff` compares sections by name+viewNames (ignoring the id) so semantically-identical sections no longer show as a spurious not-synced diff.

### Fixed

- **Chrome profile-lock auto-recovery** (`src/profile-lock.js`): a crashed/leaked Chrome that keeps the MCP-exclusive persistent profile locked used to make every browser-mode launch fail with exit code 21 until the zombie was killed by hand. `_doInit` now detects the lock failure, kills the stale Chrome/Edge process(es) holding *our* profile dir (win32 CIM+taskkill, posix pkill — best-effort, never throws), and retries the launch once. Reactive only (fires after actually hitting the lock, never proactively), so it can't kill a healthy instance. Live-verified against a real exit-21. `byo`/`direct-login` modes launch no browser and never hit this path.
- **Sync hardening audit** (`sync_base`, 25 commits, ~100 new regression tests): full multi-agent audit of the sync engine with adversarially verified findings, all fixed:
  - *Identity & concurrency*: `mode=plan`/`mode=diff` no longer wipe the persisted `idmap.records`/`idmap.attachments` (previously every re-plan destroyed the record identity map → mass duplication on the next apply). A per-pair `apply.lock` (pid-liveness, held until the background records job settles) refuses concurrent applies (`APPLY_LOCKED`); `mode=reconcile` takes the same lock. Journal resume is now reachable: a journal with ≥1 done action bypasses the drift guard (`RESUME_DRIFT_BYPASS`). Background job files carry the worker `pid`; `mode=status` reports a dead-pid `running` job as failed instead of `running` forever.
  - *Policy contracts*: Pass 2 (links) and attachments now honor `conflicts=dest-wins` for pre-existing rows (rows created by the plan are tracked resume-durably in the records journal and always get links/attachments). Mirror now propagates **source-side record deletions** (stale idmap entries no longer shield dest rows; truncation-guarded; still gated by `confirmDeletions`). Cells cleared on source propagate as explicit nulls under source-wins (never to computed dest fields). `reconcilePrimary` retypes of a pre-existing primary are gated behind `confirmRetypes`, and computed primaries are written in the writable options shape.
  - *Convergence*: matched link fields no longer emit a phantom `updateField` on every plan (and real link updates ship writable, remapped options); gated/deferred actions are no longer journaled `done`, so re-runs with `confirmRetypes:true` (or after a ref becomes resolvable) actually execute; forward-referenced link/computed fields retry within the run; reverse-link adoption matches the exact `symmetricColumnId` pair (no cross-wiring, cross-run safe); views match and adopt by (name, **type**); new select fields register their real choice map so first-run records write select cells; multiSelect/multiCollaborator and all other array-shaped cells are consistently deferred on the update path (internal type spellings recognized); collaborator `usr` ids pass through view-filter remap (they are Airtable-global).
  - *Data safety*: attachment-fallback dedupe key is now scoped to the destination cell (`row|field|filename|size`) — previously any later record carrying a same-named same-size file silently got an empty cell forever; record snapshots avoid filtered views and mark unavoidably-filtered tables as truncated (`SNAPSHOT_VIEW_FILTERED`, no prune); `mode=reconcile`'s existence-prune is truncation-guarded (no more false prunes → duplicates in >1000-row tables); truncation detection counts actually-fetched rows; the dest primary is never emitted as a deletable orphan; one failed view fetch no longer aborts the record-filter restore or blocks prune.
  - Capture-gated deferrals (mitigated, not yet fixed): unfiltered/paginated table reads (`readQueries` non-view source) and array-cell value updates on existing records (multiSelect/collaborator edits after creation).

- **Record-truncation safety** (`sync_base mode=apply`): the records snapshot reads each table at a hard 1000-row cap (the internal `readQueries` endpoint has no pagination — verified: a larger `limit` is rejected and no offset param is honored). Previously, under `mirror`+`confirmDeletions`, `pruneRecords` could delete a legitimate dest record whose source counterpart fell beyond the 1000-row window, treating it as a false orphan (silent data loss). Now any table whose snapshot hits the cap on **either** base is skipped by `pruneRecords` (`RECORDS_TRUNCATED_PRUNE_SKIPPED`), and each truncated table emits a `RECORDS_TRUNCATED` warning so the partial copy is visible. Actual >1000-row read pagination is a follow-up (capture-gated).

### Security

- **Hardening round-2** (audit findings #10, #28): `auth.js` no longer logs any portion of the CSRF token to stderr (even a 15-char prefix was a secret leak to logs), and the ngrok tunnel's `forwards_to` dashboard label no longer embeds the local daemon port. (The 2026-06-12 audit's HIGH tier was already fixed; a verification sweep of the remaining MEDIUM/LOW backlog found most either already fixed, theoretical, or requiring a redesign/decision — these two were the clean, surgical wins.)
