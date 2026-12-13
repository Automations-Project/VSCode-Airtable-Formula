#!/usr/bin/env node
import { runCli } from './cli.js';

// Handle CLI subcommands before starting the MCP server
const cliArgs = process.argv.slice(2);
const isDaemonStart = cliArgs[0] === 'daemon' && cliArgs[1] === 'start';
if (cliArgs.length > 0 && !isDaemonStart) {
  const handled = await runCli(cliArgs);
  if (handled) process.exit(process.exitCode || 0);
}

// ─── Attach-proxy logic (D-01) ─────────────────────────────────────
// Skip when a CLI subcommand was already handled above, or when
// AIRTABLE_NO_DAEMON is set (VS Code stdio fallback sets this env var
// via registration.ts to prevent the 15s polling delay — Pitfall 6).
if (cliArgs.length === 0 && !process.env.AIRTABLE_NO_DAEMON) {
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { reacquireDaemon, createDaemonProxy } = await import('./daemon/attach-proxy.js');
  const { getHomeDir } = await import('./paths.js');

  const configDir = getHomeDir();
  // Would the tool gate let a CONTROL action of manage_daemon run right now? The proxy
  // answers a manage_daemon start/restart BEFORE any gate sees it (it lifts a deliberate
  // stop and starts a daemon), so it asks this first: in a profile without the "daemon"
  // category such a call is refused by the gate and must not have started anything.
  // Answered from the tool configuration ON DISK at the time of the call, because this
  // process never builds the in-process server and the profile can change while it runs.
  // ToolConfigManager's constructor has no side effect (no watcher, no timer, no write)
  // and load() only reads (a missing or corrupt file resolves to its defaults, i.e. the
  // same answer the server itself would give), so the gate's own resolution is reused
  // rather than a second rule invented here.
  const explicitStartAllowed = async () => {
    const { ToolConfigManager } = await import('./tool-config.js');
    const tc = new ToolConfigManager();
    await tc.load();
    return tc.callRefusal('manage_daemon', { action: 'start' }) === null;
  };
  // No lockfile no longer means "serve in-process": the credentials of a client the
  // editor extension configured live only in the daemon, so an in-process server
  // answers every call with *_CREDENTIALS_MISSING. reacquireDaemon finds a daemon,
  // or starts one, unless it was stopped on purpose (then it says so and we serve
  // in-process, as before).
  {
    let attached = false;
    try {
      const daemon = await reacquireDaemon({ configDir, msg: null });

      // Say ONCE, out loud, when this client's own configuration is not the one
      // that will actually be used. Attaching means our whole process is a pipe:
      // every tool call runs inside the daemon, under the daemon's env. Only
      // AIRTABLE_NO_DAEMON and AIRTABLE_USER_MCP_HOME are read on this side (above);
      // AIRTABLE_AUTH_MODE, AIRTABLE_HTTP_CLIENT and everything else this client was
      // configured with are silently void. Since a daemon exists on essentially
      // every VS Code session, a standalone client (Claude Desktop / Cursor / Cline
      // / Amp) normally lands here and inherits VS Code's settings without a word.
      //
      // We attach anyway, deliberately: refusing would send this process down the
      // in-process path and put a SECOND Chromium on the shared persistent profile,
      // which is the Chrome-exit-21 failure this codebase has historically
      // mis-reported as "session dead". A silent config override is a much smaller
      // problem than a crash loop — but silent is the part worth fixing, so make it
      // visible. `manage_daemon action="status"` and /daemon/health report the same
      // three fields for anyone who reads this later.
      const mine = {
        authMode: (process.env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase(),
        httpClient: process.env.AIRTABLE_HTTP_CLIENT || 'fetch',
      };
      const theirs = daemon.health ?? {};
      const differing = Object.keys(mine).filter(
        // Only report what the daemon actually told us. An older daemon predating
        // these health fields returns undefined — unknown is not a mismatch.
        (k) => theirs[k] !== undefined && theirs[k] !== mine[k],
      );
      if (differing.length) {
        process.stderr.write(
          `[airtable-mcp] attached to the daemon already running at pid ${daemon.pid} (port ${daemon.port}); ` +
          `it was started with a different configuration, and ITS settings apply, not this client's: ` +
          differing.map((k) => `${k}=${theirs[k]} (you configured ${mine[k]})`).join(', ') +
          `. Daemon configDir=${theirs.configDir ?? 'unknown'}. ` +
          `To run under your own settings instead, set AIRTABLE_NO_DAEMON=1 for this client, ` +
          `or stop the daemon (\`npx airtable-user-mcp daemon stop\`) and let it restart from your env.\n`
        );
      }

      const stdioTransport = new StdioServerTransport(process.stdin, process.stdout);
      // A daemon restart (the user or the extension restarting it after a settings
      // change, `manage_daemon restart`, or a crash) must not end this process: the
      // proxy re-finds the daemon and resends where that is safe.
      const proxy = createDaemonProxy({
        stdio: stdioTransport,
        daemon,
        connect: (conn) => new StreamableHTTPClientTransport(
          new URL(conn.url + '/mcp'),
          {
            requestInit: {
              headers: {
                Authorization: 'Bearer ' + conn.bearerToken,
                'x-airtable-client-id': 'daemon-attach-' + process.pid,
              },
            },
          }
        ),
        // A vanished daemon is most likely being restarted by the extension, which spawns
        // its own with the right settings: give it five seconds before starting one from
        // THIS client's launch-time environment (see reacquireDaemon).
        reacquire: (msg) => reacquireDaemon({ configDir, msg, waitForOtherMs: 5000, explicitStartAllowed }),
        explicitStartAllowed,
        log: (line) => process.stderr.write(line + '\n'),
      });

      await proxy.start();
      attached = true;
      // StdioServerTransport does not notice stdin ending. When the client is done
      // (end, close or error, whichever comes first) let the requests already handed
      // to the proxy be answered BEFORE closing: a client that writes its requests
      // and half-closes stdin must still get every reply.
      let stdinDone = false;
      const onStdinDone = () => {
        if (stdinDone) return;
        stdinDone = true;
        void proxy.drain().then(() => stdioTransport.close());
      };
      for (const event of ['end', 'close', 'error']) process.stdin.once(event, onStdinDone);

      await proxy.closed;
      // process.exit() discards unflushed stdout: wait for the last reply to be written.
      await new Promise((resolve) => process.stdout.write('', resolve));
      process.exitCode = 0;
      process.exit();
    } catch (err) {
      if (attached) {
        // stdin is already being read by the proxy; an in-process server would read it
        // too and two servers would split the client's messages between them.
        process.stderr.write(`[airtable-mcp] the daemon proxy failed after it started (${String(err?.message ?? err).trim().replace(/\r?\n/g, ' | ')}); exiting.\n`);
        process.exit(1);
      }
      process.stderr.write(
        `[airtable-mcp] no shared daemon (${String(err?.message ?? err).trim().replace(/\r?\n/g, ' | ')}); serving in-process.\n`
      );
      // Fall through to existing in-process MCP server code below
    }
  }
}
// ─── End of attach-proxy block ─────────────────────────────────────

// Original MCP server code continues below...
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AirtableAuth } from './auth.js';
import { ToolConfigManager, TOOL_CATEGORIES, CATEGORY_LABELS, BUILTIN_PROFILES, ALWAYS_ON_ACTIONS, joinWithAnd } from './tool-config.js';
import { AirtableClient, deleteFieldsReplyText } from './client.js';
import { ICON_DATA_URI } from './icon.js';
import { trace, traceToolHandler } from './debug-tracer.js';
import { getPrompts, renderPrompt } from './prompts.js';
// withToolDispatchContext was used below WITHOUT being imported, so every
// tools/call on the in-process stdio path (AIRTABLE_NO_DAEMON=1 — the VS Code
// stdio fallback) died with a ReferenceError before reaching its handler. The
// daemon path imports it in daemon/server.js and was unaffected, which is why
// this stayed hidden. currentToolContext is what manage_daemon reads the
// caller's origin from.
import { withToolDispatchContext, currentToolContext } from './page-scheduler.js';
import { resolveServerVersion } from './server-version.js';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve as resolvePath, sep as pathSep } from 'node:path';
import path from 'path';

/**
 * Join Airtable-supplied name segments under `baseDir` and prove the result did
 * not escape it.
 *
 * Table and field names come from the BASE, not from us, so they are attacker
 * influenced by anyone who can edit a base the user can read. The old sanitiser
 * stripped separators (`/\:*?"<>|`) but not `.`, so a table literally named `..`
 * produced `<outputDir>/..` and wrote every formula file one directory ABOVE the
 * directory the user chose.
 */
function confineToDir(baseDir, ...segments) {
  const root = resolvePath(baseDir);
  const safe = segments.map((s) => {
    const cleaned = String(s).replace(/[/\\:*?"<>|]/g, '_');
    // A segment of only dots is traversal, not a name.
    return /^\.+$/.test(cleaned) ? '_' : cleaned;
  });
  const full = resolvePath(root, ...safe);
  if (full !== root && !full.startsWith(root + pathSep)) {
    throw new Error(`refusing to write outside ${root} (resolved to ${full})`);
  }
  return full;
}

/** Airtable-supplied text going into a `# AT:` header line — must stay one line. */
const headerSafe = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
import { stripHeader } from './formula-header.js';
import { formulaRefsToNames, buildFieldNameMap } from './formula-refs.js';
import { uploadAttachmentsByUrl } from './attachments.js';
import { recordWriteHint } from './record-cells.js';
import { lintAirtableCode, MAX_TEXT_LENGTH as LINT_MAX_TEXT_LENGTH } from './lint.js';
import { validateFormulaWithReasons } from './formula-validate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// One resolver for both layouts (source/npx and the extension bundle): see
// server-version.js for why `../package.json` alone is wrong in the bundle.
const PKG_VERSION = resolveServerVersion();

// Build provenance for `manage_daemon status`. The bundler writes version.json
// next to the bundle; a source/npx run has no such file and reports null rather
// than guessing. Answers "which build am I actually talking to", which the model
// otherwise cannot see at all.
function resolveProvenance() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
    return {
      // scripts/bundle-mcp.mjs writes mcpServerName / bundledAt / bundledFromGitSha;
      // the older names stay as a fallback.
      package: parsed.mcpServerName ?? parsed.package ?? null,
      mcpServer: parsed.mcpServer ?? null,
      builtAt: parsed.bundledAt ?? parsed.builtAt ?? null,
      gitSha: parsed.bundledFromGitSha ?? parsed.gitSha ?? null,
      bundled: true,
    };
  } catch {
    return { package: 'airtable-user-mcp', mcpServer: PKG_VERSION, builtAt: null, gitSha: null, bundled: false };
  }
}
const PKG_PROVENANCE = resolveProvenance();

// Set once this process actually becomes the daemon (startDaemon resolves with
// the uuid it wrote into the lockfile). Stays null in stdio mode, which is
// exactly what makes the am-I-the-holder check false by construction there.
let _daemonRuntime = null;

const auth = new AirtableAuth();
const client = new AirtableClient(auth);
const toolConfig = new ToolConfigManager();

const server = new Server(
  {
    name: 'airtable-user-mcp',
    title: 'Airtable User MCP',
    version: PKG_VERSION,
    description:
      'Manage Airtable bases with 73 Airtable tools + `manage_tools`: schema inspection, table/field/view CRUD, ' +
      'formula/rollup/lookup/count field management, view configuration (filters, sorts, groups, column layout), ' +
      'select field choices with color support, formula validation and file-based bulk editing, ' +
      'record create/update/duplicate/delete plus URL-based attachment uploads, base-to-base schema and record sync, ' +
      'extension management, daemon inspection and control, and granular tool profile control (read-only / safe-write / full / custom).',
    websiteUrl: 'https://github.com/Automations-Project/VSCode-Airtable-Formula/tree/main/packages/mcp-server',
    icons: [{ src: ICON_DATA_URI, mimeType: 'image/png', sizes: ['128x109'] }],
  },
  { capabilities: { tools: { listChanged: true }, prompts: {} } }
);

toolConfig.bindServer(server);

// ─── Output Helpers ───────────────────────────────────────────

function ok(summary, debugData = null, debug = false) {
  return okText(JSON.stringify(summary, null, 2), debugData, debug);
}

// Same as ok(), for a reply whose text was already built (delete_fields writes a large one compactly).
function okText(text, debugData = null, debug = false) {
  const parts = [{ type: 'text', text }];
  if (debug && debugData) {
    parts.push({ type: 'text', text: `\n--- DEBUG ---\n${JSON.stringify(debugData, null, 2)}` });
  }
  return { content: parts };
}

function err(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

// Cap the `warnings` array on a sync result so the mode=status response stays inside the MCP window
// (a view-heavy apply can emit thousands of warnings — the reported 608K-char / truncated blob). The
// FULL warnings always persist in the on-disk job file; verbose:true returns them inline. Returns a
// projection: first `cap` warnings + a `warningCount` + `warningsOmitted` pointer, or the original
// object when small / verbose / not a warnings-bearing result.
function leanSyncResult(result, verbose, cap = 25) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.warnings)) return result ?? null;
  if (verbose || result.warnings.length <= cap) return result;
  return {
    ...result,
    warnings: result.warnings.slice(0, cap),
    warningCount: result.warnings.length,
    warningsOmitted: result.warnings.length - cap,
  };
}

// ─── Tool Definitions ─────────────────────────────────────────

const debugProp = {
  type: 'boolean',
  description: 'When true, include raw Airtable response in output for diagnostics',
};

