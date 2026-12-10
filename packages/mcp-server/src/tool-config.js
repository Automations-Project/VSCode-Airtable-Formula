/**
 * Tool Configuration Manager
 *
 * Manages tool profiles (read-only, safe-write, full, custom) and per-tool
 * enable/disable state. Persists config to ~/.airtable-user-mcp/tools-config.json.
 * Sends tools/list_changed notifications when the active tool set changes.
 */
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { watch } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getHomeDir, getToolConfigPath } from './paths.js';

// ─── Tool Categories ──────────────────────────────────────────

/** Every tool mapped to exactly one category */
export const TOOL_CATEGORIES = {
  // Read-only / inspection
  get_base_schema:        'read',
  list_tables:            'read',
  get_table_schema:       'read',
  list_fields:            'read',
  list_views:             'read',
  get_view:               'read',
  validate_formula:       'read',
  lint_airtable_code:     'read',
  list_view_sections:     'read',
  // These READ from Airtable but WRITE to the local filesystem, so they are not
  // `read`: the read-only profile is advertised as "reading only" and a tool that
  // creates/overwrites files at a caller-supplied path does not belong in it.
  // `local-write` is in safe-write and full, so the only profile whose tool set
  // changes is read-only (12 -> 10).
  download_formula_field: 'local-write',
  download_base_formulas: 'local-write',

  // Table mutations (non-destructive)
  create_table:           'table-write',
  rename_table:           'table-write',

  // Record Templates
  list_record_templates:               'read',
  create_record_template:              'table-write',
  rename_record_template:              'table-write',
  update_record_template_description:  'table-write',
  set_record_template_cell:            'table-write',
  set_record_template_visible_columns: 'table-write',
  duplicate_record_template:           'table-write',
  apply_record_template:               'table-write',
  delete_record_template:              'table-destructive',

  // Table destructive
  delete_table:           'table-destructive',

  // Field mutations (non-destructive)
  create_field:           'field-write',
  create_formula_field:   'field-write',
  update_field_config:    'field-write',
  update_formula_field:   'field-write',
  rename_field:           'field-write',
  update_field_description: 'field-write',
  duplicate_field:        'field-write',

  // Field destructive
  delete_field:           'field-destructive',
  delete_fields:          'field-destructive',

  // View mutations (non-destructive)
  create_view:            'view-write',
  duplicate_view:         'view-write',
  rename_view:            'view-write',
  update_view_description: 'view-write',
  update_view_filters:    'view-write',
  reorder_view_fields:    'view-write',
  show_or_hide_view_columns: 'view-write',
  apply_view_sorts:       'view-write',
  update_view_group_levels: 'view-write',
  update_view_row_height: 'view-write',
  set_view_columns:       'view-write',
  show_or_hide_all_columns: 'view-write',
  move_visible_columns:   'view-write',
  move_overall_columns:   'view-write',
  update_frozen_column_count: 'view-write',
  set_view_cover:         'view-write',
  set_view_color_config:  'view-write',
  set_view_cell_wrap:     'view-write',
  set_calendar_date_columns: 'view-write',

  // View destructive
  delete_view:            'view-destructive',

  // View sections (sidebar grouping — non-destructive create/rename/move)
  create_view_section:    'view-section',
  rename_view_section:    'view-section',
  move_view_to_section:   'view-section',

  // View sections (destructive)
  delete_view_section:    'view-section-destructive',

  // Form metadata (legacy form views — public-facing artifacts gated separately)
  set_form_metadata:                'form-write',
  set_form_submission_notification: 'form-write',

  // Extension / block management
  create_extension:       'extension',
  create_extension_dashboard: 'extension',
  install_extension:      'extension',
  update_extension_state: 'extension',
  rename_extension:       'extension',
  duplicate_extension:    'extension',
  remove_extension:       'extension',

  // Record Read (snapshot read via readQueries)
  query_records:          'record-read',

  // Record Write (duplicate via pasteCells)
  duplicate_records:      'record-write',
  create_records:         'record-write',
  update_records:         'record-write',
  upload_attachment:      'record-write',

  // Record Destructive (batch record deletion)
  delete_records:         'record-destructive',

  // Sync (base-to-base schema + record sync — mode=apply mutates the dest and can delete under policy=mirror)
  sync_base:              'sync',

  // Daemon control (inspect/administer the process this server runs in — no Airtable API surface)
  manage_daemon:          'daemon',
};

