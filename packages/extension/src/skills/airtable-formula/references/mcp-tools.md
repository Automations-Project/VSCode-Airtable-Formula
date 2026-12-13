# Airtable MCP — Tools Guide

> **Server**: airtable-user-mcp v2.4.x  |  **Protocol**: MCP (JSON-RPC 2.0)
> **Tools**: 73 tools across 17 categories + `manage_tools`

---

## Which MCP to Use

Two MCPs are available and designed to work together:

| Task | Which MCP |
|------|-----------|
| **Read records** (snapshot, up to 1000/call, works on lookup fields) | **airtable-user-mcp** `query_records` |
| **Search records** by text (including values from lookup fields) | **airtable-user-mcp** `query_records` with `search` param |
| **Duplicate records** | **airtable-user-mcp** `duplicate_records` |
| Create / update / delete **records** (full REST CRUD) | **Official** `mcp.airtable.com` |
| List all bases you have access to | **Official** `mcp.airtable.com` |
| Create / rename / delete **tables** | **airtable-user-mcp** |
| Create / update / delete **fields** (including formula fields) | **airtable-user-mcp** |
| **Validate a formula** before applying it | **airtable-user-mcp** |
| Configure **views** (filters, sorts, groups, column order) | **airtable-user-mcp** |
| Manage **view sections** (sidebar grouping) | **airtable-user-mcp** |
| Manage **form metadata** and submission notifications | **airtable-user-mcp** |
| Manage **extensions / blocks** | **airtable-user-mcp** |
| Manage **record templates** | **airtable-user-mcp** |
| **Diagnose why calls are failing** (daemon down? session dead? browser busy? credentials missing?) | **airtable-user-mcp** `manage_daemon` `action=doctor` (a verdict and a fix per check), or `action=status` (raw state) |

### Common combined workflow
```
1. Use airtable-user-mcp to create tables, fields, and views (schema setup)
2. Use Official MCP to populate records (data CRUD)
3. Use airtable-user-mcp to refine view filters/sorts after data is in
4. Use airtable-user-mcp query_records to read/search data (especially lookup fields)
```

### Authentication
- **Official MCP**: requires a Personal Access Token (PAT) or OAuth — configure in IDE MCP settings
- **airtable-user-mcp**: uses a browser session (login once via the VS Code extension) OR uses a PAT if configured via the extension's Official Airtable MCP panel

---

## airtable-user-mcp Tool Reference

All tools accept an optional `debug: true` parameter to include raw Airtable responses.
Most schema tools require `appId` (e.g. `"appXXX"`) as their first parameter.

---

### Category 1: Read / Inspect (10 tools)

Read-only. Safe to call at any time. Always call a read tool before mutating.

| Tool | When to Use |
|------|-------------|
| `get_base_schema` | Full schema of all tables, fields, and views. Use first when exploring an unknown base. |
| `list_tables` | Lightweight table ID + name listing. Prefer over `get_base_schema` when you only need table names. |
| `get_table_schema` | Full schema for one table (fields + views). Use when you know the table. |
| `list_fields` | All fields with id, name, type (lightweight). Pass `includeOptions: true` for full typeOptions, or use `get_table_schema`. Call before creating formulas or mutations. |
| `list_views` | All views with IDs, names, types. Call before modifying views. A Gantt view is listed with type `block`. |
| `get_view` | Live view state: filters, sorts, groups, column order, frozen cols, color config. |
| `lint_airtable_code` | Offline static check of a formula, Scripting-extension script or automation script (`language`: `formula` / `script` / `automation`). Needs no base, login or browser, so it always answers. Run it first, fix every error, then call `validate_formula` when a base is available. |
| `validate_formula` | **Always call before** `create_formula_field` or `update_formula_field`. Returns validity + result type. When invalid, Airtable gives no reason: the reply adds `diagnostics` (offline linter), `unknownFields` (`{Field}` refs matching no field) and `details` if Airtable sends them. |
| `list_view_sections` | List sidebar view sections (groups) in a table. |
| `list_record_templates` | List record templates defined in a table (fresh read): `id`, `name`, `description`, `createdTime`, `cellObjectsByColumnId`, `visibleColumnIds`. |