const TOOLS = [
  // ── Read Tools ──
  {
    name: 'get_base_schema',
    description: 'Get the full schema of an Airtable base — all tables, fields (with typeOptions), and views in one call. Use this when you need fields or views; use `list_tables` when you only need table names/IDs (faster, lighter). Returns { tables: [...] }.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID (e.g. "appXXX")' },
        debug: debugProp,
      },
      required: ['appId'],
    },
  },
  {
    name: 'list_tables',
    description: 'List all tables in a base with their IDs and names — lightweight scaffolding call (no field data). Use this when you only need table IDs/names; use `get_base_schema` or `get_table_schema` when you also need fields or views. Returns [{ id, name }].',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        debug: debugProp,
      },
      required: ['appId'],
    },
  },
  {
    name: 'get_table_schema',
    description: 'Get the full schema for a single table — all fields (with typeOptions) and views. Use instead of `get_base_schema` when you only need one table (faster, less context). Use `list_fields` when you need fields only without view data. Returns { id, name, fields: [...], views: [...] }.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableIdOrName: { type: 'string', description: 'The table ID (e.g. "tblXXX") or exact table name' },
        debug: debugProp,
      },
      required: ['appId', 'tableIdOrName'],
    },
  },
  {
    name: 'list_fields',
    description: 'List fields in a table — returns id, name, and type per field (lightweight by default). Use instead of `get_table_schema` when you need fields only (no view data). Set includeOptions=true to also return each field\'s full typeOptions (can be very large on wide tables — prefer the default for name/id/type lookups). Use `fieldType` or `nameContains` filters on large tables to reduce context size. Returns [{ id, name, type, typeOptions? }].',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableIdOrName: { type: 'string', description: 'The table ID (tblXXX) or exact name' },
        fieldType: { type: 'string', description: 'Return only fields of this type, e.g. "formula", "text", "number", "checkbox"' },
        nameContains: { type: 'string', description: 'Return only fields whose name contains this substring (case-insensitive)' },
        includeOptions: { type: 'boolean', description: 'Include full typeOptions per field (default false — the payload can exceed the MCP response window on wide tables)' },
        debug: debugProp,
      },
      required: ['appId', 'tableIdOrName'],
    },
  },
  {
    name: 'list_views',
    description: 'List all views in a specific table with their IDs, names, and types. A Gantt view is listed with type block.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableIdOrName: { type: 'string', description: 'The table ID or name' },
        debug: debugProp,
      },
      required: ['appId', 'tableIdOrName'],
    },
  },
  {
    name: 'get_view',
    description: `Read a view's live configuration from the base. Returns filters, sorts, groupLevels, columnOrder (rich per-column visibility + width), frozenColumnCount, colorConfig, metadata (view-type specific, e.g. gallery cover, calendar date field), rowHeight, description. Use this before update_view_filters / apply_view_sorts / update_view_group_levels to audit current state and choose between replace and append modes. A Gantt view has type block.

Data source: internally hits /v0.3/table/{tableId}/readData with includeDataForViewIds=[viewId]. The application/read endpoint alone does NOT return filter/sort/group state — that's why the update tools need either "append" mode or a prior get_view call to merge safely.

Fields:
  - filters: { filterSet: [...], conjunction: "and"|"or" } | null
  - sorts:   [{ id, columnId, ascending }] | null   (stored as lastSortsApplied internally)
  - groupLevels: [{ id, columnId, order, emptyGroupState }] | null
  - columnOrder: [{ columnId, visibility, width? }]
  - visibleColumnOrder: [columnId] — derived from columnOrder for convenience
  - metadata: type-specific config (gallery.coverColumnId, calendar.dateColumnId, etc.)`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        debug: debugProp,
      },
      required: ['appId', 'viewId'],
    },
  },

  // ── Table Mutation Tools ──
  {
    name: 'create_table',
    description: 'Create a new table in an Airtable base. Returns the generated table ID. The table starts with default fields (Name, Notes, Attachments, Status, etc.) — use list_fields after creation to inspect them.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        name: { type: 'string', description: 'Name for the new table' },
        debug: debugProp,
      },
      required: ['appId', 'name'],
    },
  },
  {
    name: 'rename_table',
    description: 'Rename a table in an Airtable base.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID to rename (e.g. "tblXXX")' },
        newName: { type: 'string', description: 'The new name for the table' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'newName'],
    },
  },
  {
    name: 'delete_table',
    description: 'Delete a table from an Airtable base. Requires both tableId AND the expected table name as a safety guard — refuses to delete if the name does not match. Airtable rejects deleting the last remaining table in a base.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID to delete (e.g. "tblXXX")' },
        expectedName: {
          type: 'string',
          description: 'The expected name of the table. Must match exactly or deletion is refused.',
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'expectedName'],
    },
  },

  // ── Record Templates ──────────────────────────────────────────────────────

  {
    name: 'list_record_templates',
    description: 'List all record templates of a table, read fresh (a template just created, renamed or deleted shows at once). Returns one entry per template: { id (rtp…), name, description, createdTime, cellObjectsByColumnId, visibleColumnIds } — visibleColumnIds is the template\'s ordered visible fields, or null when Airtable sends none. The id of the user who created the template is not returned; cell contents are returned as stored (a collaborator cell holds its user ids). An empty array means the table has no templates. debug adds the raw template map of the table.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:   { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID (tblXXX)' },
        debug:   debugProp,
      },
      required: ['appId', 'tableId'],
    },
  },
  {
    name: 'create_record_template',
    description: 'Create a new record template for a table. Returns the generated templateId (rtp-prefixed). After creating, use set_record_template_cell to pre-fill field values.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:   { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID (tblXXX)' },
        name:    { type: 'string', description: 'Template name. Default: "New template"' },
        debug:   debugProp,
      },
      required: ['appId', 'tableId'],
    },
  },
  {
    name: 'rename_record_template',
    description: 'Rename an existing record template.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:       { type: 'string', description: 'The Airtable base/application ID' },
        templateId:  { type: 'string', description: 'The template ID (rtpXXX)' },
        name:        { type: 'string', description: 'New template name' },
        debug:       debugProp,
      },
      required: ['appId', 'templateId', 'name'],
    },
  },
  {
    name: 'update_record_template_description',
    description: 'Set or update the description text of a record template.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:       { type: 'string', description: 'The Airtable base/application ID' },
        templateId:  { type: 'string', description: 'The template ID (rtpXXX)' },
        description: { type: 'string', description: 'Description text (pass empty string to clear)' },
        debug:       debugProp,
      },
      required: ['appId', 'templateId', 'description'],
    },
  },
  {
    name: 'set_record_template_cell',
    description: `Pre-fill a field value on a record template.

CELL OBJECT TYPES (verified via API capture 2026-05-01):

Static value (text, number, boolean, single-select choice ID):
  { "type": "static", "value": "some text" }
  { "type": "static", "value": 42 }
  { "type": "static", "value": true }
  { "type": "static", "value": "selXXXXXXXXXXXXXX" }   ← single-select: pass choice ID

Linked record(s):
  { "type": "linkedRows", "value": [{ "foreignRowId": "recXXX", "foreignRowDisplayName": "Record Name" }] }

To clear a field, omit the cellObject or pass null value.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:      { type: 'string', description: 'The Airtable base/application ID' },
        templateId: { type: 'string', description: 'The template ID (rtpXXX)' },
        columnId:   { type: 'string', description: 'Field ID (fldXXX)' },
        cellObject: {
          type: 'object',
          description: 'Cell value object. Must have "type" ("static" or "linkedRows") and "value".',
          properties: {
            type:  { type: 'string', enum: ['static', 'linkedRows'], description: '"static" for text/number/bool/select, "linkedRows" for linked record fields' },
            value: { description: 'The field value. String/number/boolean for static. Array of {foreignRowId, foreignRowDisplayName} for linkedRows.' },
          },
          required: ['type', 'value'],
        },
        debug: debugProp,
      },
      required: ['appId', 'templateId', 'columnId', 'cellObject'],
    },
  },
  {
    name: 'set_record_template_visible_columns',
    description: 'Set which columns are shown (pre-fillable) on a record template. Pass an empty array to show all columns. isPartialSelection:true means only listed columns are shown; false means all are shown.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:              { type: 'string', description: 'The Airtable base/application ID' },
        templateId:         { type: 'string', description: 'The template ID (rtpXXX)' },
        columnIds:          { type: 'array', items: { type: 'string' }, description: 'Ordered list of field IDs to show. Empty array shows all.' },
        isPartialSelection: { type: 'boolean', description: 'true = show only listed columns; false = show all. Default: true' },
        debug:              debugProp,
      },
      required: ['appId', 'templateId', 'columnIds'],
    },
  },
  {
    name: 'duplicate_record_template',
    description: 'Duplicate a record template within the same or a different table. Returns the new template ID.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:            { type: 'string', description: 'The Airtable base/application ID' },
        sourceTemplateId: { type: 'string', description: 'Source template ID (rtpXXX)' },
        tableId:          { type: 'string', description: 'Target table ID (tblXXX) — can be the same table or a different one' },
        newName:          { type: 'string', description: 'Optional name for the copy. Defaults to the original name.' },
        debug:            debugProp,
      },
      required: ['appId', 'sourceTemplateId', 'tableId'],
    },
  },
  {
    name: 'apply_record_template',
    description: 'Apply (instantiate) a record template to create a new record pre-filled with the template\'s field values. Airtable does not return the id of the new record, so the reply is only { applied, templateId, note }; find the new record afterwards with query_records.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:      { type: 'string', description: 'The Airtable base/application ID' },
        templateId: { type: 'string', description: 'The template ID (rtpXXX) to instantiate' },
        debug:      debugProp,
      },
      required: ['appId', 'templateId'],
    },
  },
  {
    name: 'delete_record_template',
    description: '⚠️ DESTRUCTIVE — Permanently delete a record template. This cannot be undone.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId:      { type: 'string', description: 'The Airtable base/application ID' },
        templateId: { type: 'string', description: 'The template ID (rtpXXX) to delete' },
        debug:      debugProp,
      },
      required: ['appId', 'templateId'],
    },
  },

  // ── Field Mutation Tools ──
  {
    name: 'create_field',
    description: `Create a new field in an Airtable table. Supports all field types including computed fields (formula, rollup, lookup, count) that are not available via the official API.

FIELD TYPES (fieldType parameter):
  Supported names: "text", "multilineText", "number", "checkbox", "date", "singleSelect", "multipleSelects", "rating", "formula", "rollup", "lookup", "count"
  Friendly aliases (auto-normalized):
    "url"       → type: "text" with validatorName = "url"
    "email"     → type: "text" with validatorName = "email"
    "phone" / "phoneNumber" → type: "text" with validatorName = "phoneNumber"
    "dateTime"  → type: "date" with isDateTime: true

TYPE OPTIONS by fieldType:
  formula:                { formulaText: "..." }
  rollup:                 { relationColumnId: "fldLINK", foreignTableRollupColumnId: "fldTARGET", formulaText: "SUM(values)" }
                          (formulaText is REQUIRED — e.g. "SUM(values)", "COUNTA(values)", "IF(OR(values='X'),1,0)"))
                          (old keys fieldIdInLinkedTable/recordLinkFieldId are auto-translated for backward compat)
  lookup:                 { relationColumnId: "fldLINK", foreignTableRollupColumnId: "fldTARGET" }
                          (old keys fieldIdInLinkedTable/recordLinkFieldId are auto-translated for backward compat)
  count:                  { recordLinkFieldId }
  number (integer):       { format: "integer", negative: false }
  number (currency):      { format: "currency", symbol: "$", precision: 2, negative: false }
  number (percent):       { format: "percentV2", precision: 2, negative: false }
  date / dateTime:        { dateFormat: "Local"|"Friendly"|"ISO"|"US"|"European" (case is not significant: "iso" is sent as "ISO"), timeFormat: "12hour"|"24hour", timeZone: "UTC"|"client"|<IANA-tz>, shouldDisplayTimeZone: true|false, isDateTime: true (auto for dateTime) }
                          (Local, Friendly and ISO are seen in recorded data; US and European are unverified.)
  rating:                 { max: 5, icon: "star", color: "yellow" } — needs no options: when you pass none (or only some keys) these defaults fill the missing ones, your keys win.
  singleSelect:           { choices: [{ name: "Option A", color: "blue" }], default: "selXXX" }
  multipleSelects:        { choices: [{ name: "PC", color: "blue" }, { name: "Xbox", color: "cyan" }], default: ["selXXX"] }
  text / multilineText / checkbox: omit typeOptions entirely — passing {} causes a 422

The reply is { created, fieldId, name, type, storedType? }: type is the type you asked for; storedType is Airtable's internal name for it and appears only when it differs (for example "date" for "dateTime", "text" for "url" / "email", "select" for "singleSelect"). Keep using the names above in later calls, never storedType.