/** Human-readable labels for categories */
export const CATEGORY_LABELS = {
  'read':                     'Read / Inspect',
  'record-read':              'Record Read',
  'table-write':              'Table Write',
  'table-destructive':        'Table Destructive',
  'field-write':              'Field Write',
  'field-destructive':        'Field Destructive',
  'view-write':               'View Write',
  'view-destructive':         'View Destructive',
  'view-section':             'View Sections',
  'view-section-destructive': 'View Sections (destructive)',
  'form-write':               'Form Metadata',
  'extension':                'Extension Management',
  'record-write':             'Record Write',
  'record-destructive':       'Record Destructive',
  'sync':                     'Sync',
  'daemon':                   'Daemon Control',
  'local-write':              'Local File Write',
};

/**
 * Actions of a multi-action tool that stay callable in EVERY profile, even when the
 * tool's own category is off. The category then gates only the OTHER actions of that
 * tool (`manage_daemon`: the `daemon` category gates start, restart, stop, tunnel_*
 * and token_rotate, while status and doctor are always there).
 *
 * CONTRACT: an action may be listed here ONLY if it changes nothing (no process is
 * started or stopped, no file or setting written, no credential or token touched, and
 * nothing is sent to Airtable unless the caller asks for a probe that the tool itself
 * documents). Precisely: nothing in the daemon's state, the lockfile, the stop sentinel,
 * the tool configuration or Airtable data changes; the one effect beyond reading is the
 * session probe a caller explicitly asks for (`doctor` with `probe: true`), which sends a
 * request to Airtable, can open a browser in browser mode and can attempt a login (a failed
 * one is recorded in login-guard.json), exactly as any read tool does when the session is
 * dead. It is what keeps the diagnosis reachable in the default profile
 * (safe-write), exactly where a user whose tools fail needs it. Listing a state-changing
 * action here would silently widen every profile, `read-only` included.
 *
 * This is deliberately NOT a change to TOOL_CATEGORIES, BUILTIN_PROFILES or the tool
 * counts: the tool keeps its one category and is still "not enabled" in profiles
 * without it (enabledToolNames / isToolEnabled are unchanged). Only filterTools (the
 * listing) and callRefusal (the call gate) read this table.
 */
export const ALWAYS_ON_ACTIONS = Object.freeze({
  manage_daemon: Object.freeze(['status', 'doctor']),
});