---

### Category 2: Record Read (1 tool)

Reads resolved record data via the internal readQueries endpoint. Bypasses REST API limitations — see [REST API Limitations](#rest-api-limitations) below.

| Tool | When to Use |
|------|-------------|
| `query_records` | Read up to 1000 records from a view. Pass `search` for case-insensitive text matching across all field values including lookup fields, formula fields, and multi-select arrays. Increase `limit` (max 1000) to widen the search window. |

#### query_records — search parameter
```json
{
  "appId": "appXXX", "tableId": "tblXXX", "viewId": "viwXXX",
  "search": "john",
  "limit": 500
}
```
Returns only records where at least one field value contains "john" (case-insensitive).
Works on text, number, formula, **lookup**, rollup, and array (multi-select) fields.

---

### Category 3: Table Write (9 tools)

Non-destructive table and record-template operations.

| Tool | When to Use |
|------|-------------|
| `create_table` | Create a new table with initial fields. |
| `rename_table` | Rename an existing table. |
| `create_record_template` | Create a record template (pre-filled row). |
| `rename_record_template` | Rename a record template. |
| `update_record_template_description` | Set or clear a template's description. |
| `set_record_template_cell` | Set a field value in a record template. |
| `set_record_template_visible_columns` | Choose which fields are visible when using a template. |
| `duplicate_record_template` | Clone an existing record template. |
| `apply_record_template` | Stamp a template onto a new record. The reply has no record id (Airtable returns none): find the record with `query_records`. |

---

### Category 4: Table Destructive (2 tools)

⚠️ Always confirm with the user before calling.

| Tool | When to Use |
|------|-------------|
| `delete_table` | Permanently delete a table and all its records. |
| `delete_record_template` | Delete a record template. |

---

### Category 5: Field Write (7 tools)

Non-destructive field operations.

| Tool | When to Use |
|------|-------------|
| `create_field` | Create any field type (text, number, checkbox, formula, rollup, lookup, count, …). `dateFormat`: `Local`/`Friendly`/`ISO`/`US`/`European`, any case (`US`/`European` unverified). `rating` needs no options. Reply: `type` (as asked) + `storedType` (internal name, only when different; never pass it back). |
| `create_formula_field` | Shorthand for creating a formula field. |
| `update_formula_field` | Update the formula text of an existing formula field. |
| `update_field_config` | Update config of any field type — computed (rollup, lookup, count, formula) or non-computed (singleSelect, multipleSelects, number, date, …). `dateFormat` is accepted in any case (`iso` is sent as `ISO`). |
| `rename_field` | Rename a field. |
| `update_field_description` | Set or clear a field's description/documentation. |
| `duplicate_field` | Clone a field. Pass `duplicateCells: true` to copy values too. |

#### Required Workflow: Formula Creation
```
1. list_fields          → check field names and types
2. validate_formula     → verify syntax and result type
3. create_formula_field → create only if validation passes
```

#### Required Workflow: Formula Update
```
1. list_fields          → get the fieldId
2. validate_formula     → validate new formula text
3. update_formula_field → apply if valid
```

#### typeOptions Reference
| Field Type | typeOptions |
|------------|-------------|
| formula | `{ formulaText: "IF({A},1,0)" }` |
| rollup | `{ relationColumnId: "fldLINK", foreignTableRollupColumnId: "fldTARGET", formulaText: "SUM(values)" }` — **formulaText required**. Old keys `fieldIdInLinkedTable`/`recordLinkFieldId` are auto-translated. |
| lookup | `{ relationColumnId: "fldLINK", foreignTableRollupColumnId: "fldTARGET" }` — old keys auto-translated. |
| count | `{ recordLinkFieldId }` |
| singleSelect | `{ choices: [{ name: "Option A", color: "blue" }], default: "selXXX" }` |
| multipleSelects | `{ choices: [{ name: "PC", color: "blue" }, { name: "Xbox", color: "cyan" }], default: ["selXXX"] }` |
| text, multilineText, number, checkbox | omit typeOptions entirely (passing `{}` causes 422) |

#### Working with Select Choices
Pass choices as an array of `{ name, color? }` objects — IDs are auto-generated for new choices.
Color names (confirmed from API): `"blue"`, `"cyan"`, `"teal"`, `"green"`, `"yellow"`, `"orange"`, `"red"`, `"pink"`, `"purple"`, `"gray"`.
Set a default: `"default": "selXXX"` (string) for singleSelect, `"default": ["selXXX"]` (array) for multipleSelects.

To **add choices without losing existing ones**, call `get_table_schema` first to get existing choice IDs, then pass the full merged list:
```json
{ "choices": [
    { "id": "selXXXXXXXXXXXXXX", "name": "Existing Choice" },
    { "name": "New Choice", "color": "pink" }
] }
```
Choices **not** in the list are deleted. Omitting `id` creates a new choice.

---

### Category 6: Field Destructive (2 tools)

⚠️ Always confirm with the user before calling.

| Tool | When to Use |
|------|-------------|
| `delete_field` | Delete a single field. Requires `fieldId` + `expectedName` (exact match). Auto-checks dependencies first; with dependents nothing is deleted and the reply is a short refusal (`reason`, `dependents`, `dependentCount`, `hint`; raw graph only with `debug`). Set `force: true` only after user reviews them. |
| `delete_fields` | Delete multiple fields in one call. Each entry needs `fieldId` + `expectedName`. Partial results always returned. Without `force` only fields that really have dependents are refused, each with its own `dependents`. Pass `checkpointFile` to save progress (`remaining` = fields not yet settled; refused fields are recorded when the call ends) so a batch can be resumed if interrupted. |

---

### Category 7: View Write (19 tools)

Non-destructive view creation and configuration.

#### Creating & Cloning
| Tool | When to Use |
|------|-------------|
| `create_view` | Create a view. Types: `grid`, `form`, `kanban`, `calendar`, `gallery`, `timeline`, `levels` (list), `gantt` (created and stored by Airtable as type `block`; its date fields cannot be set by this tool). |
| `duplicate_view` | Clone a view with all its config (filters, sorts, field visibility). |
| `rename_view` | Rename a view. |
| `update_view_description` | Set or clear a view's description. |

#### Configuring Data Display
| Tool | When to Use |
|------|-------------|
| `update_view_filters` | Set filter conditions. Supports AND/OR conjunctions. |
| `apply_view_sorts` | Set sort conditions. Pass `[]` to clear. |
| `update_view_group_levels` | Set grouping. Pass `[]` to clear. |
| `update_view_row_height` | Row height: `small`, `medium`, `large`, `xlarge`. Taller rows are how cell text wraps on a grid view (grid views have no cell-wrap setting). |
| `set_view_cover` | Set gallery/kanban cover field. |
| `set_view_color_config` | Set row coloring rules. |
| `set_view_cell_wrap` | `shouldWrapCellValues` (true to wrap, false to truncate) is the cell-wrap setting. `shouldWrapCellValues` does not exist on grid views (refused before any request), was refused by Airtable on a gallery view in one test (2026-12-11), and was recorded working on a kanban or gallery view in April 2026; which view types accept it is not known. Grid views have no cell-wrap setting: cell text wraps there when rows are taller (use `update_view_row_height`). `shouldAutoWrapHeaders` wraps the header row (recorded on a grid view; this server has not sent it to Airtable yet). Pass at least one. With both parameters on a grid view, the header setting is applied, the cell-wrap request is not sent and the reply says so; on another view, when the second request fails, the error says which setting was applied and which was not. |
| `set_calendar_date_columns` | Set the date columns for calendar views. |

#### Column Layout
| Tool | When to Use |
|------|-------------|
| `show_or_hide_view_columns` | Show or hide specific columns by field ID. |
| `show_or_hide_all_columns` | Show or hide every column at once. |
| `set_view_columns` | **One-shot reset**: hides all, then shows only specified IDs in order. Prefer this for fresh view setup. |
| `reorder_view_fields` | Reorder by overall index (visible + hidden). Primary field always stays at 0 and cannot be moved; 1 is the first position after it. |
| `move_visible_columns` | Move visible columns to a target index. ⚠️ See critical behavior below. |
| `move_overall_columns` | Move any column (visible or hidden) to a target overall index. |
| `update_frozen_column_count` | Set how many leftmost columns are frozen. |

#### `move_visible_columns` — Critical Behavior
The API moves a block of columns but **preserves their existing relative order** — input array order is ignored. For a specific sequence, make one call per column:
```
// ❌ WRONG — array order ignored:
move_visible_columns({ columnIds: ["fldC","fldA","fldB"], targetVisibleIndex: 1 })
// Result: fldA, fldB, fldC  (original relative order kept)

// ✅ CORRECT — one column at a time:
move_visible_columns({ columnIds: ["fldC"], targetVisibleIndex: 1 })
move_visible_columns({ columnIds: ["fldA"], targetVisibleIndex: 2 })
move_visible_columns({ columnIds: ["fldB"], targetVisibleIndex: 3 })
```

#### Filter Syntax
```json
{
  "filterSet": [
    { "columnId": "fldXXX", "operator": "contains", "value": "test" },
    { "columnId": "fldYYY", "operator": "isEmpty" }
  ],
  "conjunction": "and"
}
```

Available operators: `contains`, `doesNotContain`, `is`, `isNot`, `isEmpty`, `isNotEmpty`,
`isGreaterThan`, `isLessThan`, `isGreaterThanOrEqualTo`, `isLessThanOrEqualTo`,
`isWithin`, `isAfter`, `isBefore`, `hasAnyOf`, `hasAllOf`, `hasNoneOf`

#### Relative Date Filters (`isWithin`)
```json
{ "columnId": "fldXXX", "operator": "isWithin",
  "value": { "mode": "pastWeek", "timeZone": "UTC",
              "shouldUseCorrectTimeZoneForFormulaicColumn": true } }
```
Valid `mode` values: `pastWeek`, `pastMonth`, `pastYear`, `nextWeek`, `nextMonth`, `nextYear`,
`thisCalendarMonth`, `thisCalendarYear`, `pastNumberOfDays` (+ `numberOfDays`), `nextNumberOfDays` (+ `numberOfDays`).
Do **NOT** use `exactDate`, `thisMonth`, or `thisYear` — these are rejected by the API.

---

### Category 8: View Destructive (1 tool)

⚠️ Cannot delete the last view in a table.

| Tool | When to Use |
|------|-------------|
| `delete_view` | Permanently delete a view. |

---

### Category 9: View Sections (3 tools)

Manage the sidebar view groupings (sections/folders).

| Tool | When to Use |
|------|-------------|
| `create_view_section` | Create a new sidebar section. |
| `rename_view_section` | Rename a sidebar section. |
| `move_view_to_section` | Move a view into a sidebar section, or out of it (`targetSectionId` omitted or `null`). At the top level the server assumes sections come first (Airtable refused index 0 and accepted index 2; the rule was never recorded): a top-level move of a view refused at an index below the number of sections is retried once at the number of sections. |

---

### Category 10: View Sections — Destructive (1 tool)

| Tool | When to Use |
|------|-------------|
| `delete_view_section` | Delete a sidebar section (views inside are NOT deleted). |

---

### Category 11: Form Metadata (2 tools)

Configure legacy form views (public-facing, so gated separately from other view-write ops).

| Tool | When to Use |
|------|-------------|
| `set_form_metadata` | Set form title, description, cover, and field labels. |
| `set_form_submission_notification` | Configure who gets notified on form submission. |

---

### Category 12: Extension Management (7 tools)

| Tool | When to Use |
|------|-------------|
| `create_extension` | Register a new extension. Returns `blockId` needed for installation. |
| `create_extension_dashboard` | Create a dashboard page. Returns `pageId`. |
| `install_extension` | Install extension onto a page. Requires `blockId` + `pageId`. |
| `update_extension_state` | Enable or disable an extension (`enabled` / `disabled`). |
| `rename_extension` | Rename an installed extension. |
| `duplicate_extension` | Clone an extension to a dashboard page. |
| `remove_extension` | **⚠️ DESTRUCTIVE** — Remove an extension from a dashboard. |

#### Required Workflow: Extension Installation
```
1. create_extension           → get blockId
2. create_extension_dashboard → get pageId
3. install_extension          → install onto page
```

---

### Category 13: Record Write (4 tools)

| Tool | When to Use |
|------|-------------|
| `duplicate_records` | Duplicate records within the same table, as Airtable's own "Duplicate record" does: Airtable copies every field it copies in its UI, attachments included, one request per record. Pass `viewId` (the view the copies are added to) + `sourceRowIds`. The reply is `{ duplicated: [{ sourceRowId, newRowId }], failed, skippedAttachments? }` (before version 2.7.4 `duplicated` was `true`, with `count` and `rowIds`). A `failed` entry is `{ sourceRowId, error, possiblyCreatedRowId? }`: `possiblyCreatedRowId` marks a request that got no definite answer (no answer, or a status of 500 or above), so that row may exist. `skippedAttachments` lists, per record, the attachments Airtable did not copy. The copy is added where a new record lands: the request leaves out the position in the view and the select cell that Airtable's web app also sends, and this has not been tried against Airtable. |
| `create_records` | Create one or more records via `cellValuesByColumnId` (computed fields are read-only — omit them). Prefer this over the Official MCP when a source field needs a value the Official MCP can't write. Cells are checked first when the schema can be read (select: choice id or exact choice name; multi-select: array of those); a row Airtable refused wrote nothing, and a failed entry with `mayExist: true` (no answer came back, or a status of 500 or above) carries the `rowId` that was sent: that row may exist. |
| `update_records` | Update primitive / single-select cells via `cellValuesByColumnId`. Cells are checked first: a select takes a choice id or an exact choice name. Does NOT set multiple-select, attachment, linked-record or multiple-collaborator cells (a single collaborator cell is written) — such a row is refused before sending (`create_records` sets multi-select on a new record; `upload_attachment` adds files; otherwise use an Official MCP record update). A row that fails part-way lists `writtenColumnIds` / `failedColumnId` / `notAttemptedColumnIds` (and `failedCellMayHaveBeenWritten: true` when the failing request got no answer or a status of 500 or above). |
| `upload_attachment` | Set a `multipleAttachments` cell by URL — Airtable fetches the URL server-side. The only tool that can write attachment cells; `update_records` cannot. |

Date fields: send `YYYY-MM-DD` or an ISO 8601 timestamp with `Z` or an offset; a bare date is written as midnight UTC.

---

### Category 14: Record Destructive (1 tool)

⚠️ Always confirm with the user before calling.

| Tool | When to Use |
|------|-------------|
| `delete_records` | Batch-delete one or more records from a table in a single call. |

---

### Category 15: Sync (1 tool)

⚠️ `mode=apply` mutates the destination base and can be destructive — always confirm with the user first, especially with `policy=mirror`.

| Tool | When to Use |
|------|-------------|
| `sync_base` | Copy a base's schema, views, and records to another base. `mode=plan`/`diff`/`status` are read-only; `mode=apply` mutates the destination and, with `policy=mirror` plus the confirmation flags (`confirmDeletions`, `confirmTableDeletions`, `confirmRetypes`), can delete tables, fields, views, sections and records; `mode=reconcile` updates local mapping state. `mode=apply` / `mode=reconcile` refuse the same base as source and destination (`SAME_BASE`). Typical flow: `mode=diff` to review, `mode=plan` to generate a curatable changeset, `mode=apply` to execute it. |

### Category 16: Daemon Control (1 tool)

Administers the MCP server process itself — nothing here touches Airtable data.
`action=status` and `action=doctor` can be called in every profile; where the `daemon` category is off, the tool is listed with only those two actions. The control actions (`start`, `restart`, `stop`, `tunnel_enable`, `tunnel_disable`, `token_rotate`) need the `daemon` category, which is on only in the `full` profile (off by default for `custom`), and are refused with a message that says so in any other profile. If you need one, tell the user: the Start / Stop buttons in the editor's Airtable dashboard or `npx airtable-user-mcp daemon start` / `daemon stop` do the same. Do not try to enable the category yourself.

| Tool | When to Use |
|------|-------------|
| `manage_daemon` | **Reach for `action=status` FIRST when tools start failing.** It is read-only and reports whether a daemon is running and whether this process is it, the transport, uptime, version, tunnel URL, and the live session state — `sessionDead`, the last circuit-breaker trip *including Airtable's own response body*, and the browser/auth busy queue, and (in `byo` / `direct-login` mode) `session.credentials`: where the credentials come from (`memory`, `environment`, `secret-store`, `plaintext-file`, `none` or `unknown`; never a value) and, in `direct-login` mode, `session.loginBudget`: the login state shared by every process on the machine and kept across restarts (failed password submissions in the last hour, `exhaustedUntil`, and `notBefore` with `notBeforeKind`, a wait such as one set by Airtable's bot protection), which `session.login` (one process's memory) loses on a restart; also in `direct-login` mode, `session.sessionCache`: whether the opt-in saved login session (`AIRTABLE_SESSION_CACHE`) is on (`mode`), whether this process runs on a saved session or saved one after its login (`state`: `off`, `none`, `restored`, `saved` or `not-saved`), where it is kept (`backend`) and a short `note`, never a value. That is how you tell "daemon gone" from "session dead" from "browser busy" instead of guessing or retrying blindly. If a call fails with `SESSION_INVALID: the saved session could not be checked ... it was kept and no login was attempted`, Airtable could not be reached or is throttling; nothing was changed. Do not ask the user to re-enter credentials: wait and call again, or call `manage_daemon` with `action="doctor"`. **`action="doctor"` is the interpreted version: when an Airtable call fails for an authentication or daemon reason (`SESSION_INVALID`, `*_CREDENTIALS_MISSING`, `DAEMON_STOPPED`, `LOGIN_*`, `CREDENTIALS_REJECTED`, a daemon that is not running), call `manage_daemon` with `action="doctor"` first.** It runs eight checks (`lockfile`, `daemon`, `spawn-entry`, `version`, `stop-sentinel`, `config`, `credentials`, `session`), each `pass` / `warn` / `fail` / `skip` with what to do; it is read-only and sends nothing to Airtable unless you also pass `probe=true`, which tests the login for real (in browser mode that can open a browser). **If a call fails with `CREDENTIALS_REJECTED`, `LOGIN_BLOCKED` or `LOGIN_BUDGET_EXHAUSTED`, stop retrying and tell the user:** the server has stopped sending the saved credentials to Airtable on purpose, each message ends `Do not retry: …` with what to ask the user (check the Airtable email, password and 2FA secret and save them again; fix the blocked account; or wait for the time given), and retrying cannot help. Five failed password submissions in an hour stop every login from the machine until the oldest is an hour old, and nothing lifts that earlier, not even saving the credentials again. A `LOGIN_CHALLENGED` that says `Do not retry` is final in the same way; while it only names a time, and for `LOGIN_BACKOFF`, wait until then and do not repeat the call in a loop. A bot-protection challenge (`DIRECT_LOGIN_NO_CSRF` on the login page, `DIRECT_LOGIN_CHALLENGED`, or a `LOGIN_BACKOFF` that says Airtable's bot protection challenged an earlier attempt) is Airtable's decision about this machine's network address and client: the wait is saved, shared by every process and survives a restart (restarting does not shorten it; `session.loginBudget.notBefore` shows when it ends), so report it to the user instead of retrying; the ways out are `AIRTABLE_HTTP_CLIENT=impit` (if not already in use), `AIRTABLE_AUTH_MODE=byo` with the cookie of a browser that is already signed in, or `AIRTABLE_AUTH_MODE=browser`. Control actions (refused unless the `daemon` category is on): `start`, `restart`, `stop` (answers first, exits after; writes a sentinel so the VS Code extension does not silently respawn it; it warns when this daemon holds the only copy of the credentials, in memory), `tunnel_enable`, `tunnel_disable`, `token_rotate`. Ask the user before `stop`/`restart` — you are turning off the server you are talking through. |