SELECT CHOICES:
  - Pass choices as an array [{ name, color? }] or as an object { selXXX: { name, color? } }.
  - The client auto-adds id inside each choice value, generates choiceOrder, and sets disableColors: false.
  - Color names (confirmed): "blue", "cyan", "teal", "green", "yellow", "orange", "red", "pink", "purple", "gray".
  - "default" sets the pre-selected value: string ID for singleSelect, array of IDs for multipleSelects.
  - To add/remove choices without losing existing ones, call get_table_schema first and include ALL choices in the update.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID to create the field in (e.g. "tblXXX")' },
        name: { type: 'string', description: 'Name for the new field' },
        fieldType: {
          type: 'string',
          description: 'The field type. Canonical or friendly alias — see tool description for full list.',
        },
        typeOptions: {
          type: 'object',
          description: 'Type-specific config. See tool description for shape per fieldType.',
        },
        description: { type: 'string', description: 'Optional field description' },
        insertAfterFieldId: {
          type: 'string',
          description: 'Optional: field ID to insert after. Omit to append at end.',
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'name', 'fieldType'],
    },
  },
  {
    name: 'create_formula_field',
    description: 'Create a new formula field — shorthand for `create_field` with type "formula". Use `create_field` for all other field types (singleSelect, rollup, number, etc.). Returns { columnId }.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID (e.g. "tblXXX")' },
        name: { type: 'string', description: 'Name for the new formula field' },
        formulaText: { type: 'string', description: 'The formula expression' },
        formulaFilePath: {
          type: 'string',
          description: 'Path to a local .formula or .fx file. When provided, reads formula from file instead of formulaText (unblocks large formulas that exceed LLM output limits). The # AT: metadata header is stripped automatically.',
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'name'],
    },
  },
  {
    name: 'validate_formula',
    description: 'Validate a formula expression before creating or updating a formula field. Returns whether the formula is valid and what result type it produces (text, number, etc). Use this before create/update to catch errors early. When Airtable says a formula is invalid it gives no reason (error FAILED_STATE_CHECK, message "Formula validation failed"), so the reply adds what can be found locally: `diagnostics` (findings of the offline formula linter, the same as lint_airtable_code; at most 10) and `unknownFields` (the {Field} references that match no field of the table; at most 20), each only when there is something to report, and `details` when Airtable sent a small one. A formula can be invalid for a reason none of these shows.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID where the formula will be used' },
        formulaText: { type: 'string', description: 'The formula expression to validate' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'formulaText'],
    },
  },
  {
    name: 'lint_airtable_code',
    description: 'Offline static check of Airtable code: a formula, a Scripting-extension script, or an automation script. Needs no base, no login and no browser, so it always answers. Run it after writing or editing any formula or script, fix every error, then use validate_formula when a base is available for the authoritative check against a real table. Returns 1-based line/column diagnostics with severity error | warning | info | hint. A leading "# AT:" (formula) or "// AT:" (script, automation) file header is ignored.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['formula', 'script', 'automation'], description: 'Which engine to use: "formula" for an Airtable formula, "script" for a Scripting-extension script, "automation" for an automation "Run script" action' },
        text: { type: 'string', maxLength: LINT_MAX_TEXT_LENGTH, description: 'The code to check, at most 200000 characters. Pass the file content as-is; an AT: header is skipped.' },
      },
      required: ['language', 'text'],
    },
  },
  {
    name: 'download_formula_field',
    description: 'Download the formula text of a formula field to a local file. Field refs are resolved to real field names ({Field Name}, Airtable\'s native syntax) so the file is readable and can be uploaded back unchanged. Writes a .formula file with a # AT: metadata header (appId, tableId, fieldId, fieldName) so the file can later be uploaded back with update_formula_field or the VS Code right-click command. When outputPath is omitted, returns the formula text without writing a file.',
    // NOT readOnlyHint: this tool WRITES a file to a caller-supplied path.
    // readOnlyHint is the signal MCP clients use to auto-approve without
    // prompting, so claiming it here removed the user's consent step from a
    // filesystem write. It overwrites whatever is at that path, hence destructive.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fieldId: { type: 'string', description: 'The formula field ID (e.g. "fldXXX")' },
        outputPath: { type: 'string', description: 'Local file path to write the .formula file. When omitted, returns formula text in the response without writing a file.' },
        debug: debugProp,
      },
      required: ['appId', 'fieldId'],
    },
  },
  {
    name: 'download_base_formulas',
    description: 'Download ALL formula fields from a base to local .formula files, organized into per-table subfolders. Field refs are resolved to real field names ({Field Name}, Airtable\'s native syntax) so files are readable and upload back unchanged. Each file includes a # AT: header with appId, tableId, fieldId, fieldName, description, and resultType. Tables with no formula fields are silently skipped. outputDir defaults to the current working directory when omitted.',
    // NOT readOnlyHint: this tool WRITES a file to a caller-supplied path.
    // readOnlyHint is the signal MCP clients use to auto-approve without
    // prompting, so claiming it here removed the user's consent step from a
    // filesystem write. It overwrites whatever is at that path, hence destructive.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        outputDir: { type: 'string', description: 'Local directory to write files into. Defaults to process.cwd() when omitted. Structure: outputDir/<Table Name>/<Field Name>.formula' },
        debug: debugProp,
      },
      required: ['appId'],
    },
  },
  {
    name: 'update_field_config',
    description: `Update the configuration of any field — computed OR non-computed.
Works for formula, rollup, lookup, count, singleSelect, multipleSelects, number, date, text, and all other field types.

COMMON typeOptions by fieldType:

  formula:         { formulaText: "IF({Field}, 1, 0)" }
  rollup:          { relationColumnId: "fldLINK", foreignTableRollupColumnId: "fldTARGET", formulaText: "SUM(values)" }
                   (formulaText is REQUIRED; old keys fieldIdInLinkedTable/recordLinkFieldId auto-translated)
  lookup:          { relationColumnId: "fldLINK", foreignTableRollupColumnId: "fldTARGET" }
                   (old keys fieldIdInLinkedTable/recordLinkFieldId auto-translated)
  count:           { recordLinkFieldId: "fldXXX" }
  singleSelect:    { choices: [{ name: "Option A", color: "blue" }], default: "selXXX" }
  multipleSelects: { choices: [{ name: "PC", color: "blue" }, { name: "Xbox", color: "cyan" }], default: ["selXXX"] }
  number:          { format: "integer"|"decimal"|"currency"|"percentV2", precision: 2, symbol: "$", negative: false }
  date / dateTime: { dateFormat: "Local"|"Friendly"|"ISO"|"US"|"European" (case is not significant: "iso" is sent as "ISO"; US and European are unverified), timeFormat: "12hour"|"24hour", timeZone: "UTC"|"client"|<IANA-tz> }
  text / multilineText / checkbox: omit typeOptions entirely — passing {} causes a 422

SELECT CHOICES:
  - Pass choices as array [{ name, color? }] or object { selXXX: { name, color? } }.
  - Color names (confirmed): "blue", "cyan", "teal", "green", "yellow", "orange", "red", "pink", "purple", "gray".
  - "default" = pre-selected value: string ID for singleSelect, array of IDs for multipleSelects.

ADDING TO AN EXISTING SELECT FIELD (merge, not replace):
  Choices not in the list are DELETED. To add without losing existing choices:
  1. Call get_table_schema — each existing choice has { id, name, color }
  2. Pass the full list: existing entries WITH their id, new entries WITHOUT:
     { choices: [{ id: "selXXXXXXXXXXXXXX", name: "Existing" }, { name: "New Choice", color: "pink" }] }

REPLACING ALL CHOICES: just pass the new choices without any IDs.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fieldId: { type: 'string', description: 'The field/column ID (e.g. "fldXXX")' },
        fieldType: { type: 'string', description: 'The field type: "formula", "rollup", "lookup", "count", "singleSelect", "multipleSelects", "number", "date", "text", etc.' },
        typeOptions: {
          type: 'object',
          description: 'Type-specific options — see tool description for shapes per fieldType.',
        },
        debug: debugProp,
      },
      required: ['appId', 'fieldId', 'fieldType', 'typeOptions'],
    },
  },
  {
    name: 'update_formula_field',
    description: 'Update the formula body of an existing formula field — shorthand for `update_field_config` with type "formula". Automatically preserves existing format/precision typeOptions (e.g. percentV2, precision). Use `update_field_config` to change the field type or other typeOptions.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fieldId: { type: 'string', description: 'The field/column ID (e.g. "fldXXX")' },
        formulaText: { type: 'string', description: 'The new formula text' },
        formulaFilePath: {
          type: 'string',
          description: 'Path to a local .formula or .fx file. When provided, reads formula from file instead of formulaText (unblocks large formulas that exceed LLM output limits). The # AT: metadata header is stripped automatically.',
        },
        debug: debugProp,
      },
      required: ['appId', 'fieldId'],
    },
  },
  {
    name: 'rename_field',
    description: 'Rename a field (column) in an Airtable table. Pre-validates the field exists before mutating.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fieldId: { type: 'string', description: 'The field/column ID to rename' },
        newName: { type: 'string', description: 'The new name for the field' },
        debug: debugProp,
      },
      required: ['appId', 'fieldId', 'newName'],
    },
  },
  {
    name: 'delete_field',
    description: 'Delete a field from an Airtable table. Requires fieldId AND expectedName as a safety guard — deletion is refused if the name does not match. ⚠️ Irreversible: deleted field data is permanently lost and cannot be recovered. Always checks downstream dependencies first (formula fields, lookups, rollups referencing this field). When there are dependents nothing is deleted and the reply is a short refusal { deleted: false, fieldId, name, reason, dependents, dependentCount, hint } (dependents: at most 50 entries, dependentsOmitted says how many were left out; when Airtable sends no list of dependents, dependents are the fields that the dependency edges of this field point to (an unverified reading of the graph) and edgeCounts counts all its edges per type). The raw dependency graph of the whole base is returned only with debug. force=true deletes the field anyway; the dependents are not deleted and may stop working or show errors.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fieldId: { type: 'string', description: 'The field/column ID to delete (e.g. "fldXXX")' },
        expectedName: {
          type: 'string',
          description: 'The expected name of the field. Must match exactly or deletion is refused.',
        },
        force: {
          type: 'boolean',
          description: 'When true, delete even if the field has downstream dependencies (other fields referencing it). Default: false.',
        },
        debug: debugProp,
      },
      required: ['appId', 'fieldId', 'expectedName'],
    },
  },
  {
    name: 'delete_fields',
    description: 'Delete multiple fields from an Airtable table in a single call. Each entry requires fieldId and expectedName as a safety guard (deletion is refused if names do not match). Fields are processed per table and all are attempted even if some fail — partial results are always returned. Without force, Airtable refuses a whole table batch when any field in it has dependents; the server then asks about each field of that batch on its own (repeating for the refused ones for as long as a pass deletes something, because a field whose only dependent was another field of this call can then go), so only the fields that really have dependents are refused. Each refused entry in failures carries dependentCount and its own dependents (at most 5 per field, dependentsOmitted says how many more there were; only the first 20 refused fields list dependents at all, the others carry dependentCount and a one-line error) and, when Airtable sends no list of dependents, edgeCounts; the reply carries one hint about force and says how many entries were shortened. With force=true every field is deleted even with dependents. Optionally writes a JSON checkpoint file (checkpointFile): it is rewritten after each field that is deleted (or fails for another reason) one by one, and once when the call ends; fields refused for their dependents, and a table batch deleted in one request, are recorded when the call ends, so a refused field stays in remaining until then. The file lists the fields not yet settled in remaining.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fields: {
          type: 'array',
          description: 'Fields to delete. Each entry must have fieldId and expectedName.',
          items: {
            type: 'object',
            properties: {
              fieldId:      { type: 'string', description: 'Field/column ID (e.g. "fldXXX")' },
              expectedName: { type: 'string', description: 'Expected name — deletion is refused if it does not match' },
            },
            required: ['fieldId', 'expectedName'],
          },
        },
        force: {
          type: 'boolean',
          description: 'When true, delete each field even if it has downstream formula/rollup dependencies. Default: false.',
        },
        checkpointFile: {
          type: 'string',
          description: 'Absolute path to a JSON file updated after each field that is deleted (or fails for another reason) one by one, and once at the end of the call; fields refused for their dependents, and a table batch deleted in one request, are recorded at the end. Stores the fields not yet settled in remaining so the batch can be resumed after a crash.',
        },
        debug: debugProp,
      },
      required: ['appId', 'fields'],
    },
  },

  // ── View Tools ──
  {
    name: 'create_view',
    description: 'Create a new view in an Airtable table. Optionally copy configuration from an existing view. View types: "grid", "form", "kanban", "calendar", "gallery", "timeline", "levels" (list view), "gantt". "timeline" worked in one call of a benchmark but was never recorded, and "levels" was never recorded. "gantt" is sent the way Airtable\'s web app sends it: the view is created, and Airtable stores a Gantt view as type "block" (that is what list_views shows), but this tool cannot configure a Gantt view, so its start and end date fields have to be chosen in Airtable itself; the reply carries a note saying so.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID to create the view in' },
        name: { type: 'string', description: 'Name for the new view' },
        type: {
          type: 'string',
          description: 'View type: "grid", "form", "kanban", "calendar", "gallery", "timeline", "levels" (list), "gantt" (created, but its date fields cannot be set by this tool). Default: "grid".',
        },
        copyFromViewId: {
          type: 'string',
          description: 'Optional: view ID to copy configuration from (creates a fresh view with same settings).',
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'name'],
    },
  },
  {
    name: 'duplicate_view',
    description: 'Duplicate an existing view with all its configuration (filters, sorts, field visibility, etc).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID the view belongs to' },
        sourceViewId: { type: 'string', description: 'The view ID to duplicate (e.g. "viwXXX")' },
        newName: { type: 'string', description: 'Name for the duplicated view' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'sourceViewId', 'newName'],
    },
  },
  {
    name: 'rename_view',
    description: 'Rename a view.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID to rename (e.g. "viwXXX")' },
        newName: { type: 'string', description: 'The new name for the view' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'newName'],
    },
  },
  {
    name: 'delete_view',
    description: 'Delete a view from a table. Cannot delete the last remaining view in a table.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID to delete (e.g. "viwXXX")' },
        debug: debugProp,
      },
      required: ['appId', 'viewId'],
    },
  },
  {
    name: 'update_view_description',
    description: 'Update the description text of a view.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        description: { type: 'string', description: 'The new description text. Use empty string to clear.' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'description'],
    },
  },
  {
    name: 'update_view_filters',
    description: `Update the filter configuration of a view. Supports AND/OR conjunctions, nested filter groups, and Airtable's internal filter operators.

FILTER FORMAT:
  Leaf filter:   { columnId: "fldXXX", operator: "<op>", value: <val> }
  Nested group:  { type: "nested", conjunction: "and"|"or", filterSet: [...] }
  Clear filters: { filterSet: [], conjunction: "and" }   (or pass filters: null)

Filter IDs (flt-prefixed) are auto-generated — do NOT include them.

OPERATORS by field type — verified against Airtable's internal API (2026-04-17 capture; user report 2026-04-30):
  Text / URL / Email / Phone:
    "=" (exact match — value: string)
    "!=" (not equal)
    "contains"            (value: string)
    "doesNotContain"
    "isEmpty" / "isNotEmpty" — input-side; auto-rewritten to "=" / "!=" "" before sending (the internal API rejects them on text fields with FAILED_STATE_CHECK)
  Number / Percent / Currency:
    "=", "!=", "<", ">", "<=", ">=", "isEmpty", "isNotEmpty"
  Single select:
    "=" (value: "selXXX" — the choice ID, NOT the choice name)
    "!="
    "isAnyOf" / "isNoneOf" (value: ["selXXX", "selYYY"] — array of choice IDs)
    "isEmpty" / "isNotEmpty"
  Multiple select:
    "hasAnyOf", "hasAllOf", "hasNoneOf", "isExactly", "isEmpty", "isNotEmpty"
  Checkbox:
    "=" (value: true|false)
  Date (absolute):
    "is", "isBefore", "isAfter", "isOnOrBefore", "isOnOrAfter", "isEmpty", "isNotEmpty"
    value: ISO date string e.g. "2026-01-15"
  Date (relative) — "isWithin":
    value: { "mode": "<mode>", "timeZone": "<tz>", "shouldUseCorrectTimeZoneForFormulaicColumn": true }
    timeZone: IANA string e.g. "Europe/Istanbul", "America/New_York", "UTC"
    Modes (no numberOfDays): "pastWeek", "pastMonth", "pastYear",
                             "nextWeek", "nextMonth", "nextYear",
                             "thisCalendarMonth", "thisCalendarYear"
    Modes (add numberOfDays key): "pastNumberOfDays", "nextNumberOfDays"
    Example — past week:   { "operator": "isWithin", "value": { "mode": "pastWeek", "timeZone": "UTC", "shouldUseCorrectTimeZoneForFormulaicColumn": true } }
    Example — past N days: { "operator": "isWithin", "value": { "mode": "pastNumberOfDays", "numberOfDays": 7, "timeZone": "UTC", "shouldUseCorrectTimeZoneForFormulaicColumn": true } }
    Example — this month:  { "operator": "isWithin", "value": { "mode": "thisCalendarMonth", "timeZone": "UTC", "shouldUseCorrectTimeZoneForFormulaicColumn": true } }
  Formula / Lookup / Rollup (text result type):
    Same as Text. "isEmpty" / "isNotEmpty" are auto-rewritten to "=" / "!=" "".
  Linked record (foreignKey):
    "contains" (value: linked record name) works.
    "isEmpty" / "isNotEmpty" do NOT work — the call throws a clear error directing
    you to a helper formula like \`IF(LEN({Linked} & "")>0,"yes","")\` and a "=" / "!=" filter on that helper.

AUTO-NORMALIZATION (applied client-side before the request):
  - "is"            → "="     (the internal API does not recognize "is")
  - "isNot"         → "!="
  - "isAnyOf" with a single-element array or scalar value → "=" with scalar value
  - "isEmpty"       → "="  ""   on text / formula(text) / lookup(text) / rollup(text) fields
  - "isNotEmpty"    → "!=" ""   on text / formula(text) / lookup(text) / rollup(text) fields
  For single-select, value must be the choice ID (selXXX) — use get_base_schema to find IDs.

NESTING LIMIT:
  The internal API accepts at most 2 levels of nesting (top conjunction + one
  layer of nested groups). Deeper trees are rejected with FAILED_STATE_CHECK.
  Workaround: flatten by repeating shared conditions inside each leaf group,
  e.g. \`(A AND B) OR (A AND C)\` instead of \`A AND (B OR C)\` if you need
  another nested AND inside the OR. The error message returned by this tool
  flags depth-related failures explicitly.

EXAMPLES:
  Text equals:          { filterSet: [{ columnId: "fldXXX", operator: "=", value: "Prime" }], conjunction: "and" }
  SingleSelect equals:  { filterSet: [{ columnId: "fldXXX", operator: "=", value: "selABC123" }], conjunction: "and" }
  Text contains:        { filterSet: [{ columnId: "fldXXX", operator: "contains", value: "hello" }], conjunction: "and" }
  Number range:         { filterSet: [{ columnId: "fldX", operator: ">=", value: 10 }, { columnId: "fldX", operator: "<=", value: 100 }], conjunction: "and" }
  Nested (a AND (b OR c)): { filterSet: [{ columnId: "fldA", operator: "contains", value: "x" }, { type: "nested", conjunction: "or", filterSet: [{ columnId: "fldB", operator: "=", value: 1 }] }], conjunction: "and" }`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID to update filters on (e.g. "viwXXX")' },
        filters: {
          type: 'object',
          description: 'Filter configuration object with filterSet array and conjunction. See tool description for format and examples.',
          properties: {
            filterSet: {
              type: 'array',
              description: 'Array of filter conditions (leaf filters and/or nested groups)',
              items: { type: 'object' },
            },
            conjunction: {
              type: 'string',
              enum: ['and', 'or'],
              description: 'Logical conjunction between top-level filters',
            },
          },
          required: ['filterSet', 'conjunction'],
        },
        operation: {
          type: 'string',
          enum: ['replace', 'append'],
          description: 'How the given filters interact with existing filters. "replace" (default) overwrites; "append" adds the provided filterSet entries to the existing top-level filterSet (useful when you only want to add conditions without rewriting the whole filter payload).',
        },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'filters'],
    },
  },
  {
    name: 'reorder_view_fields',
    description: 'Reorder the fields (columns) displayed in a view. Accepts a partial map: pass only the field IDs you want to move, e.g. `{ "fldX": 1 }` to move fldX to position 1. Other fields keep their relative order. The number is the field\'s position in the view\'s overall column order (visible and hidden fields together), where the primary field is position 0 and cannot be moved: 1 is the first position after the primary, and 0 is treated as 1. Internally the tool reads the view\'s current columnOrder, applies the moves, and sends the complete map (the underlying internal API rejects single-key inputs with FAILED_STATE_CHECK — user report 2026-04-30 §2.6).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        fieldOrder: {
          type: 'object',
          description: 'Map of field IDs to target positions in the view\'s overall column order: { "fldXXX": 1, "fldYYY": 2, "fldZZZ": 3 }. The primary field is position 0 and cannot be moved; 1 is the first position after the primary; 0 is treated as 1.',
        },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'fieldOrder'],
    },
  },
  {
    name: 'show_or_hide_view_columns',
    description: 'Show or hide specific columns in a view without affecting others. Pass field IDs + a visibility flag — every listed ID is set to that state, all other columns are untouched. Use `set_view_columns` instead when you want to define the full visible set from scratch. Use `show_or_hide_all_columns` to bulk-toggle every column at once.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        columnIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of field IDs to show or hide',
        },
        visibility: { type: 'boolean', description: 'true to show, false to hide' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'columnIds', 'visibility'],
    },
  },
  {
    name: 'apply_view_sorts',
    description: 'Apply sort conditions to a view. Default mode replaces all existing sorts — pass an empty array with operation="replace" to clear. Use operation="append" to add new sorts on top of the view\'s existing sort stack without rewriting them.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        sorts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              columnId: { type: 'string', description: 'Field ID to sort by' },
              ascending: { type: 'boolean', description: 'true for A→Z / 1→9, false for Z→A / 9→1. Default: true' },
            },
            required: ['columnId'],
          },
          description: 'Array of sort conditions. Empty array [] clears all sorts when operation="replace".',
        },
        operation: {
          type: 'string',
          enum: ['replace', 'append'],
          description: 'How the given sorts interact with existing sorts. "replace" (default) overwrites; "append" adds the provided sorts after the existing sort stack (secondary priority).',
        },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'sorts'],
    },
  },
  {
    name: 'update_view_group_levels',
    description: 'Set grouping on a view. Default mode replaces all existing group levels — pass an empty array with operation="replace" to clear grouping. Use operation="append" to add new group levels below the existing ones without rewriting them.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        groupLevels: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              columnId: { type: 'string', description: 'Field ID to group by' },
              order: { type: 'string', description: '"ascending" or "descending". Default: "ascending"' },
              emptyGroupState: { type: 'string', description: '"hidden" only — the Airtable API rejects "visible" with INVALID_REQUEST. Omit this field or pass "hidden". Default: "hidden".' },
            },
            required: ['columnId'],
          },
          description: 'Array of group levels. Empty array [] clears grouping when operation="replace".',
        },
        operation: {
          type: 'string',
          enum: ['replace', 'append'],
          description: 'How the given groupLevels interact with existing ones. "replace" (default) overwrites; "append" adds the provided levels after the existing group stack.',
        },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'groupLevels'],
    },
  },
  {
    name: 'update_view_row_height',
    description: 'Change the row height of a grid view. Taller rows are how cell text wraps on a grid view (grid views have no cell-wrap setting).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX")' },
        rowHeight: { type: 'string', description: 'Row height: "small", "medium", "large", or "xlarge"' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'rowHeight'],
    },
  },

  // ── View Sections (sidebar grouping) ──
  {
    name: 'list_view_sections',
    description: 'List all sidebar sections for a table. Sections are user-organized groupings of views in the Airtable left sidebar (e.g. "🚀 Posting workflow", "🗑️ Sold workflow"). Returns each section\'s id, name, and the views inside it. The table-level `tableViewOrder` is a mixed list of view IDs and section IDs at the top level — when a view is inside a section, it appears in that section\'s `viewOrder`, NOT in the table\'s.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableIdOrName: { type: 'string', description: 'Table ID (preferred) or unambiguous table name' },
        debug: debugProp,
      },
      required: ['appId', 'tableIdOrName'],
    },
  },
  {
    name: 'create_view_section',
    description: 'Create a new sidebar section in a table. Returns the new section ID (vsc-prefixed). Use `move_view_to_section` to populate it with views.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID (tbl-prefixed)' },
        name: { type: 'string', description: 'Section name (emojis allowed, e.g. "🚀 Posting workflow")' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'name'],
    },
  },
  {
    name: 'rename_view_section',
    description: 'Rename a sidebar section.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        sectionId: { type: 'string', description: 'The section ID (vsc-prefixed)' },
        name: { type: 'string', description: 'New section name' },
        debug: debugProp,
      },
      required: ['appId', 'sectionId', 'name'],
    },
  },
  {
    name: 'delete_view_section',
    description: 'Delete a sidebar section. Views inside the section are NOT deleted — Airtable auto-promotes them to ungrouped at the table-level position the section used to occupy. Verified 2026-04-30.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        sectionId: { type: 'string', description: 'The section ID (vsc-prefixed)' },
        debug: debugProp,
      },
      required: ['appId', 'sectionId'],
    },
  },
  {
    name: 'move_view_to_section',
    description: `Move a view (or a section itself) within the sidebar. The single endpoint covers four user actions depending on the arguments:
  - viewId + sectionId         → put the view INTO that section at targetIndex
  - viewId + sectionId: null   → move the view OUT to ungrouped at table-level targetIndex
  - sectionId-as-viewIdOrSectionId + targetIndex → reorder the section among other sections
  - viewId + same section      → reorder the view within its current section
For section reorders, targetIndex is into the table's top-level mixed viewOrder; for in-section moves, it's into that section's viewOrder.
At the top level the server assumes the sections come first and the ungrouped views after them, so the first position for an ungrouped view is the number of sections of the table. This is an inference: Airtable refused a move out of a section to index 0 (FAILED_STATE_CHECK) and accepted index 2; the rule itself was never recorded. When a view is moved to the top level (no section) at an index below the number of sections and Airtable refuses it with FAILED_STATE_CHECK, the move is retried once at the number of sections, and the reply { moved: true, targetIndex, requestedTargetIndex, note } says so; if the retry gets no definite answer, the error keeps the first refusal and says the view may or may not have been moved.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID (tbl-prefixed)' },
        viewIdOrSectionId: { type: 'string', description: 'A view ID (viw...) or section ID (vsc...) to move' },
        targetIndex: { type: 'number', description: 'Destination index (0 = top). Per-section for in-section moves; per-table for section reorders.' },
        targetSectionId: { type: ['string', 'null'], description: 'Optional vsc-prefixed section ID to move INTO. Omit (or pass null) to move the view to ungrouped.' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'viewIdOrSectionId', 'targetIndex'],
    },
  },

  // ── View Columns (bulk visibility, ordering, freezing) ──
  {
    name: 'set_view_columns',
    description: 'One-shot view-column reset: hides every column then shows only `visibleColumnIds` in the given left-to-right order, with optional freeze. Use this for fresh view setup or full layout rewrites. Use `show_or_hide_view_columns` when you only want to toggle specific columns without touching the rest.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID (viw-prefixed)' },
        visibleColumnIds: { type: 'array', items: { type: 'string' }, description: 'Field IDs to show, in left-to-right order. All other fields are hidden.' },
        frozenColumnCount: { type: 'number', description: 'Optional. If set, freezes this many columns from the left.' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'visibleColumnIds'],
    },
  },
  {
    name: 'show_or_hide_all_columns',
    description: 'Show or hide every column in a view in one call. Use when you want a clean all-visible or all-hidden baseline. Use `set_view_columns` when you want to show a specific subset (it hides all then shows only the listed IDs). Use `show_or_hide_view_columns` for selective per-column toggles.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        visibility: { type: 'boolean', description: 'true to show all, false to hide all' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'visibility'],
    },
  },
  {
    name: 'move_visible_columns',
    description: 'Move columns by visible-only index (index 0 = leftmost shown column, hidden columns not counted). Use when you want to position relative to what the user sees. Use `move_overall_columns` when you need to position relative to the full underlying column order including hidden fields. ⚠️ The API preserves existing relative order of supplied IDs — to place columns in a custom sequence, issue one call per column with incrementing targets.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        columnIds: { type: 'array', items: { type: 'string' }, description: 'Field IDs to move as a contiguous block to targetVisibleIndex. ⚠️ The Airtable API preserves existing relative order of the supplied IDs — it does NOT re-sequence them by input array order. To place columns in a specific custom sequence, issue separate single-column calls with incrementing targets (e.g. ["fldA"]→1, ["fldB"]→2, ["fldC"]→3).' },
        targetVisibleIndex: { type: 'number', description: 'Destination index in the visible-only column ordering (0 = leftmost visible)' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'columnIds', 'targetVisibleIndex'],
    },
  },
  {
    name: 'move_overall_columns',
    description: 'Move one or more columns to a new position in the *overall* index (visible + hidden). Sibling of `move_visible_columns`. Index 0 is the leftmost column in the underlying full order.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        columnIds: { type: 'array', items: { type: 'string' }, description: 'Field IDs to move' },
        targetOverallIndex: { type: 'number', description: 'Destination index in the overall (visible + hidden) ordering' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'columnIds', 'targetOverallIndex'],
    },
  },
  {
    name: 'update_frozen_column_count',
    description: 'Set the frozen-column divider position for a grid view. The first N columns from the left are frozen and stay visible during horizontal scroll.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        frozenColumnCount: { type: 'number', description: 'Number of columns to freeze (counted from the left). 0 unfreezes all.' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'frozenColumnCount'],
    },
  },

  // ── View Presentation (cover image, color rules, cell wrap) ──
  {
    name: 'set_view_cover',
    description: 'Set the cover-image field and crop/fit mode for Kanban or Gallery views. Pass `coverColumnId: null` to remove the cover. Either field can be passed independently — the other is left untouched.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        coverColumnId: { type: ['string', 'null'], description: 'Attachment field ID to use as cover (or null to remove)' },
        coverFitType: { type: 'string', enum: ['fit', 'crop'], description: 'How the cover image is displayed' },
        debug: debugProp,
      },
      required: ['appId', 'viewId'],
    },
  },
  {
    name: 'set_view_color_config',
    description: 'Apply a color config to a view (Kanban / Gallery / Calendar). Currently supports `type: "selectColumn"` — card colors are taken from a single-select field\'s choice colors. Other types (e.g. rule-based coloring) exist in Airtable\'s UI but their payload shapes have not been fully captured yet — passing an unknown type is forwarded as-is so callers can experiment.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        colorConfig: {
          type: 'object',
          description: 'Color config object. Verified shape: { type: "selectColumn", selectColumnId: "fld...", colorDefinitions: null }.',
        },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'colorConfig'],
    },
  },
  {
    name: 'set_view_cell_wrap',
    description: 'Wrap long text in a view. shouldWrapCellValues (true to wrap, false to truncate) is the cell-wrap setting. shouldWrapCellValues does not exist on grid views (refused before any request), was refused by Airtable on a gallery view in one test (2026-12-11), and was recorded working on a kanban or gallery view in April 2026; which view types accept it is not known. Grid views have no cell-wrap setting: cell text wraps there when rows are taller (use update_view_row_height), so shouldWrapCellValues alone on a grid view is refused before any request. shouldAutoWrapHeaders (true or false) wraps the header row (the "Wrap headers" setting of a grid view; recorded on a grid view, not yet sent to Airtable by this server). Pass at least one of the two; both may be given. With both parameters on a grid view, the header setting is applied, the cell-wrap request is not sent and the reply says so; on another view, when the second request fails, the error says which setting was applied and which was not.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The view ID' },
        shouldWrapCellValues: { type: 'boolean', description: 'true to wrap, false to truncate cell text. Not for grid views (use update_view_row_height).' },
        shouldAutoWrapHeaders: { type: 'boolean', description: 'true to wrap the header row, false to truncate it' },
        debug: debugProp,
      },
      required: ['appId', 'viewId'],
    },
  },

  // ── Calendar metadata ──
  {
    name: 'set_calendar_date_columns',
    description: 'Set the date-column ranges shown on a Calendar view. Each entry is either { startColumnId } for single-point events or { startColumnId, endColumnId } for range events. The array form lets a single calendar overlay multiple date series at once (e.g. "Created date" + "Start → End range" together).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The Calendar view ID' },
        dateColumnRanges: {
          type: 'array',
          description: 'Array of date-column-range entries.',
          items: {
            type: 'object',
            properties: {
              startColumnId: { type: 'string', description: 'Field ID of the (start) date column' },
              endColumnId: { type: 'string', description: 'Optional. Field ID for range end — turns the entry into a range event.' },
            },
            required: ['startColumnId'],
          },
        },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'dateColumnRanges'],
    },
  },

  // ── Form metadata (legacy form views only — Interfaces / "builder forms" are out of scope) ──
  {
    name: 'set_form_metadata',
    description: `Update one or more legacy-form-view metadata properties in a single call. Unset properties are not touched. Each property fans out to its own atomic Airtable endpoint.

Supported properties:
  description                       — intro text shown above the form
  afterSubmitMessage                — "thank you" text after submission
  redirectUrl                       — URL to redirect to after submit
  refreshAfterSubmit                — post-submit behavior (e.g. "REFRESH_BUTTON")
  shouldAllowRequestCopyOfResponse  — boolean: show "send me a copy" toggle to respondents
  shouldAttributeResponses          — boolean: track which user submitted (for signed-in respondents)
  isAirtableBrandingRemoved         — boolean: hide Airtable branding (paid plans only)

Note: "form title" is the view name itself — use rename_view to change it. "Field labels on the form" use a per-field endpoint that has not been captured yet.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The form view ID' },
        description: { type: 'string', description: 'Intro text shown above the form (omit to leave unchanged)' },
        afterSubmitMessage: { type: 'string', description: 'Confirmation text shown after submission' },
        redirectUrl: { type: 'string', description: 'URL to redirect to after submit' },
        refreshAfterSubmit: { type: 'string', description: 'Post-submit behavior (e.g. "REFRESH_BUTTON")' },
        shouldAllowRequestCopyOfResponse: { type: 'boolean', description: 'Allow respondents to request a copy of their submission' },
        shouldAttributeResponses: { type: 'boolean', description: 'Track which signed-in user submitted each response' },
        isAirtableBrandingRemoved: { type: 'boolean', description: 'Hide the Airtable branding on the form (paid plans)' },
        debug: debugProp,
      },
      required: ['appId', 'viewId'],
    },
  },
  {
    name: 'set_form_submission_notification',
    description: 'Toggle email-on-submit notifications for a specific user on a form view. Per-user, not per-form (separate from set_form_metadata).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        viewId: { type: 'string', description: 'The form view ID' },
        userId: { type: 'string', description: 'The Airtable user ID to enable/disable notifications for (usr-prefixed)' },
        shouldEnable: { type: 'boolean', description: 'true to send email-on-submit, false to stop' },
        debug: debugProp,
      },
      required: ['appId', 'viewId', 'userId', 'shouldEnable'],
    },
  },

  // ── Field Extra Tools ──
  {
    name: 'update_field_description',
    description: 'Update the description text of a field.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        fieldId: { type: 'string', description: 'The field/column ID (e.g. "fldXXX")' },
        description: { type: 'string', description: 'The new description text' },
        debug: debugProp,
      },
      required: ['appId', 'fieldId', 'description'],
    },
  },
  {
    name: 'duplicate_field',
    description: 'Duplicate (clone) a field in a table. Optionally also duplicate the cell values.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID' },
        sourceFieldId: { type: 'string', description: 'The field ID to duplicate' },
        duplicateCells: { type: 'boolean', description: 'Also copy cell values. Default: false' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'sourceFieldId'],
    },
  },

  // ── Extension/Block Tools ──
  {
    name: 'create_extension',
    description: 'Create a new extension (block) in an Airtable base. Returns the block ID needed for installation. Use this to register custom extensions before installing them.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        name: { type: 'string', description: 'Name for the extension' },
        releaseId: { type: 'string', description: 'The release ID of the extension (e.g. "blrXXX")' },
        debug: debugProp,
      },
      required: ['appId', 'name', 'releaseId'],
    },
  },
  {
    name: 'create_extension_dashboard',
    description: 'Create a new extension dashboard page in a base. Extensions are installed onto dashboard pages.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        name: { type: 'string', description: 'Name for the dashboard page' },
        debug: debugProp,
      },
      required: ['appId', 'name'],
    },
  },
  {
    name: 'install_extension',
    description: 'Install an extension onto a dashboard page. Requires a block ID (from create_extension) and a page ID (from create_extension_dashboard).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        blockId: { type: 'string', description: 'The block ID (e.g. "blkXXX")' },
        pageId: { type: 'string', description: 'The dashboard page ID (e.g. "bipXXX")' },
        name: { type: 'string', description: 'Display name for this installation' },
        debug: debugProp,
      },
      required: ['appId', 'blockId', 'pageId', 'name'],
    },
  },
  {
    name: 'update_extension_state',
    description: 'Enable or disable an extension installation.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        installationId: { type: 'string', description: 'The block installation ID (e.g. "bliXXX")' },
        state: { type: 'string', description: '"enabled" or "disabled"' },
        debug: debugProp,
      },
      required: ['appId', 'installationId', 'state'],
    },
  },
  {
    name: 'rename_extension',
    description: 'Rename an installed extension.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        installationId: { type: 'string', description: 'The block installation ID (e.g. "bliXXX")' },
        name: { type: 'string', description: 'New name for the extension' },
        debug: debugProp,
      },
      required: ['appId', 'installationId', 'name'],
    },
  },
  {
    name: 'duplicate_extension',
    description: 'Duplicate an installed extension on a dashboard page.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        sourceInstallationId: { type: 'string', description: 'The installation ID to duplicate' },
        pageId: { type: 'string', description: 'The dashboard page to place the duplicate on' },
        debug: debugProp,
      },
      required: ['appId', 'sourceInstallationId', 'pageId'],
    },
  },
  {
    name: 'remove_extension',
    description: 'Remove an installed extension from a dashboard.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        installationId: { type: 'string', description: 'The block installation ID to remove (e.g. "bliXXX")' },
        debug: debugProp,
      },
      required: ['appId', 'installationId'],
    },
  },

  // ── Record Read Tools ──
  {
    name: 'query_records',
    description: 'Read records from an Airtable table view. Returns resolved field values including lookup fields. Supports optional client-side text search across all field values — unlike the REST API filterByFormula approach, this search works correctly on lookup fields. Fetch up to 1000 records per call.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID (e.g. "tblXXX")' },
        viewId: { type: 'string', description: 'The view ID (e.g. "viwXXX") — determines row order and visible fields' },
        columnIds: {
          type: 'array',
          description: 'Optional: specific field IDs to fetch. Omit to fetch all fields.',
          items: { type: 'string' },
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of records to fetch before filtering (1–1000). Default: 100. Increase if search returns too few results.',
        },
        search: {
          type: 'string',
          description: 'Optional case-insensitive substring to match against any field value. Works on lookup fields, formula fields, and multi-select arrays. Applied after fetching — increase limit if you need to search more records.',
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'viewId'],
    },
  },

  // ── Record Write Tools ──
  {
    name: 'duplicate_records',
    description: 'Duplicate one or more existing records within a table, with the request Airtable\'s own "Duplicate record" sends: Airtable copies the record (every field it copies when you duplicate a record in its UI, attachments included), one request per record, and the copy is added to the given view. The reply is { duplicated: [{ sourceRowId, newRowId }], failed, skippedAttachments? } (before version 2.7.4 duplicated was true, with count and rowIds). A failed entry is { sourceRowId, error, possiblyCreatedRowId? }: possiblyCreatedRowId means the request got no definite answer (no answer, or a status of 500 or above), so that record may exist: check before duplicating it again. skippedAttachments lists, per record, the attachments Airtable did not copy. The copy is added where a new record lands: the request leaves out the position in the view and the select cell that Airtable\'s web app also sends, and this has not been tried against Airtable.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID containing the records to duplicate' },
        viewId: { type: 'string', description: 'The view the copies are added to.' },
        sourceRowIds: {
          type: 'array',
          description: 'Array of record IDs to duplicate (e.g. ["recXXX", "recYYY"])',
          items: { type: 'string' },
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'viewId', 'sourceRowIds'],
    },
  },
  {
    name: 'create_records',
    description: 'Create one or more records in a table. Each item supplies cellValuesByColumnId (computed fields are read-only and must be omitted). Returns created record IDs. Per-row isolation: a failing row is reported, not fatal. A row Airtable refused wrote nothing; a failed entry with mayExist: true (its request got no answer, or Airtable answered with a status of 500 or above) carries the rowId that was sent, and that record may exist: look for it before creating it again. Every row is checked against the table schema before it is sent, when the schema can be read (it is read fresh once before a row is refused for an unknown field or choice). Date fields: send "YYYY-MM-DD" or an ISO 8601 timestamp with Z or an offset; a bare date is written as midnight UTC. Select cells take a choice id (sel…) or an exact choice name; multiple-select cells take an array of either.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID to create records in' },
        viewId: { type: 'string', description: 'Optional view ID used to position new rows within the view\'s row order; defaults to the table\'s first view.' },
        records: {
          type: 'array',
          description: 'Records to create, each { cellValuesByColumnId: { "<fieldId>": <value> }, sourceKey?: <any> }',
          items: { type: 'object' },
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'records'],
    },
  },
  {
    name: 'update_records',
    description: 'Update primitive / single-select cells of existing records via cellValuesByColumnId. Array cells (multi-select, links, attachments, multiple-collaborators) cannot be written here: a row that contains one is refused before anything is sent (create_records sets multi-select on a new record; upload_attachment adds files); a single collaborator cell (one user id) is written. Select cells take a choice id (sel…) or an exact choice name. Per-row isolation. Cells are written one request at a time: if a request fails, the cells before it stay written, and the failed entry lists writtenColumnIds, failedColumnId and notAttemptedColumnIds; when the failing request got no answer or a status of 500 or above, the entry also has failedCellMayHaveBeenWritten: true (that one cell may be written). Cells are checked against the table schema first when it can be read. Date fields: send "YYYY-MM-DD" or an ISO 8601 timestamp with Z or an offset; a bare date is written as midnight UTC.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID containing the records' },
        updates: {
          type: 'array',
          description: 'Updates, each { rowId: "recXXX", cellValuesByColumnId: { "<fieldId>": <value> } }',
          items: { type: 'object' },
        },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'updates'],
    },
  },
  {
    name: 'upload_attachment',
    description: "Upload attachments into an attachment cell by URL. Airtable's servers fetch each URL directly (the UI's 'Add attachment → Add URL') — bytes are NOT proxied through this server. Use for multipleAttachments fields, which update_records cannot set. Appends to the cell (calling twice adds two). Per-update isolation: a failing update is reported, not fatal.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        updates: {
          type: 'array',
          description: 'Attachments to upload, each { rowId: "recXXX", columnId: "fldXXX", url: "https://...", filename?: "name.jpg" }. filename defaults to the URL path basename.',
          items: {
            type: 'object',
            properties: {
              rowId:    { type: 'string', description: 'Record ID (recXXX)' },
              columnId: { type: 'string', description: 'Field/column ID (fldXXX)' },
              url:      { type: 'string', description: 'Public URL of the file to fetch and upload' },
              filename: { type: 'string', description: 'Optional filename override; defaults to the URL path basename' },
            },
            required: ['rowId', 'columnId', 'url'],
          },
        },
        debug: debugProp,
      },
      required: ['appId', 'updates'],
    },
  },
  {
    name: 'delete_records',
    description: 'Delete one or more records from a table in a single batch call. The returned deleted count equals rowIds.length (optimistic) — already-deleted rows are silently skipped by the server.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'The Airtable base/application ID' },
        tableId: { type: 'string', description: 'The table ID containing the records' },
        rowIds: { type: 'array', description: 'Record IDs to delete (e.g. ["recXXX"])', items: { type: 'string' } },
        viewId: { type: 'string', description: 'Optional view ID passed as UI context; does NOT filter which records are deleted — rowIds is the sole selector.' },
        debug: debugProp,
      },
      required: ['appId', 'tableId', 'rowIds'],
    },
  },
  // ── Sync Tools ──
  {
    name: 'sync_base',
    description: 'Base-to-base schema + record sync. IMPORTANT: BOTH mode="plan" and mode="apply" run as BACKGROUND JOBS — they return {jobId, planId, status:"running"} IMMEDIATELY (jobId === planId), NOT a synchronous result; poll mode="status" with that planId to get progress and the final result. mode="plan" (read-only, does NOT mutate): computes an ordered plan (tables/fields to create/update + orphans + warnings) by comparing source/dest schema; when the job finishes, mode="status" returns the plan digest in planDigest. mode="apply" (requires planId from a prior plan): executes the saved plan against the destination — creates tables, reconciles the primary, creates scalar/link/computed fields (source->dest reference remapping + formula validation), applies non-destructive field updates, then runs the RECORD sync (two-pass cells + links, attachments, view-filter restore); aborts if the destination drifted since the plan. mode="status" (poll a plan OR apply job by its planId): returns { phase: "planning"|"schema"|"records"|"done"|"failed", status, recordsMapped, summary, schemaResult?, recordsResult?, result?, planDigest? }. planDigest is human-only by default ({ human, machineOmitted: true }) — pass verbose:true for the full planDigest.machine. Field-mapping errors, APPLY_LOCKED, and DRIFT surface HERE (phase="failed" or an aborted schemaResult), not as a synchronous error. mode="reconcile" (SYNCHRONOUS): rebuild/repair the record map — existence-prune dead idmap entries, optional natural-key re-match per table. mode="diff" (SYNCHRONOUS): schema digest comparing source and destination WITHOUT saving a plan; returns a diffId and summary; pass detail=<section> to drill into a section of a prior diff.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['plan', 'apply', 'reconcile', 'status', 'diff'], description: '"plan" (BACKGROUND job: computes a plan and returns a jobId immediately — poll mode="status" for the digest), "apply" (BACKGROUND job: runs the schema phase then the record sync, returns a jobId immediately — poll mode="status"), "status" (poll a plan OR apply job by planId for its phase + result), "reconcile" (SYNCHRONOUS: rebuild/repair the record map — existence-prune dead entries, optional natural-key re-match), or "diff" (SYNCHRONOUS: schema digest comparing source and destination without saving a plan; optionally drill into a section with detail=<section>).' },
        sourceAppId: { type: 'string', description: 'Source base/application ID to copy schema FROM. mode="apply" and mode="reconcile" are refused (SAME_BASE) when it equals destAppId; plan and diff accept it.' },
        destAppId: { type: 'string', description: 'Destination base/application ID to copy schema TO' },
        planId: { type: 'string', description: 'Required for mode="apply" (the planId from a prior mode="plan" run) and mode="status" (the jobId returned by mode="plan" OR mode="apply" — jobId === planId).' },
        naturalKeys: { type: 'object', description: 'Map of tableName → fieldName to use as a natural key for record identity matching (e.g. { "Projects": "Name" }). Applies to mode="reconcile" (repairs the record map via natural-key re-match after manual edits) AND mode="apply" (auto pre-pass before Pass 1: matches existing dest records by key so they are updated rather than duplicated; also protects real-but-unmapped dest records from mirror-policy deletion). Omit for existence-prune only (reconcile) or pure ID-based sync (apply). The key field MUST be stable across bases: autoNumber renumbers on creation (bad key); name/email/injected InjectID are good keys.', additionalProperties: { type: 'string' } },
        detail: { type: 'string', description: 'Used only by mode="diff": section name to drill into (e.g. a table name or action key). Requires diffId.' },
        diffId: { type: 'string', description: 'Used by mode="diff": ID of a prior diff to retrieve or drill into. If omitted on the initial call, one is generated automatically.' },
        offset: { type: 'number', description: 'Used by mode="diff" with detail: skip this many entries before returning results.' },
        limit: { type: 'number', description: 'Used by mode="diff" with detail: maximum number of entries to return.' },
        direction: { type: 'string', enum: ['to-dest', 'to-source'], description: 'Used only by mode="plan": direction of the changeset. "to-dest" (default) brings the destination base up to date with the source. "to-source" swaps the roles so the changeset targets the source base (makes the source match the destination).' },
        skip: { type: 'array', items: { type: 'string' }, description: 'Used only by mode="apply": list of changeIds to skip (actions with a matching changeId are counted as skipped but not applied). Use changeIds from the plan output.' },
        policy: { type: 'string', enum: ['mirror', 'overlay', 'preserve'], description: 'Used by mode="apply" for the record reconciliation preset. "mirror" = converge dest toward source (delete dest-only records, overwrite dest edits); "overlay" = keep dest-only records, source updates win on conflicts (default); "preserve" = keep dest-only records and never overwrite dest edits. Requires confirmDeletions=true to actually delete in mirror mode. NOTE: "mirror" does NOT make the destination byte-identical — two removals are deferred and are reported, not performed: dest-extra LINKED-RECORD entries are never unlinked (Pass 2 only adds), and a source row that CLEARED its attachments leaves the dest attachment cell untouched. Watch for RECORD_LINK_EXTRA / attachment warnings in the result.' },
        policyOverrides: { type: 'object', description: 'Used by mode="apply": per-table reconciliation preset overrides. Maps table name → preset (e.g. { "Games": "preserve" }). Overrides the global policy for the named tables.', additionalProperties: { type: 'string', enum: ['mirror', 'overlay', 'preserve'] } },
        confirmDeletions: { type: 'boolean', description: 'Used by mode="apply" with policy="mirror": must be set to true to actually delete dest-only RECORDS and dest-only FIELDS/VIEWS. Without it, mirror mode reports a DELETION_GATED count and deletes nothing for records; orphan fields/views are reported and kept.' },
        confirmTableDeletions: { type: 'boolean', description: 'Used by mode=apply with policy=mirror: required to delete whole dest-only TABLES. confirmDeletions alone never drops a table; without confirmTableDeletions, orphan tables report TABLE_DELETION_GATED and are kept.' },
        confirmRetypes: { type: 'boolean', description: 'Used by mode=apply: required to apply a matched field\'s SCALAR type change to the destination (source-wins). Without it, a diverging scalar type reports RETYPE_GATED and the field is kept. Non-scalar retypes (to/from formula/rollup/lookup/count/autoNumber/link/attachment) stay RETYPE_DEFERRED.' },
        strictDrift: { type: 'boolean', description: 'Used by mode=plan: also hash live VIEW CONFIG (filters/sorts/groups/colors/column order) into the plan\'s drift fingerprint, so a collaborator editing a view between plan and apply is detected. Costs one extra ~1s read PER VIEW on every apply of this plan (minutes on a view-heavy base) — which is why it is off by default. Field types, options, choices, formulas and descriptions are ALWAYS covered regardless of this flag. Recorded on the plan; apply reuses the plan\'s setting.' },
        resumeAfterDrift: { type: 'boolean', description: 'Used by mode=apply: continue a partially-applied plan even though the destination no longer matches the plan\'s fingerprint. A plan with prior progress has already mutated the destination itself, so some divergence is expected — but a collaborator\'s edit is indistinguishable from here, and the remaining actions (including deletions) would overwrite it. Prefer re-running mode=plan. Without this flag such an apply aborts with RESUME_DRIFT instead of silently overwriting.' },
        fieldMappings: { type: 'object', description: 'Field mapping overrides: maps table name → { sourceField: destField } to inject a source field\'s value into a different (writable scalar) dest field during record sync. Example: { "Games": { "Title": "Name" } }. In mode="plan" and mode="diff", fieldMappings are validated against the two schemas (dry-run, no mutation) and errors are returned in fieldMappingErrors.', additionalProperties: { type: 'object', additionalProperties: { type: 'string' } } },
        verbose: { type: 'boolean', description: 'Used only by mode="status": by default planDigest is projected to { human, machineOmitted: true } (the full machine payload can be tens of thousands of lines on a view-heavy base and pushes the useful result fields out of the response — it always stays on disk). Set verbose:true to get the full planDigest.machine back in the response.' },
        debug: debugProp,
      },
      required: ['mode', 'sourceAppId', 'destAppId'],
    },
  },

  // ── Daemon ──
  {
    name: 'manage_daemon',
    description:
      'Inspect and control the MCP daemon this server runs in. action="status" is the diagnostic to reach for FIRST when tools start failing: it reports whether a daemon is running and whether YOU are it, the transport, uptime, version/provenance, the tunnel URL, and — the part nothing else exposes — the live session state (sessionDead, the last circuit-breaker trip INCLUDING Airtable\'s own response body, and the browser/auth busy queue) and, in byo / direct-login mode, where the credentials come from (session.credentials: memory, environment, secret-store or plaintext-file, never a value). In direct-login mode session.loginBudget is the login state shared by every process on this machine and kept across restarts (failed attempts in the last hour, and any wait before the next attempt, such as one set by Airtable\'s bot protection), which session.login (this process\'s memory only) loses on a restart; session.sessionCache says whether the opt-in saved login session (AIRTABLE_SESSION_CACHE) is on, whether this process runs on a saved session or saved one after its login, and where it is kept. That is how you tell "daemon gone" from "session dead" from "browser busy" instead of guessing. ' +
      'action="doctor" is the interpreted version: ONE call that checks the lockfile, the daemon, the file a daemon starts from, the versions, a deliberate-stop marker, the daemon\'s configuration, whether credentials exist for the auth mode in effect (names the source, never a value) and the Airtable session, and returns for each check pass / warn / fail / skip with what to do about it. It is read-only and sends nothing to Airtable unless probe=true, which tests the login for real (in browser mode that can open a browser). ' +
      'Availability: status and doctor work in every tool profile; the control actions below need the "daemon" tool category (the full profile, or custom with it on). ' +
      'Control actions: start (idempotent; reuses a healthy daemon rather than starting a second one), restart, stop (writes a sentinel so the VS Code extension does not silently respawn it), tunnel_enable, tunnel_disable, token_rotate. ' +
      'stop/restart answer first and exit afterwards, so this call returns normally and the daemon goes away a moment later. A restart carries the credentials held in the daemon\'s memory over to the replacement; a stop loses them (the reply warns when this daemon holds the only copy). token_rotate and tunnel_* are loopback-only and are refused for callers arriving through the tunnel; status is returned to them with host-identifying fields blanked. The bearer token is never returned to anyone. ' +
      'Interactive tunnel setup (cloudflared login, creating a named tunnel) is deliberately NOT here — use the CLI or the VS Code dashboard.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'start', 'restart', 'stop', 'tunnel_enable', 'tunnel_disable', 'token_rotate', 'doctor'],
          description: 'What to do. Start with "status" (raw state) or "doctor" (a verdict and a fix per check) — both are read-only, never touch the lockfile, and are available in every tool profile; every other action needs the "daemon" tool category.',
        },
        probe: {
          type: 'boolean',
          description: 'Used only by action="doctor". Default false: nothing is sent to Airtable. true: also test the login now (a request to Airtable; in browser mode this can open a browser).',
        },
        provider: {
          type: 'string',
          enum: ['cf-quick', 'cf-named'],
          description: 'Used only by action="tunnel_enable": which tunnel provider to start. Defaults to the persisted preference (usually "cf-quick"). "ngrok" is not available here — its authtoken lives in VS Code SecretStorage and never reaches the daemon.',
        },
        domain: {
          type: 'string',
          description: 'Used only by action="tunnel_enable": optional custom hostname for providers that support one.',
        },
        reason: {
          type: 'string',
          description: 'Used only by action="stop": a short note recorded in the stop sentinel, so a human reading ~/.airtable-user-mcp/daemon.stopped later knows why the daemon is down.',
        },
        // No `debug` here: there is no raw Airtable response to dump — the whole
        // result already IS the diagnostic payload.
      },
      required: ['action'],
    },
  },
];