/** `a`, `a and b`, `a, b and c` */
export function joinWithAnd(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// Own-property lookup: a tool name such as "constructor" must not resolve to Object.prototype.
const alwaysOnActionsOf = (toolName) =>
  Object.hasOwn(ALWAYS_ON_ACTIONS, toolName) ? ALWAYS_ON_ACTIONS[toolName] : null;

/**
 * The categories that existed back when per-tool `customTools` overrides
 * were first introduced. Frozen — do NOT add to this list when a new
 * category ships; leave it exactly as-is.
 *
 * A `~/.airtable-user-mcp/tools-config.json` with `activeProfile: "custom"`
 * predating a given category has NO key at all for that category's tools.
 * `enabledToolNames()` resolves an absent key to enabled only if the tool's
 * category is in this allowlist — so any category added in the future
 * (like `sync`/`record-destructive`/`daemon` were on this branch) automatically
 * defaults to DISABLED for pre-existing custom configs, with zero code
 * changes required here. That's the point: the "don't silently widen a
 * custom profile" invariant is self-maintaining and can't be forgotten by a
 * future change the way a hand-maintained "which categories are new" list
 * could be. See CLAUDE.md's "Keeping tool categories in sync" checklist.
 *
 * ponytail: this allowlist is CATEGORY-granular, not tool-name-granular — its
 * ceiling. A new tool added to an already-legacy category (e.g. `upload_attachment`
 * / `create_records` / `update_records` joining `record-write`) is indistinguishable
 * here from a tool that predates the config; both resolve an absent key to enabled.
 * So a standalone npm user with an on-disk `custom` profile who explicitly turned
 * a legacy category off can silently regain a *new* tool in that category on
 * upgrade (never a new category — that's what this allowlist does guard). Affects
 * `airtable-user-mcp` CLI users only: the VS Code extension's `syncSettingsToFile`
 * always writes an explicit key for every tool, so it never hits the absent-key
 * path. See packages/mcp-server/CHANGELOG.md for the specific case this shipped
 * with. Real fix: freeze a tool-NAME allowlist instead of (or in addition to) this
 * category allowlist — deferred as a deliberate scope cut, not an oversight.
 */
const LEGACY_CATEGORIES_DEFAULT_ON = Object.freeze(new Set([
  'read', 'record-read',
  'table-write', 'table-destructive',
  'field-write', 'field-destructive',
  'view-write', 'view-destructive',
  'view-section', 'view-section-destructive',
  'form-write', 'extension',
  'record-write',
]));

// ─── Built-in Profiles ───────────────────────────────────────

export const BUILTIN_PROFILES = {
  'read-only': {
    description: 'Schema inspection, formula validation, and record reading only',
    categories: ['read', 'record-read'],
  },
  'safe-write': {
    description: 'Read + record read/write + create/update tables, fields, views, and sidebar sections (no deletes, no form metadata)',
    categories: ['read', 'record-read', 'record-write', 'table-write', 'field-write', 'view-write', 'view-section', 'local-write'],
  },
  full: {
    description: 'All tools enabled including destructive ops, form metadata, extensions, and daemon control',
    categories: [
      'read', 'record-read', 'record-write', 'record-destructive',
      'table-write', 'table-destructive',
      'field-write', 'field-destructive',
      'view-write', 'view-destructive',
      'view-section', 'view-section-destructive',
      'form-write', 'extension', 'sync', 'daemon', 'local-write',
    ],
  },
};

// ─── Config Paths ─────────────────────────────────────────────

// Config paths resolve lazily via getHomeDir() / getToolConfigPath() so
// AIRTABLE_USER_MCP_HOME is honored at call time, not at module load.

// ─── Default Config ───────────────────────────────────────────

function defaultConfig() {
  return {
    activeProfile: 'full',
    customTools: {},   // { toolName: true/false } — only used when activeProfile === 'custom'
  };
}

// ─── ToolConfigManager ───────────────────────────────────────

export class ToolConfigManager {
  constructor() {
    /** @type {ReturnType<typeof defaultConfig>} */
    this._config = defaultConfig();
    /** @type {import('@modelcontextprotocol/sdk/server/index.js').Server | null} */
    this._server = null;
    /** @type {import('node:fs').FSWatcher | null} */
    this._watcher = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._debounce = null;
    /** Flag to suppress file-watch reload when we just wrote the file ourselves */
    this._selfWrite = false;
  }

  /** Bind the MCP server so we can send tools/list_changed notifications */
  bindServer(server) {
    this._server = server;
  }

  // ── Persistence ──

  async load() {
    try {
      const raw = await readFile(getToolConfigPath(), 'utf8');
      const parsed = JSON.parse(raw);
      this._config = { ...defaultConfig(), ...parsed };
    } catch {
      // File doesn't exist or is corrupt → use defaults
      this._config = defaultConfig();
    }
  }

  async save() {
    const configFile = getToolConfigPath();
    await mkdir(dirname(configFile), { recursive: true });
    this._selfWrite = true;
    // Atomic write: stage to a unique temp file then rename over the target.
    // A crash mid-write leaves the previous config intact rather than an empty
    // / truncated file that would hydrate as defaults on next boot.
    const tmp = `${configFile}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      try {
        // 0o600 — this file gates which (potentially destructive) tools are
        // exposed; don't leave it writable through lax default permissions.
        await writeFile(tmp, JSON.stringify(this._config, null, 2), { encoding: 'utf8', mode: 0o600 });
        await rename(tmp, configFile);
      } catch (err) {
        // Best-effort cleanup — rename may have happened before a later failure
        await unlink(tmp).catch(() => {});
        throw err;
      }
    } finally {
      // Always schedule the reset — otherwise a mid-write failure would leave
      // _selfWrite stuck at true and the watcher would ignore external edits.
      setTimeout(() => { this._selfWrite = false; }, 200);
    }
  }

  // ── Profile queries ──

  get activeProfile() {
    return this._config.activeProfile;
  }

  get customTools() {
    return { ...this._config.customTools };
  }

  /** Return list of all profile names (built-in + custom) */
  listProfiles() {
    const profiles = Object.entries(BUILTIN_PROFILES).map(([name, p]) => ({
      name,
      description: p.description,
      categories: p.categories,
      builtin: true,
    }));
    profiles.push({
      name: 'custom',
      description: 'User-defined per-tool selection',
      categories: null,
      builtin: false,
    });
    return profiles;
  }

  // ── Tool resolution ──

  /** Returns Set of currently enabled tool names */
  enabledToolNames() {
    const profile = this._config.activeProfile;

    if (profile === 'custom') {
      const enabled = new Set();
      for (const [tool, category] of Object.entries(TOOL_CATEGORIES)) {
        const override = this._config.customTools[tool];
        if (override === undefined) {
          // No explicit override on disk. Default: enabled only if the
          // tool's category predates per-tool overrides — see
          // LEGACY_CATEGORIES_DEFAULT_ON above.
          if (LEGACY_CATEGORIES_DEFAULT_ON.has(category)) enabled.add(tool);
          continue;
        }
        if (override !== false) enabled.add(tool);
      }
      return enabled;
    }

    const def = BUILTIN_PROFILES[profile];
    if (!def) {
      // Unknown profile → fail CLOSED to read-only. switchProfile() validates
      // names, so this only happens when tools-config.json was hand-edited or
      // tampered with — silently exposing destructive tools in that state
      // would defeat the gating the user configured.
      console.error(`[tool-config] Unknown activeProfile "${profile}" — failing closed to read-only`);
      const readOnly = new Set(BUILTIN_PROFILES['read-only'].categories);
      const enabled = new Set();
      for (const [tool, category] of Object.entries(TOOL_CATEGORIES)) {
        if (readOnly.has(category)) enabled.add(tool);
      }
      return enabled;
    }

    const cats = new Set(def.categories);
    const enabled = new Set();
    for (const [tool, category] of Object.entries(TOOL_CATEGORIES)) {
      if (cats.has(category)) enabled.add(tool);
    }
    return enabled;
  }

  /** Check if a specific tool is enabled */
  isToolEnabled(toolName) {
    // manage_tools is always enabled (meta-tool)
    if (toolName === 'manage_tools') return true;
    return this.enabledToolNames().has(toolName);
  }

  /**
   * Filter an array of tool definitions to the ones the active profile lists.
   *
   * A tool that is NOT enabled but has always-on actions (ALWAYS_ON_ACTIONS) is listed
   * too, as a restricted COPY in its original position: its `action` enum is cut to
   * those actions and its description says what the profile leaves out. The caller's
   * definition is never mutated; an enabled tool is returned as the very same object.
   */
  filterTools(allTools) {
    const enabled = this.enabledToolNames();
    const out = [];
    for (const tool of allTools) {
      if (enabled.has(tool.name)) {
        out.push(tool);
        continue;
      }
      const actions = alwaysOnActionsOf(tool.name);
      if (actions) out.push(this._restrictedDefinition(tool, actions));
    }
    return out;
  }

  /** A copy of `tool` offering only `actions`; copies just the path it changes. */
  _restrictedDefinition(tool, actions) {
    const list = actions.map((a) => `action="${a}"`);
    const category = TOOL_CATEGORIES[tool.name];
    const properties = tool.inputSchema?.properties ?? {};
    return {
      ...tool,
      description:
        `${tool.description}\n\n` +
        `In the active profile ("${this.activeProfile}") only ${joinWithAnd(list)} are available. ` +
        `The other actions need the "${category}" tool category.`,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...properties,
          action: { ...properties.action, enum: [...actions] },
        },
      },
    };
  }

  /**
   * The single gate for `tools/call`: null when the call may run, otherwise the text to
   * answer with. A tool that is off still runs its always-on actions (ALWAYS_ON_ACTIONS);
   * every other action of it, a missing or unknown one included, is refused.
   */
  callRefusal(toolName, args) {
    if (this.isToolEnabled(toolName)) return null;
    const actions = alwaysOnActionsOf(toolName);
    if (actions) {
      const action = args?.action;
      if (typeof action === 'string' && actions.includes(action)) return null;
      const shown = typeof action === 'string' && action ? action.slice(0, 40) : '(none)';
      return (
        `Action "${shown}" of ${toolName} is not available in the active profile ("${this.activeProfile}"): ` +
        `only ${joinWithAnd(actions)} are. ` +
        `The other actions need the "${TOOL_CATEGORIES[toolName]}" tool category, which is off. ` +
        `Ask the user before enabling it with manage_tools.`
      );
    }
    return (
      `Tool "${toolName}" is currently disabled. Active profile: "${this.activeProfile}". ` +
      `Use manage_tools to change profile or re-enable this tool.`
    );
  }

  /** Get status of every tool (for display) */
  getToolStatus() {
    const enabled = this.enabledToolNames();
    return Object.entries(TOOL_CATEGORIES).map(([name, category]) => {
      const row = {
        name,
        category,
        categoryLabel: CATEGORY_LABELS[category],
        enabled: enabled.has(name),
      };
      const actions = alwaysOnActionsOf(name);
      // Not simply "off": these actions answer in every profile.
      if (actions) row.alwaysOnActions = [...actions];
      return row;
    });
  }

  // ── Mutations (with notification) ──

  async switchProfile(profileName) {
    const valid = [...Object.keys(BUILTIN_PROFILES), 'custom'];
    if (!valid.includes(profileName)) {
      throw new Error(`Unknown profile "${profileName}". Valid: ${valid.join(', ')}`);
    }
    const changed = this._config.activeProfile !== profileName;
    this._config.activeProfile = profileName;
    await this.save();
    if (changed) this._notifyChanged();
    return { activeProfile: profileName, changed };
  }

  async toggleTool(toolName, enabled) {
    if (!TOOL_CATEGORIES[toolName]) {
      throw new Error(`Unknown tool "${toolName}"`);
    }
    // Auto-switch to custom profile when toggling individual tools
    if (this._config.activeProfile !== 'custom') {
      // Snapshot current enabled state into customTools before switching
      const currentEnabled = this.enabledToolNames();
      for (const tool of Object.keys(TOOL_CATEGORIES)) {
        this._config.customTools[tool] = currentEnabled.has(tool);
      }
      this._config.activeProfile = 'custom';
    }
    // Derive prev from enabledToolNames() rather than reading customTools[tool]
    // directly — a key can be absent (e.g. a tool in a category newer than
    // this on-disk config) and resolve to enabled or disabled depending on
    // LEGACY_CATEGORIES_DEFAULT_ON, which `!== false` doesn't account for.
    // Getting this wrong means toggling an absent-key tool can compute
    // changed=false while the actual enabled state flips, so no
    // tools/list_changed notification is sent even though the effective
    // tool set changed.
    const prev = this.enabledToolNames().has(toolName);
    this._config.customTools[toolName] = enabled;
    await this.save();
    if (prev !== enabled) this._notifyChanged();
    return { tool: toolName, enabled, profile: 'custom' };
  }

  async toggleCategory(category, enabled) {
    if (!CATEGORY_LABELS[category]) {
      throw new Error(`Unknown category "${category}". Valid: ${Object.keys(CATEGORY_LABELS).join(', ')}`);
    }
    // Auto-switch to custom profile
    if (this._config.activeProfile !== 'custom') {
      const currentEnabled = this.enabledToolNames();
      for (const tool of Object.keys(TOOL_CATEGORIES)) {
        this._config.customTools[tool] = currentEnabled.has(tool);
      }
      this._config.activeProfile = 'custom';
    }
    // Same reasoning as toggleTool(): derive "prev" from the resolved enabled
    // set (computed once, before any mutation below), not a raw `!== false`
    // read of customTools[tool], so absent keys are judged the same way
    // enabledToolNames() judges them.
    const enabledBefore = this.enabledToolNames();
    let changed = false;
    for (const [tool, cat] of Object.entries(TOOL_CATEGORIES)) {
      if (cat === category) {
        const prev = enabledBefore.has(tool);
        this._config.customTools[tool] = enabled;
        if (prev !== enabled) changed = true;
      }
    }
    await this.save();
    if (changed) this._notifyChanged();
    return { category, enabled, profile: 'custom' };
  }

  // ── Notification ──

  _notifyChanged() {
    if (!this._server) return;
    try {
      this._server.sendToolListChanged();
    } catch {
      // Swallow if client doesn't support notifications
    }
  }

  // ── File Watching ──

  /** Start watching tools-config.json for external changes (e.g. from VS Code extension) */
  async startWatching() {
    const configFile = getToolConfigPath();
    // Ensure config dir exists so we can watch it
    await mkdir(getHomeDir(), { recursive: true });
    try {
      this._watcher = watch(configFile, (eventType) => {
        if (eventType !== 'change') return;
        if (this._selfWrite) return;
        // Debounce rapid changes (editors often do write+rename)
        if (this._debounce) clearTimeout(this._debounce);
        this._debounce = setTimeout(() => this._onFileChanged(), 300);
      });
      this._watcher.on('error', () => {
        // File might not exist yet — that's fine, we'll try again on next save
      });
    } catch {
      // watch() can throw if file doesn't exist yet — safe to ignore
    }
  }

  /** Handle external config file change */
  async _onFileChanged() {
    const prevEnabled = [...this.enabledToolNames()].sort().join(',');
    await this.load();
    const newEnabled = [...this.enabledToolNames()].sort().join(',');
    if (prevEnabled !== newEnabled) {
      console.error(`[airtable-user-mcp] Config reloaded from disk — profile: "${this.activeProfile}", tools: ${this.enabledToolNames().size}/${Object.keys(TOOL_CATEGORIES).length}`);
      this._notifyChanged();
    }
  }

  /** Stop watching */
  stopWatching() {
    if (this._watcher) {
      this._watcher.close();
      this._watcher = null;
    }
    if (this._debounce) {
      clearTimeout(this._debounce);
      this._debounce = null;
    }
  }
}