---

### Category 17: Local File Write (2 tools)

Reads formula definitions from Airtable but writes to caller-chosen local paths. Included in
`safe-write` and `full`, not `read-only`.

| Tool | When to Use |
|------|-------------|
| `download_formula_field` | Download one formula field to a local `.formula` file with an `AT:` header. Pass `outputPath` to save, or omit it to return the formula inline. |
| `download_base_formulas` | Download every formula field in a base to `.formula` files organised into per-table subfolders. |

---

## REST API Limitations — and Our Fixes {#rest-api-limitations}

The official Airtable REST API (`mcp.airtable.com`) has several well-known limitations.
`airtable-user-mcp` uses Airtable's **internal API** directly and avoids most of them.

| Limitation | Official REST API | airtable-user-mcp Fix |
|------------|------------------|----------------------|
| `filterByFormula` with `FIND()`/`SEARCH()` doesn't match lookup-resolved values | ❌ Fails silently for lookup/rollup fields — returns 0 results or wrong results | ✅ `query_records` fetches resolved cell values; `search` param does substring matching on actual data |
| No formula validation endpoint | ❌ Invalid formulas only fail at save time | ✅ `validate_formula` validates before saving and reports result type |
| No view configuration (filters, sorts, groups, column order) | ❌ Not available | ✅ Full set of 19 view-write tools |
| No formula field creation/update | ❌ REST API can create some field types but not formula fields reliably | ✅ `create_formula_field` and `update_formula_field` |
| No bulk field deletion | ❌ One delete per request | ✅ `delete_fields` deletes multiple fields in one call with checkpoint/resume |