// ─── Meta-Tool: manage_tools ─────────────────────────────────

const MANAGE_TOOLS_DEF = {
  name: 'manage_tools',
  description:
    'Control which tools are available. Actions: list_profiles, switch_profile, ' +
    'get_tool_status, toggle_tool, toggle_category. Use this to switch between ' +
    'read-only, safe-write, full, or custom profiles, or enable/disable individual tools.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list_profiles', 'switch_profile', 'get_tool_status', 'toggle_tool', 'toggle_category'],
        description: 'The action to perform',
      },
      profile: {
        type: 'string',
        description: 'Profile name for switch_profile action (read-only, safe-write, full, custom)',
      },
      tool: {
        type: 'string',
        description: 'Tool name for toggle_tool action',
      },
      category: {
        type: 'string',
        // Derived from CATEGORY_LABELS, not hand-listed: the hand-written list this
        // replaces named 8 of the then-15 categories and had no way to notice when a
        // new one shipped, so the model could not discover `sync` or `daemon` existed.
        enum: Object.keys(CATEGORY_LABELS),
        description: `Category name for toggle_category action (${Object.keys(CATEGORY_LABELS).join(', ')})`,
      },
      enabled: {
        type: 'boolean',
        description: 'Enable (true) or disable (false) for toggle_tool / toggle_category actions',
      },
    },
    required: ['action'],
  },
};

/**
 * The manage_tools definition with the profile summary appended: what the active
 * profile hides, so a model that scans the listing can still discover it (the
 * 2026-04-30 report §1.2: hidden tools look "missing"). One function for the
 * in-process server and the daemon, so the two cannot drift.
 *
 * "Hidden" comes from enabledToolNames(), NOT from the filtered listing: a tool whose
 * always-on actions stay available (manage_daemon: status, doctor) is listed in its
 * restricted form but is still off, and its control actions are what the profile hides.
 */
function buildManageToolsDef(tc) {
  const enabled = tc.enabledToolNames();
  const hiddenByCategory = {};
  for (const [tool, cat] of Object.entries(TOOL_CATEGORIES)) {
    if (enabled.has(tool)) continue;
    const always = Object.hasOwn(ALWAYS_ON_ACTIONS, tool) ? ALWAYS_ON_ACTIONS[tool] : null;
    (hiddenByCategory[cat] ??= []).push(
      always ? `${tool} (control actions; ${joinWithAnd(always)} stay available)` : tool,
    );
  }
  const hiddenSummary = Object.entries(hiddenByCategory)
    .map(([cat, tools]) => `${cat}: ${tools.join(', ')}`)
    .join(' | ');
  return {
    ...MANAGE_TOOLS_DEF,
    description: hiddenSummary
      ? `${MANAGE_TOOLS_DEF.description}\n\nActive profile: "${tc.activeProfile}". ` +
        `Hidden by current profile (call get_tool_status to inspect, switch_profile or ` +
        `toggle_category to enable): ${hiddenSummary}.`
      : `${MANAGE_TOOLS_DEF.description}\n\nActive profile: "${tc.activeProfile}" — all tools enabled.`,
  };
}