### Searching records with lookup fields — in detail

The REST API approach breaks for lookup fields:
```
// ❌ FAILS — FIND() operates on the unresolved cell value, not the linked record's text
filterByFormula: "FIND('John Smith', {Name Lookup})"
// Returns 0 results even when "John Smith" exists in the linked table
```

Our `query_records` fix:
```json
{
  "appId": "appXXX", "tableId": "tblXXX", "viewId": "viwXXX",
  "search": "john smith",
  "limit": 1000
}
```
The internal readQueries endpoint returns **resolved** cell values for every field type.
The `search` filter runs over the already-resolved strings — lookup/rollup/formula fields all work.

**Known limit**: `search` only scans records within the `limit` window (1–1000).
If you need to search across a very large table, paginate by fetching multiple views or
increasing `limit` to 1000 first.

---

### Meta-Tool: manage_tools

Built-in tool always available regardless of active profile.
Use to inspect or change the active tool profile without leaving your AI session.

| Action | What it does |
|--------|-------------|
| `get_tool_status` | Show current profile, enabled/disabled counts, and which tools are hidden. The counts leave out `manage_tools` itself (always available; see `countNote`). |
| `switch_profile` | Switch to `read-only`, `safe-write`, or `full` profile. |
| `toggle_category` | Enable or disable a specific category when profile is `custom`. |