// The totals manage_tools reports are the tools a profile can switch (TOOL_CATEGORIES). The server
// lists one more, manage_tools itself, which is always available and in no category. Counts are
// pinned elsewhere (check-tool-sync, the extension mirror), so this note is what explains the gap.
const MANAGE_TOOLS_COUNT_NOTE =
  `The counts cover the ${Object.keys(TOOL_CATEGORIES).length} tools that profiles can turn on and off; manage_tools itself is always available and is not counted.`;

// ─── Tool Router ──────────────────────────────────────────────

const handlers = {
  // ── Reads ──

  async get_base_schema({ appId, debug }) {
    const raw = await client.getApplicationData(appId);
    const tables = raw?.data?.tableSchemas || raw?.data?.tables || [];
    const summary = tables.map(t => ({
      id: t.id,
      name: t.name,
      fieldCount: (t.columns || t.fields || []).length,
      viewCount: (t.views || []).length,
      fields: (t.columns || t.fields || []).map(f => ({
        id: f.id,
        name: f.name,
        type: f.type,
        typeOptions: f.typeOptions,
      })),
      views: (t.views || []).map(v => ({ id: v.id, name: v.name, type: v.type })),
    }));
    return ok(summary, raw, debug);
  },

  async list_tables({ appId, debug }) {
    const raw = await client.getScaffoldingData(appId);
    // Pass the full response — the scaffolding endpoint returns tableById at the top
    // level (no `.data` wrapper). parseScaffoldingTables accepts either shape.
    const tables = client.parseScaffoldingTables(raw);
    const summary = tables.map(t => ({
      id: t.id,
      name: t.name,
    }));
    return ok(summary, raw, debug);
  },

  async get_table_schema({ appId, tableIdOrName, debug }) {
    const table = await client.resolveTable(appId, tableIdOrName);
    const summary = {
      id: table.id,
      name: table.name,
      fields: (table.columns || table.fields || []).map(f => ({
        id: f.id,
        name: f.name,
        type: f.type,
        typeOptions: f.typeOptions,
      })),
      views: (table.views || []).map(v => ({ id: v.id, name: v.name, type: v.type })),
    };
    return ok(summary, table, debug);
  },

  async list_fields({ appId, tableIdOrName, fieldType, nameContains, includeOptions, debug }) {
    const table = await client.resolveTable(appId, tableIdOrName);
    // typeOptions is opt-in: full options for every field can run to hundreds of KB on a
    // wide table (formula dependency graphs, select choice maps) and blow the MCP window.
    let fields = (table.columns || table.fields || []).map(f => ({
      id: f.id,
      name: f.name,
      type: f.type,
      ...(includeOptions ? { typeOptions: f.typeOptions } : {}),
    }));
    if (fieldType) fields = fields.filter(f => f.type === fieldType);
    if (nameContains) {
      const needle = nameContains.toLowerCase();
      fields = fields.filter(f => f.name.toLowerCase().includes(needle));
    }
    return ok(fields, table, debug);
  },

  async list_views({ appId, tableIdOrName, debug }) {
    const table = await client.resolveTable(appId, tableIdOrName);
    const views = (table.views || []).map(v => ({
      id: v.id,
      name: v.name,
      type: v.type,
    }));
    return ok(views, table, debug);
  },

  async get_view({ appId, viewId, debug }) {
    const result = await client.getView(appId, viewId);
    return ok(result, result, debug);
  },

  // ── Table Mutations ──

  async create_table({ appId, name, debug }) {
    const result = await client.createTable(appId, name);
    return ok(
      { created: true, tableId: result.tableId, name },
      result,
      debug,
    );
  },

  async rename_table({ appId, tableId, newName, debug }) {
    const result = await client.renameTable(appId, tableId, newName);
    return ok(
      { renamed: true, tableId, newName },
      result,
      debug,
    );
  },

  async delete_table({ appId, tableId, expectedName, debug }) {
    const result = await client.deleteTable(appId, tableId, expectedName);
    return ok(
      { deleted: true, tableId, name: expectedName },
      result,
      debug,
    );
  },

  // ── Record Template Mutations ──

  async list_record_templates({ appId, tableId, debug }) {
    const raw = await client.listRowTemplates(appId, tableId);
    return ok(raw.templates, raw._raw, debug);
  },

  async create_record_template({ appId, tableId, name, debug }) {
    const result = await client.createRowTemplate(appId, tableId, name);
    return ok({ created: true, templateId: result.templateId }, result, debug);
  },

  async rename_record_template({ appId, templateId, name, debug }) {
    const result = await client.renameRowTemplate(appId, templateId, name);
    return ok({ updated: true, templateId, name }, result, debug);
  },

  async update_record_template_description({ appId, templateId, description, debug }) {
    const result = await client.updateRowTemplateDescription(appId, templateId, description);
    return ok({ updated: true, templateId }, result, debug);
  },

  async set_record_template_cell({ appId, templateId, columnId, cellObject, debug }) {
    const result = await client.setRowTemplateCell(appId, templateId, columnId, cellObject);
    return ok({ updated: true, templateId, columnId }, result, debug);
  },

  async set_record_template_visible_columns({ appId, templateId, columnIds, isPartialSelection, debug }) {
    const result = await client.setRowTemplateVisibleColumns(appId, templateId, columnIds, isPartialSelection ?? true);
    return ok({ updated: true, templateId, columnCount: columnIds.length }, result, debug);
  },

  async duplicate_record_template({ appId, sourceTemplateId, tableId, newName, debug }) {
    const result = await client.duplicateRowTemplate(appId, sourceTemplateId, tableId, newName);
    return ok({ duplicated: true, newTemplateId: result.newTemplateId }, result, debug);
  },

  async apply_record_template({ appId, templateId, debug }) {
    const result = await client.applyRowTemplate(appId, templateId);
    return ok({ applied: true, templateId, note: 'Airtable does not return the new record\'s id; find the record with query_records.' }, result, debug);
  },

  async delete_record_template({ appId, templateId, debug }) {
    const result = await client.deleteRowTemplate(appId, templateId);
    return ok({ deleted: true, templateId }, result, debug);
  },

  // ── Field Mutations ──

  async create_field({ appId, tableId, name, fieldType, typeOptions, description, insertAfterFieldId, debug }) {
    const result = await client.createField(appId, tableId, {
      name,
      type: fieldType,
      typeOptions: typeOptions || {},
      description,
      insertAfterFieldId,
    });
    return ok(
      {
        created: true,
        fieldId: result.columnId,
        name,
        type: fieldType,
        ...(result.storedType ? { storedType: result.storedType } : {}),
      },
      result,
      debug,
    );
  },

  async create_formula_field({ appId, tableId, name, formulaText, formulaFilePath, debug }) {
    if (formulaText == null && !formulaFilePath) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: 'Provide formulaText or formulaFilePath' }) }], isError: true };
    }
    let formula;
    if (formulaFilePath) {
      let raw;
      try {
        raw = await readFile(formulaFilePath, 'utf8');
      } catch (err) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: `Cannot read formulaFilePath: ${err.message}` }) }],
          isError: true,
        };
      }
      formula = stripHeader(raw, 'formula').text;
    } else {
      formula = stripHeader(formulaText, 'formula').text;
    }
    return handlers.create_field({
      appId, tableId, name,
      fieldType: 'formula',
      typeOptions: { formulaText: formula },
      debug,
    });
  },

  async validate_formula({ appId, tableId, formulaText, debug }) {
    const clean = stripHeader(formulaText, 'formula').text;
    const result = await validateFormulaWithReasons(client, appId, tableId, clean);
    return ok(result, result, debug);
  },

  async lint_airtable_code({ language, text }) {
    try {
      return ok(lintAirtableCode({ language, text }));
    } catch (e) {
      return err(e.message);
    }
  },

  async download_formula_field({ appId, fieldId, outputPath, debug }) {
    const raw = await client.getApplicationData(appId);
    const tables = raw?.data?.tableSchemas || raw?.data?.tables || [];
    let foundField = null;
    let foundTableId = null;
    for (const table of tables) {
      const fields = table.columns || table.fields || [];
      const field = fields.find(f => f.id === fieldId);
      if (field) {
        foundField = field;
        foundTableId = table.id;
        break;
      }
    }
    if (!foundField) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: `Field ${fieldId} not found in base ${appId}` }) }], isError: true };
    }
    if (foundField.type !== 'formula') {
      return { content: [{ type: 'text', text: JSON.stringify({ error: `Field ${fieldId} is type "${foundField.type}", not formula` }) }], isError: true };
    }
    // Live Airtable internal API stores formula text under typeOptions.formulaTextParsed.
    // typeOptions.formulaText is the historical key kept as a fallback.
    // formulaTextParsed encodes field refs as {column_value_fldXXX} placeholders — resolve
    // them to real field names so the file is readable and round-trips through upload.
    const formulaText = formulaRefsToNames(
      foundField.typeOptions?.formulaTextParsed
        || foundField.typeOptions?.formulaText
        || foundField.typeOptions?.formula
        || foundField.formula
        || '',
      buildFieldNameMap(tables),
    );
    const fieldName = foundField.name ?? fieldId;
    const description = foundField.description ?? '';
    const resultType = foundField.typeOptions?.resultType ?? '';
    if (!outputPath) {
      return ok({ written: false, formulaText, fieldName, tableId: foundTableId, description, resultType }, raw, debug);
    }
    const headerLines = [
      `# AT: appId=${appId} tableId=${foundTableId} fieldId=${fieldId} fieldName="${headerSafe(fieldName)}"`,
      description ? `# AT: description="${description.replace(/\n/g, ' ').replace(/"/g, "'")}"` : null,
      resultType ? `# AT: resultType=${resultType}` : null,
    ].filter(Boolean).join('\n');
    const content = headerLines + '\n' + formulaText;
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, content, 'utf8');
    return ok({ written: true, path: outputPath, fieldName, tableId: foundTableId, bytes: Buffer.byteLength(content) }, raw, debug);
  },

  async download_base_formulas({ appId, outputDir, debug }) {
    const baseDir = outputDir || process.cwd();
    const raw = await client.getApplicationData(appId);
    const tables = raw?.data?.tableSchemas || raw?.data?.tables || [];
    const fldNames = buildFieldNameMap(tables);
    const written = [];

    for (const table of tables) {
      const fields = table.columns || table.fields || [];
      const formulaFields = fields.filter(f => f.type === 'formula');
      if (formulaFields.length === 0) continue;

      // Table names come from the base, not from us. confineToDir also rejects a
      // dot-only name: the old sanitiser stripped separators but not `.`, so a
      // table named `..` wrote every file one directory above the chosen one.
      const tableDir = confineToDir(baseDir, table.name ?? table.id);
      await mkdir(tableDir, { recursive: true });

      for (const field of formulaFields) {
        const formulaText = formulaRefsToNames(
          field.typeOptions?.formulaTextParsed
            || field.typeOptions?.formulaText
            || field.typeOptions?.formula
            || field.formula
            || '',
          fldNames,
        );
        const fieldName = field.name ?? field.id;
        const description = field.description ?? '';
        const resultType = field.typeOptions?.resultType ?? '';

        const headerLines = [
          `# AT: appId=${appId} tableId=${table.id} fieldId=${field.id} fieldName="${headerSafe(fieldName)}"`,
          description ? `# AT: description="${description.replace(/\n/g, ' ').replace(/"/g, "'")}"` : null,
          resultType ? `# AT: resultType=${resultType}` : null,
        ].filter(Boolean).join('\n');

        const filePath = confineToDir(tableDir, `${fieldName}.formula`);
        const content = headerLines + '\n' + formulaText;
        await writeFile(filePath, content, 'utf8');
        written.push({ path: filePath, tableName: table.name, tableId: table.id, fieldName, fieldId: field.id });
      }
    }

    return ok({ tablesProcessed: tables.length, filesWritten: written.length, files: written }, raw, debug);
  },

  async update_field_config({ appId, fieldId, fieldType, typeOptions, debug }) {
    const opts = { ...typeOptions };
    if (fieldType === 'formula' && typeof opts.formulaText === 'string') {
      opts.formulaText = stripHeader(opts.formulaText, 'formula').text;
    }
    const result = await client.updateFieldConfig(appId, fieldId, {
      type: fieldType,
      typeOptions: opts,
    });
    return ok(
      { updated: true, fieldId, type: fieldType },
      result,
      debug,
    );
  },

  async update_formula_field({ appId, fieldId, formulaText, formulaFilePath, debug }) {
    if (formulaText == null && !formulaFilePath) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: 'Provide formulaText or formulaFilePath' }) }], isError: true };
    }
    let formula;
    if (formulaFilePath) {
      let raw;
      try {
        raw = await readFile(formulaFilePath, 'utf8');
      } catch (err) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: `Cannot read formulaFilePath: ${err.message}` }) }],
          isError: true,
        };
      }
      formula = stripHeader(raw, 'formula').text;
    } else {
      formula = stripHeader(formulaText, 'formula').text;
    }
    // Preserve writable format settings (format, precision, symbol, etc.) from the
    // existing field so they survive the formula update (#17).
    // Only whitelisted keys are picked — spreading all typeOptions causes a 422 because
    // the schema response includes read-only computed keys (formulaTextParsed, dependencies,
    // resultType, resultIsArray) that the internal API rejects on write (#17 regression).
    const FORMULA_FORMAT_KEYS = [
      'format', 'precision', 'symbol', 'negative', 'percentV2',
      'dateFormat', 'timeFormat', 'timeZone', 'isDateTime', 'shouldDisplayTimeZone',
    ];
    let formatOptions = {};
    try {
      const { field } = await client.resolveField(appId, fieldId);
      const to = field?.typeOptions || {};
      for (const key of FORMULA_FORMAT_KEYS) {
        if (key in to) formatOptions[key] = to[key];
      }
    } catch (_) {
      // resolveField failure is non-fatal; proceed with formulaText only
    }
    return handlers.update_field_config({
      appId, fieldId,
      fieldType: 'formula',
      typeOptions: { ...formatOptions, formulaText: formula },
      debug,
    });
  },

  async rename_field({ appId, fieldId, newName, debug }) {
    const result = await client.renameField(appId, fieldId, newName);
    return ok(
      { renamed: true, fieldId, newName },
      result,
      debug,
    );
  },

  async delete_field({ appId, fieldId, expectedName, force, debug }) {
    const result = await client.deleteField(appId, fieldId, expectedName, { force: !!force, debug: !!debug });
    if (result.deleted) {
      return ok(
        { deleted: true, fieldId, name: expectedName, forced: result.forced || false },
        result,
        debug,
      );
    }
    // Has dependents — a short refusal; the server's raw dependency graph (hundreds of KB) only with debug.
    const { rawDependencyGraph, ...refusal } = result;
    return ok(refusal, rawDependencyGraph ? { rawDependencyGraph } : null, debug);
  },

  async delete_fields({ appId, fields, force, checkpointFile, debug }) {
    if (!Array.isArray(fields) || fields.length === 0) {
      return err('fields must be a non-empty array of { fieldId, expectedName } objects');
    }

    const checkpointPath = typeof checkpointFile === 'string' && checkpointFile ? checkpointFile : null;

    const result = await client.deleteFields(appId, fields, {
      force: !!force,
      onProgress: checkpointPath
        ? async ({ index, total, succeeded, failed, settledFieldIds }) => {
            // remaining = the fields not settled yet (deleted, or failed for good), whatever order they were processed in
            const settled = new Set(settledFieldIds || []);
            const checkpoint = {
              appId,
              processedUpTo: index,
              total,
              remaining: settledFieldIds ? fields.filter((f) => !settled.has(f.fieldId)) : fields.slice(index + 1),
              succeededCount: succeeded,
              failedCount: failed,
              savedAt: new Date().toISOString(),
            };
            await writeFile(checkpointPath, JSON.stringify(checkpoint, null, 2)).catch(() => {});
          }
        : undefined,
    });

    return okText(deleteFieldsReplyText(result, fields.length), result, debug);
  },

  // ── View Mutations ──

  async create_view({ appId, tableId, name, type, copyFromViewId, debug }) {
    const result = await client.createView(appId, tableId, {
      name,
      type: type || 'grid',
      copyFromViewId,
    });
    return ok(
      { created: true, viewId: result.viewId, name, type: type || 'grid', ...(result.note ? { note: result.note } : {}) },
      result,
      debug,
    );
  },

  async duplicate_view({ appId, tableId, sourceViewId, newName, debug }) {
    const result = await client.duplicateView(appId, tableId, sourceViewId, newName);
    return ok(
      { duplicated: true, viewId: result.viewId, name: newName, sourceViewId },
      result,
      debug,
    );
  },

  async rename_view({ appId, viewId, newName, debug }) {
    const result = await client.renameView(appId, viewId, newName);
    return ok(
      { renamed: true, viewId, newName },
      result,
      debug,
    );
  },

  async delete_view({ appId, viewId, debug }) {
    const result = await client.deleteView(appId, viewId);
    return ok(
      { deleted: true, viewId },
      result,
      debug,
    );
  },

  async update_view_description({ appId, viewId, description, debug }) {
    const result = await client.updateViewDescription(appId, viewId, description);
    return ok(
      { updated: true, viewId },
      result,
      debug,
    );
  },

  async update_view_filters({ appId, viewId, filters, operation, debug }) {
    let effectiveFilters = filters;
    if (operation === 'append') {
      const current = await client.getView(appId, viewId);
      const existing = current.filters || { filterSet: [], conjunction: 'and' };
      const baseSet = Array.isArray(existing.filterSet) ? existing.filterSet : [];
      const addSet = Array.isArray(filters?.filterSet) ? filters.filterSet : [];
      effectiveFilters = {
        filterSet: [...baseSet, ...addSet],
        conjunction: filters?.conjunction || existing.conjunction || 'and',
      };
    }
    const result = await client.updateViewFilters(appId, viewId, effectiveFilters);
    return ok(
      { updated: true, viewId, operation: operation || 'replace', filterCount: Array.isArray(effectiveFilters?.filterSet) ? effectiveFilters.filterSet.length : 0 },
      result,
      debug,
    );
  },

  async reorder_view_fields({ appId, viewId, fieldOrder, debug }) {
    const result = await client.reorderViewFields(appId, viewId, fieldOrder);
    return ok(
      { reordered: true, viewId, fieldCount: Object.keys(fieldOrder).length },
      result,
      debug,
    );
  },

  async show_or_hide_view_columns({ appId, viewId, columnIds, visibility, debug }) {
    const result = await client.showOrHideColumns(appId, viewId, columnIds, visibility);
    return ok(
      { updated: true, viewId, columnIds, visibility },
      result,
      debug,
    );
  },

  async apply_view_sorts({ appId, viewId, sorts, operation, debug }) {
    let effectiveSorts = sorts;
    if (operation === 'append') {
      const current = await client.getView(appId, viewId);
      const existing = Array.isArray(current.sorts) ? current.sorts : [];
      effectiveSorts = [...existing, ...(Array.isArray(sorts) ? sorts : [])];
    }
    const result = await client.applySorts(appId, viewId, effectiveSorts);
    return ok(
      { updated: true, viewId, operation: operation || 'replace', sortCount: effectiveSorts.length },
      result,
      debug,
    );
  },

  async update_view_group_levels({ appId, viewId, groupLevels, operation, debug }) {
    let effectiveLevels = groupLevels;
    if (operation === 'append') {
      const current = await client.getView(appId, viewId);
      const existing = Array.isArray(current.groupLevels) ? current.groupLevels : [];
      effectiveLevels = [...existing, ...(Array.isArray(groupLevels) ? groupLevels : [])];
    }
    const result = await client.updateGroupLevels(appId, viewId, effectiveLevels);
    return ok(
      { updated: true, viewId, operation: operation || 'replace', groupCount: effectiveLevels.length },
      result,
      debug,
    );
  },

  async update_view_row_height({ appId, viewId, rowHeight, debug }) {
    const result = await client.updateRowHeight(appId, viewId, rowHeight);
    return ok(
      { updated: true, viewId, rowHeight },
      result,
      debug,
    );
  },

  // ── View Sections ──

  async list_view_sections({ appId, tableIdOrName, debug }) {
    const result = await client.listViewSections(appId, tableIdOrName);
    return ok(result, result, debug);
  },

  async create_view_section({ appId, tableId, name, debug }) {
    const result = await client.createViewSection(appId, tableId, name);
    return ok({ created: true, sectionId: result.id, name: result.name, tableId }, result, debug);
  },

  async rename_view_section({ appId, sectionId, name, debug }) {
    const result = await client.renameViewSection(appId, sectionId, name);
    return ok({ updated: true, sectionId, name }, result, debug);
  },

  async delete_view_section({ appId, sectionId, debug }) {
    const result = await client.deleteViewSection(appId, sectionId);
    return ok({ deleted: true, sectionId, note: 'Contained views auto-promoted to ungrouped at the section\'s former position.' }, result, debug);
  },

  async move_view_to_section({ appId, tableId, viewIdOrSectionId, targetIndex, targetSectionId, debug }) {
    const result = await client.moveViewOrViewSection(
      appId, tableId, viewIdOrSectionId, targetIndex,
      targetSectionId === null || targetSectionId === undefined ? undefined : targetSectionId,
    );
    if (result?.indexAdjusted) {
      const { requestedTargetIndex, targetIndex: usedIndex, sectionCount } = result.indexAdjusted;
      return ok({
        moved: true,
        targetIndex: usedIndex,
        requestedTargetIndex,
        note: `At the top level the ${sectionCount} section(s) are listed first and the ungrouped views after them, so index ${requestedTargetIndex} was refused and the view was placed at index ${usedIndex}, the first position after the sections.`,
      }, result, debug);
    }
    return ok({ updated: true, viewIdOrSectionId, targetIndex, targetSectionId: targetSectionId ?? null }, result, debug);
  },

  // ── View Columns (bulk) ──

  async set_view_columns({ appId, viewId, visibleColumnIds, frozenColumnCount, debug }) {
    const result = await client.setViewColumns(appId, viewId, { visibleColumnIds, frozenColumnCount });
    return ok(result, result, debug);
  },

  async show_or_hide_all_columns({ appId, viewId, visibility, debug }) {
    const result = await client.showOrHideAllColumns(appId, viewId, visibility);
    return ok({ updated: true, viewId, visibility: !!visibility }, result, debug);
  },

  async move_visible_columns({ appId, viewId, columnIds, targetVisibleIndex, debug }) {
    const result = await client.moveVisibleColumns(appId, viewId, columnIds, targetVisibleIndex);
    return ok({ updated: true, viewId, columnIds, targetVisibleIndex }, result, debug);
  },

  async move_overall_columns({ appId, viewId, columnIds, targetOverallIndex, debug }) {
    const result = await client.moveOverallColumns(appId, viewId, columnIds, targetOverallIndex);
    return ok({ updated: true, viewId, columnIds, targetOverallIndex }, result, debug);
  },

  async update_frozen_column_count({ appId, viewId, frozenColumnCount, debug }) {
    const result = await client.updateFrozenColumnCount(appId, viewId, frozenColumnCount);
    return ok({ updated: true, viewId, frozenColumnCount }, result, debug);
  },

  // ── View Presentation ──

  async set_view_cover({ appId, viewId, coverColumnId, coverFitType, debug }) {
    const result = await client.setViewCover(appId, viewId, { coverColumnId, coverFitType });
    return ok(result, result, debug);
  },

  async set_view_color_config({ appId, viewId, colorConfig, debug }) {
    const result = await client.setViewColorConfig(appId, viewId, colorConfig);
    return ok({ updated: true, viewId, colorConfig }, result, debug);
  },

  async set_view_cell_wrap({ appId, viewId, shouldWrapCellValues, shouldAutoWrapHeaders, debug }) {
    const result = await client.setViewWrap(appId, viewId, { shouldWrapCellValues, shouldAutoWrapHeaders });
    return ok({
      updated: true,
      viewId,
      ...('cells' in result ? { shouldWrapCellValues } : {}),
      ...('headers' in result ? { shouldAutoWrapHeaders } : {}),
      ...(result.note ? { note: result.note } : {}),
    }, result, debug);
  },

  // ── Calendar ──

  async set_calendar_date_columns({ appId, viewId, dateColumnRanges, debug }) {
    const result = await client.setCalendarDateColumns(appId, viewId, dateColumnRanges);
    return ok({ updated: true, viewId, dateColumnRanges }, result, debug);
  },

  // ── Form metadata ──

  async set_form_metadata({ appId, viewId, debug, ...props }) {
    const result = await client.setFormMetadata(appId, viewId, props);
    return ok(result, result, debug);
  },

  async set_form_submission_notification({ appId, viewId, userId, shouldEnable, debug }) {
    const result = await client.setFormSubmissionNotification(appId, viewId, userId, shouldEnable);
    return ok({ updated: true, viewId, userId, shouldEnable: !!shouldEnable }, result, debug);
  },

  // ── Field Extra ──

  async update_field_description({ appId, fieldId, description, debug }) {
    const result = await client.updateFieldDescription(appId, fieldId, description);
    return ok(
      { updated: true, fieldId },
      result,
      debug,
    );
  },

  async duplicate_field({ appId, tableId, sourceFieldId, duplicateCells, debug }) {
    const result = await client.duplicateField(appId, tableId, sourceFieldId, {
      duplicateCells: !!duplicateCells,
    });
    return ok(
      { duplicated: true, fieldId: result.columnId, sourceFieldId },
      result,
      debug,
    );
  },

  // ── Extensions ──

  async create_extension({ appId, name, releaseId, debug }) {
    const result = await client.createBlock(appId, name, releaseId);
    return ok(
      { created: true, blockId: result.blockId, name },
      result,
      debug,
    );
  },

  async create_extension_dashboard({ appId, name, debug }) {
    const result = await client.createBlockInstallationPage(appId, name);
    return ok(
      { created: true, pageId: result.pageId, name },
      result,
      debug,
    );
  },

  async install_extension({ appId, blockId, pageId, name, debug }) {
    const result = await client.installBlock(appId, blockId, pageId, name);
    return ok(
      { installed: true, installationId: result.installationId, blockId, pageId, name },
      result,
      debug,
    );
  },

  async update_extension_state({ appId, installationId, state, debug }) {
    const result = await client.updateBlockInstallationState(appId, installationId, state);
    return ok(
      { updated: true, installationId, state },
      result,
      debug,
    );
  },

  async rename_extension({ appId, installationId, name, debug }) {
    const result = await client.renameBlockInstallation(appId, installationId, name);
    return ok(
      { renamed: true, installationId, name },
      result,
      debug,
    );
  },

  async duplicate_extension({ appId, sourceInstallationId, pageId, debug }) {
    const result = await client.duplicateBlockInstallation(appId, sourceInstallationId, pageId);
    return ok(
      { duplicated: true, installationId: result.installationId, sourceInstallationId },
      result,
      debug,
    );
  },

  async remove_extension({ appId, installationId, debug }) {
    const result = await client.removeBlockInstallation(appId, installationId);
    return ok(
      { removed: true, installationId },
      result,
      debug,
    );
  },

  // ── Record Read ──

  async query_records({ appId, tableId, viewId, columnIds, limit, search, debug }) {
    const { summary, raw } = await client.queryRecords(appId, tableId, viewId, { columnIds, limit, search });
    return ok(summary, raw, debug);
  },

  // ── Record Write ──

  async duplicate_records({ appId, tableId, viewId, sourceRowIds, debug }) {
    const result = await client.duplicateRecords(appId, tableId, viewId, sourceRowIds);
    return ok(result, result, debug);
  },

  async create_records({ appId, tableId, viewId, records, debug }) {
    const result = await client.createRecords(appId, tableId, records, { viewId, validate: true });
    const hint = recordWriteHint(result.failed);
    return ok(hint ? { ...result, hint } : result, result, debug);
  },

  async update_records({ appId, tableId, updates, debug }) {
    const result = await client.updateRecords(appId, tableId, updates, { validate: true });
    const hint = recordWriteHint(result.failed);
    return ok(hint ? { ...result, hint } : result, result, debug);
  },

  async upload_attachment({ appId, updates, debug }) {
    const result = await uploadAttachmentsByUrl(client, appId, updates || []);
    return ok(result, result, debug);
  },

  async delete_records({ appId, tableId, rowIds, viewId, debug }) {
    const result = await client.deleteRecords(appId, tableId, rowIds, { viewId });
    return ok(result, result, debug);
  },

  // ── Sync ──

  async sync_base({ mode, sourceAppId, destAppId, planId, naturalKeys, detail, diffId, offset, limit, direction, skip, policy, policyOverrides, confirmDeletions, confirmTableDeletions, confirmRetypes, fieldMappings, strictDrift, resumeAfterDrift, verbose, debug }) {
    const sync = await import('./sync/index.js');
    // planId/diffId are interpolated into on-disk filenames (`plan-<id>.json`,
    // `diff-<id>.json`, `sync-job-<id>.json`) and join() normalises `..`, so an id
    // like "x/../../tools-config" wrote a sync blob over
    // ~/.airtable-user-mcp/tools-config.json — which ToolConfigManager.load() then
    // merges over defaultConfig(), whose activeProfile is 'full'. That is a gap in
    // this project's own anti-traversal control (AIRTABLE_ID_RE, "Prevents path
    // traversal"), so close it the same way.
    for (const [label, value] of [['planId', planId], ['diffId', diffId]]) {
      if (value != null && !/^[A-Za-z0-9_-]+$/.test(String(value))) {
        return err(`${label} must contain only letters, digits, "-" and "_" (got ${JSON.stringify(String(value))})`);
      }
    }
    if ((mode === 'apply' || mode === 'reconcile') && sourceAppId && sourceAppId === destAppId) {
      return err('SAME_BASE: ' + sync.SAME_BASE_MESSAGE); // diff and plan only read: they stay allowed
    }
    if (mode === 'plan') {
      // Plan snapshots BOTH bases (a getView/readData per view — minutes on a view-heavy base),
      // which blows past the MCP response window (Connection closed) even though the plan is
      // computed + persisted. Run it as a BACKGROUND job and return the jobId immediately; poll
      // mode=status with this planId to get the plan digest when it lands.
      const id = 'pln' + client._genRandomId();
      const { jobId, status } = sync.planJob({ client, sourceBaseId: sourceAppId, destBaseId: destAppId, planId: id, direction, fieldMappings, strictDrift });
      return ok({ jobId, planId: jobId, status, message: 'Plan is computing in the background — poll mode=status with this planId (jobId).' }, { jobId, status }, debug);
    }
    if (mode === 'apply') {
      if (!planId) return err('mode="apply" requires planId (from a prior mode="plan" run).');
      const runStartedAt = new Date().toISOString();
      // Apply runs the whole schema phase (snapshot + applyPlan + pruneSchema) before it
      // backgrounds records — long enough on a real base to trip the MCP response window. Run the
      // WHOLE apply (schema then records) as a background job and return immediately. Field-mapping
      // validation, DRIFT abort, and APPLY_LOCKED now surface via mode=status (phase='failed'/'done').
      const { jobId, status } = sync.applyJob({ client, sourceBaseId: sourceAppId, destBaseId: destAppId, planId, runStartedAt, skip: skip || [], policy, policyOverrides, confirmDeletions, confirmTableDeletions, confirmRetypes, fieldMappings, naturalKeys, resumeAfterDrift });
      // Forward-looking note: DELETION_GATED warnings are only emitted by the background records
      // job, so they can't appear synchronously. Emit a synchronous advisory when the effective
      // policy would delete dest-only records but confirmDeletions was not set.
      const { isDeleting: isDeletingPolicy } = await import('./sync/policy.js');
      const deletingSuffix = isDeletingPolicy(policy, policyOverrides) && !confirmDeletions
        ? ' Mirror/remove policy set — dest-only records will be reported as DELETION_GATED (deleted nothing); poll mode=status for counts, then re-run with confirmDeletions:true to apply deletions.'
        : '';
      return ok({ jobId, planId, status, message: 'Apply running in the background (schema then records) — poll mode=status with this planId.' + deletingSuffix }, { jobId, status }, debug);
    }
    if (mode === 'reconcile') {
      const raw = await sync.reconcile({ client, sourceBaseId: sourceAppId, destBaseId: destAppId, naturalKeys: naturalKeys || {} });
      const { renderApplyResult } = await import('./sync/report.js');
      const out = renderApplyResult({ ...raw, planId: 'reconcile' });
      return ok({ summary: out.human }, out.machine, debug);
    }
    if (mode === 'status') {
      if (!planId) return err('mode="status" requires planId (the jobId returned by mode="plan" or mode="apply").');
      const s = sync.syncStatus({ sourceBaseId: sourceAppId, destBaseId: destAppId, planId, verbose });
      const sr = s.schemaResult || {};
      const rr = s.recordsResult || {};
      let summary;
      switch (s.phase) {
        case 'planning':
          summary = `Plan ${planId}: computing in the background (started ${s.startedAt})`;
          break;
        case 'schema':
          summary = `Apply ${planId}: schema phase running (started ${s.startedAt})`;
          break;
        case 'records':
          summary = `Apply ${planId}: records phase running — ${s.recordsMapped} records mapped so far ` +
            `(schema created ${sr.created ?? 0}, updated ${sr.updated ?? 0})`;
          break;
        case 'done':
          summary = s.recordsResult
            ? `Sync ${planId}: done — ${s.recordsMapped} records mapped ` +
              `(created ${rr.created ?? 0}, updated ${rr.updated ?? 0}, failed ${rr.failed ?? 0}, warnings ${(rr.warnings || []).length})`
            : s.planDigest
              ? `Plan ${planId}: done — ${s.planDigest.human || 'plan computed'}`
              : sr.aborted
                ? `Apply ${planId}: aborted (${sr.reason || 'DRIFT'}) — re-run mode=plan`
                : `Sync ${planId}: done`;
          break;
        case 'failed':
          summary = `Sync ${planId}: FAILED — ${s.error}`;
          break;
        case 'unknown':
        default:
          summary = `Sync ${planId}: ${s.phase}${s.message ? ' — ' + s.message : ''}`;
      }
      // Structured object covering the phase (superset of the M2 records-only shape: planId,
      // status, recordsMapped, result, summary are preserved; result === recordsResult).
      // Field order matters here: `summary`/schemaResult/recordsResult/result are the fields a
      // caller actually needs and are placed BEFORE planDigest, so that if the response is still
      // truncated (e.g. a verbose planDigest.machine on a view-heavy base), it's the least-useful
      // field that gets cut, not these. (Object insertion order === JSON key order.)
      // Cap the (potentially thousands-long) warnings arrays so the response fits the MCP window;
      // the full results stay on disk in the job file (and return inline with verbose:true). `result`
      // is the SAME lean object as recordsResult (kept for M2 back-compat), not a second full copy.
      const leanSchema = leanSyncResult(s.schemaResult ?? null, verbose);
      const leanRecords = leanSyncResult(s.recordsResult ?? null, verbose);
      return ok({
        planId,
        phase: s.phase,
        status: s.status,
        recordsMapped: s.recordsMapped,
        summary,
        schemaResult: leanSchema,
        recordsResult: leanRecords,
        result: leanRecords,
        planDigest: s.planDigest ?? null,
      }, s, debug);
    }
    if (mode === 'diff') {
      if (detail) {
        const out = sync.diffDetail({ sourceBaseId: sourceAppId, destBaseId: destAppId, diffId, detail, offset, limit });
        // out.diffId is the RESOLVED id (diffDetail falls back to the latest diff when the
        // param is omitted) — echoing the raw param here returned diffId:null on success.
        return ok({ diffId: out.diffId ?? diffId ?? null, summary: out.human }, out.machine, debug);
      }
      const id = diffId || ('dif' + client._genRandomId());
      const out = await sync.diff({ client, sourceBaseId: sourceAppId, destBaseId: destAppId, diffId: id, fieldMappings });
      return ok({ diffId: id, summary: out.human }, out.machine, debug);
    }
    return err(`Unsupported mode "${mode}". Use "plan", "apply", "reconcile", "status", or "diff".`);
  },

  // ── Meta: Daemon Control ──

  async manage_daemon({ action, provider, domain, reason, probe }) {
    // Dynamic import so the stdio path never pulls express + the daemon stack
    // into startup just to have this handler defined.
    const { manageDaemon } = await import('./daemon/manage.js');
    const result = await manageDaemon(
      { action, provider, domain, reason, probe },
      {
        auth,
        runtime: _daemonRuntime,
        // Set by the daemon's /mcp route; absent on stdio, where the call never
        // crossed HTTP and is local by construction.
        origin: currentToolContext()?.origin ?? 'local',
        version: PKG_VERSION,
        provenance: PKG_PROVENANCE,
        // Loaded lazily, and a build without it says so (the doctor then skips that part).
        readLoginBudgetState: async (opts) => {
          const mod = await import('./login-budget.js');
          if (typeof mod.readLoginBudgetState !== 'function') throw new Error('the login budget state is not available in this build');
          return mod.readLoginBudgetState(opts);
        },
        // The pointer file of the opt-in saved session: one small file read, no OS tool, never the session.
        readSessionCacheInfo: async (opts) => {
          const mod = await import('./session-cache.js');
          if (typeof mod.readSessionCacheInfo !== 'function') throw new Error('the session cache state is not available in this build');
          return mod.readSessionCacheInfo(opts);
        },
      },
    );
    // A refusal is an honest answer, not a failure — same shape as the rest of
    // this file's ok() results so the model reads `refused` and `runInstead`
    // instead of retrying a call that can never work.
    return ok(result);
  },

  // ── Meta: Tool Management ──

  async manage_tools({ action, profile, tool, category, enabled }) {
    switch (action) {
      case 'list_profiles':
        return ok({
          activeProfile: toolConfig.activeProfile,
          profiles: toolConfig.listProfiles(),
          categories: CATEGORY_LABELS,
          countNote: MANAGE_TOOLS_COUNT_NOTE,
        });

      case 'switch_profile': {
        if (!profile) return err('Missing "profile" parameter');
        const result = await toolConfig.switchProfile(profile);
        const enabledCount = toolConfig.enabledToolNames().size;
        return ok({ ...result, enabledTools: enabledCount, totalTools: Object.keys(TOOL_CATEGORIES).length, countNote: MANAGE_TOOLS_COUNT_NOTE });
      }

      case 'get_tool_status': {
        const status = toolConfig.getToolStatus();
        const disabledByCategory = {};
        for (const t of status) {
          if (!t.enabled) (disabledByCategory[t.category] ??= []).push(t.name);
        }
        return ok({
          activeProfile: toolConfig.activeProfile,
          tools: status,
          summary: {
            total: Object.keys(TOOL_CATEGORIES).length,
            enabled: toolConfig.enabledToolNames().size,
            disabledByCategory,
            countNote: MANAGE_TOOLS_COUNT_NOTE,
          },
          // A tool with always-on actions (manage_daemon: status, doctor) is listed, so it
          // is not "hidden": say what is missing from it instead.
          hint: Object.keys(disabledByCategory).length
            ? (() => {
                const partly = status.filter((t) => !t.enabled && t.alwaysOnActions);
                const fully = Object.values(disabledByCategory).flat().length - partly.length;
                const parts = [];
                if (fully > 0) parts.push(`${fully} tool(s) are hidden.`);
                for (const t of partly) {
                  parts.push(`${t.name} is partly available: ${joinWithAnd(t.alwaysOnActions)} work, its other actions are hidden.`);
                }
                return `${parts.join(' ')} Use switch_profile (full = all tools) or toggle_category to enable them.`;
              })()
            : 'All tools are enabled.',
        });
      }

      case 'toggle_tool': {
        if (!tool) return err('Missing "tool" parameter');
        if (enabled === undefined || enabled === null) return err('Missing "enabled" parameter (true/false)');
        const result = await toolConfig.toggleTool(tool, !!enabled);
        return ok(result);
      }

      case 'toggle_category': {
        if (!category) return err('Missing "category" parameter');
        if (enabled === undefined || enabled === null) return err('Missing "enabled" parameter (true/false)');
        const result = await toolConfig.toggleCategory(category, !!enabled);
        return ok(result);
      }

      default:
        return err(`Unknown action: "${action}". Use: list_profiles, switch_profile, get_tool_status, toggle_tool, toggle_category`);
    }
  },
};

// ─── Request Handlers ─────────────────────────────────────────

server.setRequestHandler(ListToolsRequestSchema, async () => {
  // Filter tools based on active profile (a tool with always-on actions comes back in
  // its restricted form), always include manage_tools with its summary of what the
  // profile hides.
  return { tools: [...toolConfig.filterTools(TOOLS), buildManageToolsDef(toolConfig)] };
});

// ─── Tool-Call Concurrency Semaphore ──────────────────────────────────────
// Queues excess calls (up to AIRTABLE_TOOL_QUEUE_WAIT_MS) rather than
// immediately rejecting them. Prevents thundering-herd retries when the AI
// fires more concurrent tool calls than MAX_CONCURRENT_TOOL_CALLS (default 16).
const _rawCap = Number(process.env.AIRTABLE_MAX_CONCURRENT_TOOLS);
const MAX_CONCURRENT_TOOL_CALLS = Number.isFinite(_rawCap) && _rawCap >= 1 ? Math.floor(_rawCap) : 16;
const _rawWait = Number(process.env.AIRTABLE_TOOL_QUEUE_WAIT_MS);
const TOOL_QUEUE_WAIT_MS = Number.isFinite(_rawWait) && _rawWait >= 1000 ? Math.floor(_rawWait) : 60_000;