---

## Global Rules

1. **Read before write** — always inspect current state before mutating.
2. **Validate before formula** — always call `validate_formula` before creating or updating formula fields.
3. **Confirm destructive ops** — never call delete tools without explicit user confirmation.
4. **Exact IDs** — Airtable IDs are case-sensitive. Always copy from read tool results, never guess.
5. **Prefer shorthands** — `create_formula_field` over `create_field` with formula type; `update_formula_field` over `update_field_config`.
6. **Check dependencies** — `delete_field` auto-checks downstream deps; show them to the user before `force: true`.
7. **debug sparingly** — `debug: true` returns large raw payloads; only use when troubleshooting.
8. **Using REST API filterByFormula on lookup fields** — it doesn't work; use `query_records` with `search` instead.

## ID Format Reference

| Entity | Prefix | Example |
|--------|--------|---------|
| Base/App | `app` | `appXXXXXXXXXXXXXX` |
| Table | `tbl` | `tblXXXXXXXXXXXXXX` |
| Field | `fld` | `fldXXXXXXXXXXXXXX` |
| View | `viw` | `viwXXXXXXXXXXXXXX` |
| Block | `blk` | `blkXXXXXXXXXXXXXX` |
| Block Installation | `bli` | `bliXXXXXXXXXXXXXX` |
| Block Release | `blr` | `blrXXXXXXXXXXXXXX` |
| Dashboard Page | `bip` | `bipXXXXXXXXXXXXXX` |