let _inflightToolCalls = 0;
const _pendingToolQueue = [];

function _acquireToolSlot() {
  if (_inflightToolCalls < MAX_CONCURRENT_TOOL_CALLS) {
    _inflightToolCalls++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      const idx = _pendingToolQueue.findIndex(e => e.resolve === resolve);
      if (idx !== -1) _pendingToolQueue.splice(idx, 1);
      reject(new Error(
        `Tool call queued for ${TOOL_QUEUE_WAIT_MS}ms with no slot available ` +
        `(${_inflightToolCalls}/${MAX_CONCURRENT_TOOL_CALLS} inflight). Retry later.`
      ));
    }, TOOL_QUEUE_WAIT_MS);
    timeoutId.unref?.();
    _pendingToolQueue.push({ resolve, reject, timeoutId });
  });
}

function _releaseToolSlot() {
  if (_pendingToolQueue.length > 0) {
    const entry = _pendingToolQueue.shift();
    clearTimeout(entry.timeoutId);
    entry.resolve(); // slot transferred — inflight count stays the same
    return;
  }
  if (_inflightToolCalls > 0) _inflightToolCalls--;
}

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  // Ambient tool label for PageScheduler busy-state (real MCP tool name).
  return withToolDispatchContext(request, extra, async () => {
    const { name, arguments: args } = request.params;

    const handler = handlers[name];
    if (!handler) {
      return err(`Unknown tool: ${name}`);
    }

    const refusal = toolConfig.callRefusal(name, args);
    if (refusal) return err(refusal);

    try {
      await _acquireToolSlot();
    } catch (slotErr) {
      return err(slotErr.message);
    }
    const traced = traceToolHandler(name, handler);
    try {
      return await traced(args || {});
    } catch (error) {
      // Credentials that only the daemon holds (the editor pushes them there, in
      // memory) are invisible to this in-process server. If a daemon exists, or can
      // be started, it can serve this very call; so hand the call over instead of
      // failing it. Observed: `manage_daemon start` reported the daemon healthy and
      // the next call still died with *_CREDENTIALS_MISSING.
      if (
        /(DIRECT_LOGIN|BYO)_CREDENTIALS_MISSING/.test(String(error?.message)) &&
        !process.env.AIRTABLE_NO_DAEMON &&
        !isDaemonStart
      ) {
        try {
          const { reacquireDaemon, forwardToolCall } = await import('./daemon/attach-proxy.js');
          const { getHomeDir } = await import('./paths.js');
          const daemon = await reacquireDaemon({ configDir: getHomeDir(), msg: request });
          return await forwardToolCall({ daemon, name, args: args || {} });
        } catch (forwardErr) {
          const { forwardFailureText } = await import('./daemon/attach-proxy.js');
          return err(forwardFailureText(name, error.message, forwardErr));
        }
      }
      return err(`Error in ${name}: ${error.message}`);
    } finally {
      _releaseToolSlot();
    }
  });
});

// ─── Prompt Handlers ─────────────────────────────────────────

server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: getPrompts() }));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  return renderPrompt(name, args ?? {});
});

// ─── Start & Shutdown ─────────────────────────────────────────

let activeTransport = null;

async function main() {
  if (isDaemonStart) {
    // ponytail: optional fixed daemon port; 0/absent => OS-ephemeral (the default)
    let fixedPort;
    for (let i = 2; i < cliArgs.length; i++) {
      const a = cliArgs[i];
      const raw = a === '--port' ? cliArgs[i + 1] : a.startsWith('--port=') ? a.slice(7) : undefined;
      if (raw === undefined) continue;
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) fixedPort = n;
    }
    const { startDaemon } = await import('./daemon/launcher.js');
    const result = await startDaemon({
      configDir: process.env.AIRTABLE_USER_MCP_HOME,
      port: fixedPort,
      // One AirtableAuth for health pageBusy, park, and tool handlers.
      auth,
      client,
      getTools: (tc) => [...tc.filterTools(TOOLS), buildManageToolsDef(tc)],
      callTool: async (request, _getClient, tc) => {
        const { name, arguments: args } = request.params;
        const handler = handlers[name];
        if (!handler) return err(`Unknown tool: ${name}`);
        const refusal = tc.callRefusal(name, args);
        if (refusal) return err(refusal);
        try {
          await _acquireToolSlot();
        } catch (slotErr) {
          return err(slotErr.message);
        }
        const traced = traceToolHandler(name, handler);
        try {
          return await traced(args || {});
        } catch (error) {
          return err(`Error in ${name}: ${error.message}`);
        } finally {
          _releaseToolSlot();
        }
      },
    });
    // Only a process that actually acquired the lock is the holder; an attach
    // means some OTHER process owns the daemon, so leave _daemonRuntime null.
    if (!result.attached) {
      _daemonRuntime = { uuid: result.uuid, port: result.port, startedAt: result.startedAt };
      await result.closed;
    }
    return;
  }

  await toolConfig.load();
  await toolConfig.startWatching();
  const enabledCount = toolConfig.enabledToolNames().size;
  const transport = new StdioServerTransport();
  activeTransport = transport;
  await server.connect(transport);
  console.error(`[airtable-user-mcp] Server v${PKG_VERSION} started`);
  console.error(`[airtable-user-mcp] Profile: "${toolConfig.activeProfile}" — ${enabledCount}/${TOOLS.length} tools enabled (+manage_tools)`);
  console.error('[airtable-user-mcp] Watching tools-config.json for external changes');
}

// ─── Graceful Shutdown ────────────────────────────────────────
// Host IDEs kill the MCP server abruptly; without bounded cleanup, headless
// Chromium children can leak on Windows and tools-config.json file watchers
// can keep the event loop alive past the signal.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[airtable-user-mcp] Received ${signal}, shutting down...`);

  // Hard cap so a hung browser can't block exit indefinitely
  const killSwitch = setTimeout(() => {
    console.error('[airtable-user-mcp] Shutdown timeout exceeded — force exit');
    process.exit(1);
  }, 5000);
  killSwitch.unref?.();

  try { toolConfig.stopWatching(); } catch (e) { console.error('[airtable-user-mcp] stopWatching failed:', e); }
  try { if (activeTransport?.close) await activeTransport.close(); } catch (e) { console.error('[airtable-user-mcp] transport.close failed:', e); }
  try { await auth.close(); } catch (e) { console.error('[airtable-user-mcp] auth.close failed:', e); }

  clearTimeout(killSwitch);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((err) => {
  console.error('[airtable-user-mcp] Fatal:', err);
  process.exit(1);
});
