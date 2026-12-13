import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
// Skill install/uninstall is now driven exclusively through `installSkill`
// from `./skills/installer.js` (invoked by the dashboard and by the
// `airtable-formula.installAISkills` command below). The legacy detectIDE()
// path in `./skills/skillInstaller.ts` has been removed — it was running in
// parallel with the dashboard path with divergent template content.
import { DashboardProvider, alreadyConfiguredNote, warnClientFailures, warnSkillProblems } from './webview/DashboardProvider.js';
import { registerLanguageProviders } from './language/registration.js';
import { registerMcpProvider } from './mcp/registration.js';
import { AuthManager } from './mcp/auth-manager.js';
import { DaemonManager } from './mcp/daemon-manager.js';
import { BrowserDownloadManager } from './mcp/browser-download.js';
import { ToolProfileManager, BUILTIN_PROFILES, CATEGORY_LABELS, TOOL_CATEGORIES, SETTINGS_TO_CATEGORY } from './mcp/tool-profile.js';
import { scriptBeautify, scriptMinify, scriptBeautifyFile, scriptMinifyFile, formatScriptDocument } from './commands/scriptFormatter.js';
import { uploadFormulaFile, downloadFormulaField } from './commands/formulaFile.js';
import { registerFileTemplates } from './commands/formulaFileTemplate.js';

// Inlined to avoid pulling shared/ESM types into the CJS extension DTS build.
// These must mirror the ToolProfileName / ToolCategories definitions in
// packages/shared/src/types.ts.
type LocalToolProfileName = 'read-only' | 'safe-write' | 'full' | 'custom';
type LocalToolCategoryKey =
    | 'read' | 'recordRead'
    | 'tableWrite' | 'tableDestructive'
    | 'fieldWrite' | 'fieldDestructive'
    | 'viewWrite' | 'viewDestructive'
    | 'viewSection' | 'viewSectionDestructive'
    | 'formWrite' | 'extension'
    | 'recordWrite' | 'recordDestructive'
    | 'sync' | 'daemon';
import { getSettings } from './settings.js';
import { getAllIdeStatuses, configureMcpForIde, hasForeignMcpEntry, reapplyMcpForIde, ensureLauncher, settleByClient, type ClientFailure } from './auto-config/index.js';
import { IDE_CONFIGS } from './auto-config/ide-configs.js';
import { installSkill, checkSkill } from './skills/installer.js';
import { skillEnv } from './skills/host-env.js';
import { getBundledServerPath, getServerEntry } from './mcp/server-path.js';
import { DebugCollector, exportDebugLog, traceConfigChanges } from './debug/index.js';

// Types
interface BeautifyOptions {
    style?: 'ultra-compact' | 'compact' | 'readable' | 'json' | 'cascade' | 'smart';
    indent_size?: number;
    max_line_length?: number;
    quote_style?: 'double' | 'single';
    strip_comments?: boolean;
    warn_on_comments?: boolean;
    preserve_empty_field_refs?: boolean;
    smart_line_breaks?: boolean;
}

interface MinifyOptions {
    level?: 'micro' | 'safe' | 'standard' | 'aggressive' | 'extreme';
    preserve_readability?: boolean;
    max_line_length?: number;
    safe_line_breaks?: boolean;
    safe_break_threshold?: number;
}

interface ExtensionSettings {
    scriptRoot?: string;
    formatterVersion?: 'v1' | 'v2';
    beautify?: {
        style?: BeautifyOptions['style'];
        indentSize?: number;
        maxLineLength?: number;
        quoteStyle?: BeautifyOptions['quote_style'];
    };
    minify?: {
        level?: MinifyOptions['level'];
        preserveReadability?: boolean;
    };
}

type BeautifyFn = (text: string) => string;
type MinifyFn = (text: string) => string;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const manualTestLogPath = process.env.AIRTABLE_FORMULA_MANUAL_TEST_LOG;
    // Scrub common secret patterns before they reach disk. The mirror can
    // capture anything the extension / MCP server prints, so defense-in-depth
    // matters even though the feature is intended for local CI runs.
    const SECRET_PATTERNS: RegExp[] = [
        /(secretSocketId[=:"\s]+)[A-Za-z0-9._-]+/gi,
        /(_csrf[=:"\s]+)[A-Za-z0-9._-]+/gi,
        /(csrfToken[=:"\s]+)[A-Za-z0-9._-]+/gi,
        /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
        /(authorization[=:"\s]+)[A-Za-z0-9._~+/=-]+/gi,
        /(password[=:"\s]+)\S+/gi,
        /(AIRTABLE_PASSWORD[=:"\s]+)\S+/gi,
        /(AIRTABLE_OTP_SECRET[=:"\s]+)\S+/gi,
        /(AIRTABLE_TOTP_SECRET[=:"\s]+)\S+/gi,
        /(otpSecret[=:"\s]+)\S+/gi,
        /(AIRTABLE_COOKIE[=:"\s]+)[^\r\n]+/gi,
        /(AIRTABLE_CSRF[=:"\s]+)\S+/gi,
        /(set-cookie:?\s*)[^\r\n]+/gi,
        /(cookie:?\s*)[^\r\n]+/gi,
    ];
    const redactManualTestString = (s: string): string => {
        let out = s;
        for (const re of SECRET_PATTERNS) {
            out = out.replace(re, '$1[REDACTED]');
        }
        return out;
    };
    const manualTestWrite = (level: 'log' | 'warn' | 'error', ...args: unknown[]) => {
        if (!manualTestLogPath) {
            return;
        }
        try {
            const ts = new Date().toISOString();
            const msg = args.map((a) => {
                if (a instanceof Error) {
                    return a.stack || a.message;
                }
                if (typeof a === 'string') {
                    return a;
                }
                try {
                    return JSON.stringify(a);
                } catch {
                    return String(a);
                }
            }).join(' ');
            fs.appendFileSync(manualTestLogPath, `[${ts}] [${level}] ${redactManualTestString(msg)}\n`, 'utf8');
        } catch {
        }
    };

    if (manualTestLogPath) {
        const originalLog = console.log.bind(console);
        const originalWarn = console.warn.bind(console);
        const originalError = console.error.bind(console);

        console.log = (...args: unknown[]) => {
            manualTestWrite('log', ...args);
            originalLog(...args);
        };
        console.warn = (...args: unknown[]) => {
            manualTestWrite('warn', ...args);
            originalWarn(...args);
        };
        console.error = (...args: unknown[]) => {
            manualTestWrite('error', ...args);
            originalError(...args);
        };
    }

    console.log('Extension "airtable-formula" activated');

    // ── Stable MCP launcher (version-independent path) ────────────────
    // Write/update ~/.airtable-user-mcp/start.mjs + bundled-path.json so
    // external IDEs always resolve the current extension's bundled server.
    await ensureLauncher(getBundledServerPath(context));

    // ── Debug trace system ──────────────────────────────────────────
    const debugSettings = getSettings().debug;
    const debugCollector = new DebugCollector(getSettings().debug.bufferSize, debugSettings.enabled);

    // Live-stream debug events to the VS Code Output panel
    const debugOutput = vscode.window.createOutputChannel('Airtable Formula: Debug Log');
    context.subscriptions.push(debugOutput);

    // Created once here, not per invocation: VS Code mints a DISTINCT channel per
    // createOutputChannel call, so creating it inside the showToolStatus handler
    // left one identically-named entry in the Output dropdown per invocation and
    // never disposed any of them.
    const toolStatusChannel = vscode.window.createOutputChannel('Airtable Formula: MCP Tools', 'markdown');
    context.subscriptions.push(toolStatusChannel);
    debugCollector.onEvent = (ev) => {
        const time = ev.ts.slice(11, 23); // HH:MM:SS.mmm
        const tag = `[${ev.source}] ${ev.event}`;
        const data = Object.keys(ev.data).length > 0 ? ' ' + JSON.stringify(ev.data) : '';
        const err = ev.error ? ` ERROR: ${ev.error}` : '';
        debugOutput.appendLine(`${time} ${tag}${data}${err}`);
    };

    // A client whose config cannot be written (an unparsable file) is logged and skipped;
    // the other clients in the same loop are still configured.
    const logClientFailures = (phase: string, failed: readonly ClientFailure[]): void => {
        for (const f of failed) {
            debugCollector.trace('ext', 'error', `mcp_config:${phase}_failed`, { ideId: f.ideId, label: f.label }, f.message);
            console.warn(`[AirtableFormula] MCP config for ${f.label} failed (${phase}): ${f.message}`);
        }
    };

    // ── Formula features (existing, unchanged) ──────────────────────────

    // Auto-install AI skills into detected IDEs on activation (fire-and-forget).
    // The first-launch block at the bottom of activate() handles the initial
    // installation when `settings.ai.autoInstallFiles` is enabled; this extra
    // pass is a safety net for re-activations where a user added a new IDE
    // without triggering first-launch.
    if (getSettings().ai.autoInstallFiles) {
        void (async () => {
            try {
                const scope = getSettings().ai.installScope;
                const env = await skillEnv(context);
                const skills = await checkSkill(scope, env);
                if (env.detectedIdes.some(ide => skills[ide].status === 'missing' || skills[ide].status === 'outdated')) {
                    await installSkill(scope, env);
                }
            } catch (err) {
                console.warn('[AirtableFormula] Skill auto-install failed:', err);
            }
        })();
    }

    registerLanguageProviders(context);

    // Register document formatter for .formula language (beautify)
    const formatter = vscode.languages.registerDocumentFormattingEditProvider('airtable-formula', {
        provideDocumentFormattingEdits(document: vscode.TextDocument): vscode.TextEdit[] {
            const original = document.getText();
            const beautify = getBeautifyFunction(document);
            if (!beautify) {
                void vscode.window.showErrorMessage('Beautifier not found. Ensure vendor files exist (dist/vendor) or configure airtableFormula.scriptRoot.');
                return [];
            }
            let formatted: string;
            try {
                formatted = beautify(original);
            } catch (err) {
                console.error(err);
                void vscode.window.showErrorMessage('Beautify failed. See extension host log for details.');
                return [];
            }
            if (formatted === original) {
                return [];
            }
            const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(original.length));
            return [vscode.TextEdit.replace(fullRange, formatted)];
        },
    });

    // Command: Beautify current selection or whole document
    const beautifyCmd = vscode.commands.registerCommand('airtable-formula.beautify', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        console.log('Command: airtable-formula.beautify');
        const document = editor.document;
        const selection = editor.selection;
        const targetRange = selection && !selection.isEmpty
            ? new vscode.Range(selection.start, selection.end)
            : new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
        const source = document.getText(targetRange);

        const beautify = getBeautifyFunction(document);
        if (!beautify) {
            void vscode.window.showErrorMessage('Beautifier not found. Ensure vendor files exist (dist/vendor) or configure airtableFormula.scriptRoot.');
            return;
        }

        try {
            const result = beautify(source);
            if (result !== source) {
                await editor.edit(edit => edit.replace(targetRange, result));
            }
        } catch (e) {
            console.error(e);
            void vscode.window.showErrorMessage('Beautify failed. See extension host log for details.');
        }
    });

    // Command: Minify current selection or whole document
    const minifyCmd = vscode.commands.registerCommand('airtable-formula.minify', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        console.log('Command: airtable-formula.minify');
        const document = editor.document;
        const selection = editor.selection;
        const targetRange = selection && !selection.isEmpty
            ? new vscode.Range(selection.start, selection.end)
            : new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
        const source = document.getText(targetRange);

        const minify = getMinifyFunction(document);
        if (!minify) {
            void vscode.window.showErrorMessage('Minifier not found. Ensure vendor files exist (dist/vendor) or configure airtableFormula.scriptRoot.');
            return;
        }

        try {
            const result = minify(source);
            if (result !== source) {
                await editor.edit(edit => edit.replace(targetRange, result));
            }
        } catch (e) {
            console.error(e);
            void vscode.window.showErrorMessage('Minify failed. See extension host log for details.');
        }
    });

    // Explorer context: Beautify file(s) in place
    const beautifyFileCmd = vscode.commands.registerCommand('airtable-formula.beautifyFile', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const targets = (uris && uris.length ? uris : (uri ? [uri] : [])).filter(u => path.extname(u.fsPath).toLowerCase() === '.formula');
        if (!targets.length) {
            void vscode.window.showWarningMessage('No .formula files selected');
            return;
        }
        const { beautifyFilesWithStyle } = await import('./commands/beautifyWithStyle.js');
        const style = vscode.workspace.getConfiguration('airtableFormula', targets[0]).get<string>('beautify.style') ?? 'compact';
        await beautifyFilesWithStyle(style, uri, uris);
    });

    // Explorer context: Minify file(s) to new .min.formula (or .ultra-min.formula for extreme)
    const minifyFileCmd = vscode.commands.registerCommand('airtable-formula.minifyFile', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const targets = (uris && uris.length ? uris : (uri ? [uri] : [])).filter(u => path.extname(u.fsPath).toLowerCase() === '.formula');
        if (!targets.length) {
            void vscode.window.showWarningMessage('No .formula files selected');
            return;
        }
        const { minifyFilesWithLevel } = await import('./commands/minifyWithLevel.js');
        const level = vscode.workspace.getConfiguration('airtableFormula', targets[0]).get<string>('minify.level') ?? 'standard';
        await minifyFilesWithLevel(level, uri, uris);
    });

    // Command: Beautify with style selection
    const beautifyWithStyleCmd = vscode.commands.registerCommand('airtable-formula.beautifyWithStyle', async () => {
        const { beautifyWithStyle } = await import('./commands/beautifyWithStyle.js');
        await beautifyWithStyle();
    });

    // Command: Minify with level selection
    const minifyWithLevelCmd = vscode.commands.registerCommand('airtable-formula.minifyWithLevel', async () => {
        const { minifyWithLevel } = await import('./commands/minifyWithLevel.js');
        await minifyWithLevel();
    });

    const beautifyStyleCommands = [
        { id: 'airtable-formula.beautifyStyle.smart', style: 'smart' },
        { id: 'airtable-formula.beautifyStyle.compact', style: 'compact' },
        { id: 'airtable-formula.beautifyStyle.readable', style: 'readable' },
        { id: 'airtable-formula.beautifyStyle.ultra-compact', style: 'ultra-compact' },
        { id: 'airtable-formula.beautifyStyle.json', style: 'json' },
        { id: 'airtable-formula.beautifyStyle.cascade', style: 'cascade' },
    ];

    const minifyLevelCommands = [
        { id: 'airtable-formula.minifyLevel.standard', level: 'standard' },
        { id: 'airtable-formula.minifyLevel.safe', level: 'safe' },
        { id: 'airtable-formula.minifyLevel.aggressive', level: 'aggressive' },
        { id: 'airtable-formula.minifyLevel.extreme', level: 'extreme' },
        { id: 'airtable-formula.minifyLevel.micro', level: 'micro' },
    ];

    const beautifyStyleCmds = beautifyStyleCommands.map(({ id, style }) =>
        vscode.commands.registerCommand(id, async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
            const { beautifyWithStyle, beautifyFilesWithStyle } = await import('./commands/beautifyWithStyle.js');
            if (uri || (uris && uris.length)) {
                await beautifyFilesWithStyle(style, uri, uris);
                return;
            }
            await beautifyWithStyle(style);
        })
    );

    const minifyLevelCmds = minifyLevelCommands.map(({ id, level }) =>
        vscode.commands.registerCommand(id, async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
            const { minifyWithLevel, minifyFilesWithLevel } = await import('./commands/minifyWithLevel.js');
            if (uri || (uris && uris.length)) {
                await minifyFilesWithLevel(level, uri, uris);
                return;
            }
            await minifyWithLevel(level);
        })
    );

    // Command: Format with preset (new unified system)
    const formatWithPresetCmd = vscode.commands.registerCommand('airtable-formula.formatWithPreset', async () => {
        const { formatWithPreset } = await import('./commands/formatWithPreset.js');
        await formatWithPreset();
    });

    context.subscriptions.push(
        formatter,
        beautifyCmd,
        minifyCmd,
        beautifyFileCmd,
        minifyFileCmd,
        beautifyWithStyleCmd,
        minifyWithLevelCmd,
        formatWithPresetCmd,
        ...beautifyStyleCmds,
        ...minifyLevelCmds
    );

    // ── Script / Automation formatter (Prettier + Terser) ───────────────────
    const scriptFormatter = vscode.languages.registerDocumentFormattingEditProvider(
        ['airtable-script', 'airtable-automation'],
        { provideDocumentFormattingEdits: (document) => formatScriptDocument(document) }
    );

    const scriptBeautifyCmd = vscode.commands.registerCommand('airtable-formula.script.beautify', () => scriptBeautify());
    const scriptMinifyCmd   = vscode.commands.registerCommand('airtable-formula.script.minify',   () => scriptMinify());
    const scriptBeautifyFileCmd = vscode.commands.registerCommand(
        'airtable-formula.script.beautifyFile',
        (uri?: vscode.Uri, uris?: vscode.Uri[]) => scriptBeautifyFile(uri, uris)
    );
    const scriptMinifyFileCmd = vscode.commands.registerCommand(
        'airtable-formula.script.minifyFile',
        (uri?: vscode.Uri, uris?: vscode.Uri[]) => scriptMinifyFile(uri, uris)
    );

    context.subscriptions.push(
        scriptFormatter,
        scriptBeautifyCmd,
        scriptMinifyCmd,
        scriptBeautifyFileCmd,
        scriptMinifyFileCmd,
    );

    // ── Daemon Manager ───────────────────────────────────────────────────
    const daemonConfigDir = path.join(os.homedir(), '.airtable-user-mcp');
    const daemonManager = new DaemonManager(daemonConfigDir, context.extensionPath);
    context.subscriptions.push(daemonManager);

    // ── Auth Manager + Browser Download Manager ──────────────────────────
    const authManager = new AuthManager(context.secrets, context.extensionPath, daemonManager);
    const browserDownloadManager = new BrowserDownloadManager(context, context.extensionPath);
    authManager.attachDownloadManager(browserDownloadManager);
    authManager.setDebugCollector(debugCollector);

    // ── Tool Profile Manager (merged from legacy mcp-airtable-tool-manager) ──
    const toolProfileManager = new ToolProfileManager();
    context.subscriptions.push(authManager, browserDownloadManager, toolProfileManager);

    // ── Dashboard webview ────────────────────────────────────────────────
    const dashboardProvider = new DashboardProvider(context);
    dashboardProvider.setAuthManager(authManager);
    dashboardProvider.setDebugCollector(debugCollector);
    dashboardProvider.setDaemonManager(daemonManager);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(DashboardProvider.viewId, dashboardProvider)
    );

    // ── Dashboard & MCP commands ─────────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('airtable-formula.openDashboard', () => {
            vscode.commands.executeCommand('airtable-formula.dashboard.focus');
        }),
        vscode.commands.registerCommand('airtable-formula.refreshStatus', () => {
            dashboardProvider.refresh();
        }),
        vscode.commands.registerCommand('airtable-formula.setupAll', async () => {
            const settings = getSettings();
            const serverPath = getBundledServerPath(context);
            const statuses = await getAllIdeStatuses();
            const detected = statuses.filter(s => s.detected);
            const skipped = new Set<string>();
            const { failed } = await settleByClient(detected, async s => {
                // An entry the user wrote is a working setup of theirs: Setup all leaves it byte for byte.
                if (await hasForeignMcpEntry(s.ideId)) {
                    skipped.add(s.ideId);
                    return;
                }
                await configureMcpForIde(s.ideId, serverPath);
            });
            logClientFailures('setup_all', failed);
            // Once, not per IDE: every client reads the same skill folders.
            await installSkill(settings.ai.installScope, await skillEnv(context));
            dashboardProvider.refresh();
            if (!warnClientFailures(failed)) {
                const note = alreadyConfiguredNote(detected.filter(s => skipped.has(s.ideId)));
                vscode.window.showInformationMessage(`Airtable Formula: All IDEs configured.${note ? ` ${note}` : ''}`);
            }
        }),
        vscode.commands.registerCommand('airtable-formula.installAISkills', async () => {
            const { written, failed, noWorkspace } = await installSkill(getSettings().ai.installScope, await skillEnv(context));
            dashboardProvider.refresh();
            if (written.length) {
                vscode.window.showInformationMessage(`Airtable Formula: AI skill installed. ${written.length === 1 ? '1 folder' : `${written.length} folders`} written.`);
            }
            warnSkillProblems(failed, noWorkspace);
        })
    );

    // ── Auth commands ────────────────────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('airtable-formula.login', async () => {
          const settings = getSettings();
          if (settings.auth.loginMode === 'manual') {
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: 'Airtable: Opening browser for login...' },
              () => authManager.manualLogin(),
            );
          } else {
            if (!(await authManager.hasCredentials())) {
              vscode.window.showWarningMessage('Airtable Formula: No credentials stored. Open Settings tab in the dashboard to save your Airtable credentials.');
              return;
            }
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: 'Airtable: Logging in...' },
              () => authManager.login(),
            );
          }
        }),
        vscode.commands.registerCommand('airtable-formula.logout', async () => {
          const confirm = await vscode.window.showWarningMessage(
            'This will clear your Airtable browser session and any stored credentials. You\'ll need to log in again.',
            { modal: true },
            'Logout',
          );
          if (confirm !== 'Logout') return;
          const result = await authManager.logout();
          dashboardProvider.refresh();
          // Never claim the session is cleared when the daemon could not be
          // confirmed stopped — it may still be serving Airtable with it.
          if (result.daemonSessionDropped) {
            vscode.window.showInformationMessage('Airtable: Logged out and session cleared.');
          } else {
            vscode.window.showWarningMessage(
              'Airtable: Logged out locally, but the background MCP service could not be confirmed stopped — it may still be serving your Airtable session. Stop or restart the daemon from the Airtable dashboard.',
            );
          }
        }),
        vscode.commands.registerCommand('airtable-formula.status', async () => {
            vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Airtable Formula: Checking session...', cancellable: false },
                async () => {
                    const state = await authManager.checkSession();
                    if (state.status === 'valid') {
                        vscode.window.showInformationMessage('Airtable Formula: Session is active.');
                    } else {
                        vscode.window.showWarningMessage(`Airtable Formula: Session ${state.status} — ${state.error || 'check Settings tab'}.`);
                    }
                    dashboardProvider.refresh();
                }
            );
        }),
        vscode.commands.registerCommand('airtable-formula.switchToolProfile', async () => {
            const items: Array<vscode.QuickPickItem & { value: LocalToolProfileName }> = [
                { label: '$(eye) read-only',   description: BUILTIN_PROFILES['read-only'].description, value: 'read-only' },
                { label: '$(edit) safe-write', description: BUILTIN_PROFILES['safe-write'].description, value: 'safe-write' },
                { label: '$(unlock) full',     description: BUILTIN_PROFILES.full.description,          value: 'full' },
                { label: '$(gear) custom',     description: 'User-defined per-tool selection',          value: 'custom' },
            ];
            const picked = await vscode.window.showQuickPick(items, {
                placeHolder: 'Select an MCP tool profile',
                title: 'Airtable Formula: Switch MCP Tool Profile',
            });
            if (!picked) return;
            await toolProfileManager.setProfile(picked.value);
            const snapshot = toolProfileManager.getSnapshot();
            vscode.window.showInformationMessage(`Airtable Formula: MCP profile "${snapshot.profile}" active — ${snapshot.enabledCount}/${snapshot.totalCount} tools enabled.`);
            dashboardProvider.refresh();
        }),
        vscode.commands.registerCommand('airtable-formula.toggleToolCategory', async () => {
            // Settings-side key → on-disk (file-format) category key used by
            // TOOL_CATEGORIES values and CATEGORY_LABELS keys. Taken from the
            // tool-profile mirror rather than re-listed here: the hand-written
            // list this replaces named 8 of the then-15 categories, so the other
            // half were unreachable from the command palette and a new category
            // was invisible until someone noticed.
            const fileKeyBySettingsKey = SETTINGS_TO_CATEGORY as Record<LocalToolCategoryKey, string>;
            const settingsCategoryKeys = Object.keys(fileKeyBySettingsKey) as LocalToolCategoryKey[];
            const snapshot = toolProfileManager.getSnapshot();
            const items = settingsCategoryKeys.map(key => {
                const fileKey = fileKeyBySettingsKey[key];
                const toolCount = Object.values(TOOL_CATEGORIES).filter(c => c === fileKey).length;
                return {
                    label: `${snapshot.categories[key] ? '$(check)' : '$(circle-slash)'} ${CATEGORY_LABELS[fileKey] ?? key}`,
                    description: `${toolCount} tool${toolCount === 1 ? '' : 's'}`,
                    picked: snapshot.categories[key],
                    value: key,
                };
            });
            const picked = await vscode.window.showQuickPick(items, {
                placeHolder: 'Select categories to enable (unchecked = disabled)',
                title: 'Airtable Formula: Toggle MCP Tool Categories',
                canPickMany: true,
            });
            if (!picked) return;
            const pickedSet = new Set(picked.map(p => p.value));
            // Switch to custom and write each category
            await toolProfileManager.setProfile('custom');
            for (const key of settingsCategoryKeys) {
                await toolProfileManager.toggleCategory(key, pickedSet.has(key));
            }
            const after = toolProfileManager.getSnapshot();
            vscode.window.showInformationMessage(`Airtable Formula: custom profile — ${after.enabledCount}/${after.totalCount} tools enabled.`);
            dashboardProvider.refresh();
        }),
        vscode.commands.registerCommand('airtable-formula.showToolStatus', async () => {
            // Created once and reused. VS Code mints a DISTINCT channel per
            // createOutputChannel call, so doing this inside the handler left N
            // identically-named entries in the Output dropdown with no way to tell
            // which was current — the channel.clear() below shows reuse was intended.
            const channel = toolStatusChannel;
            channel.clear();
            channel.appendLine(toolProfileManager.renderStatusReport());
            channel.show();
        }),
        vscode.commands.registerCommand('airtable-formula.openToolConfig', async () => {
            await toolProfileManager.openConfigFile();
        }),
        vscode.commands.registerCommand('airtable-formula.stopDaemon', async () => {
            const result = await daemonManager.forceStop();
            if (result.stopped) {
                vscode.window.showInformationMessage(`Airtable Formula: Daemon stopped.${result.reason ? ` (${result.reason})` : ''}`);
            } else {
                vscode.window.showErrorMessage(`Airtable Formula: Daemon stop failed — ${result.reason ?? 'daemon did not exit'}.`);
            }
            // Ownership-scoped sweep: anything that looked like a stray daemon but could not be
            // proven to belong to this install was deliberately LEFT RUNNING. Surface it — the
            // alternative (killing on a guess) is what this warning exists to prevent.
            if (result.skippedUnowned && result.skippedUnowned.length > 0) {
                vscode.window.showWarningMessage(
                    `Airtable Formula: ${result.skippedUnowned.length} daemon-like process(es) left running — ` +
                    `ownership could not be verified (PID ${result.skippedUnowned.map(p => p.pid).join(', ')}). ` +
                    `Stop them manually if they are yours.`,
                );
            }
            dashboardProvider.refresh();
        }),
        vscode.commands.registerCommand('airtable-formula.restartDaemon', async () => {
            try {
                await daemonManager.restartDaemon();
                vscode.window.showInformationMessage('Airtable Formula: Daemon restarted.');
            } catch (err) {
                vscode.window.showErrorMessage(`Airtable Formula: Daemon restart failed — ${err instanceof Error ? err.message : String(err)}`);
            }
            dashboardProvider.refresh();
        }),
        vscode.commands.registerCommand('airtableFormula.tunnel.disable', async () => {
            // D-05: tunnel.disable command calls POST /daemon/disable-tunnel via DashboardProvider
            await dashboardProvider.disableTunnel();
        }),
        vscode.commands.registerCommand('airtable-formula.install-browser', async () => {
            vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Airtable Formula: Downloading bundled Chromium...', cancellable: false },
                async (progress) => {
                    const listener = browserDownloadManager.onDidChange(state => {
                        if (state.status === 'downloading' && typeof state.progress === 'number') {
                            progress.report({ message: `${state.progress}%`, increment: undefined });
                        }
                    });
                    try {
                        const state = await browserDownloadManager.download();
                        if (state.status === 'done') {
                            vscode.window.showInformationMessage('Airtable Formula: Bundled Chromium installed.');
                        } else {
                            vscode.window.showErrorMessage(`Airtable Formula: Download failed — ${state.error || 'unknown error'}`);
                        }
                    } finally {
                        listener.dispose();
                        dashboardProvider.refresh();
                    }
                }
            );
        }),
    );

    // ── Debug commands ──────────────────────────────────────────────
    let debugStatusBar: vscode.StatusBarItem | undefined;

    context.subscriptions.push(
        vscode.commands.registerCommand('airtable-formula.debug.startSession', () => {
            if (debugCollector.isSessionActive) {
                vscode.window.showWarningMessage('Debug session already active.');
                return;
            }
            debugCollector.startSession();
            debugStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
            debugStatusBar.text = '$(debug) Debug Session';
            debugStatusBar.tooltip = 'Airtable Formula: Debug session active — click to stop & export';
            debugStatusBar.command = 'airtable-formula.debug.stopAndExport';
            debugStatusBar.show();
            vscode.window.showInformationMessage('Debug session started. Reproduce the issue, then run "Stop & Export Debug Log".');
        }),
        vscode.commands.registerCommand('airtable-formula.debug.stopAndExport', async () => {
            const session = debugCollector.stopSession();
            if (debugStatusBar) {
                debugStatusBar.dispose();
                debugStatusBar = undefined;
            }
            const extVersion = String((context.extension.packageJSON as { version?: string }).version ?? '0.0.0');
            const uri = await exportDebugLog(debugCollector, session, extVersion, getSettings().debug.bufferSize);
            if (uri) {
                const doc = await vscode.workspace.openTextDocument(uri);
                await vscode.window.showTextDocument(doc);
                vscode.window.showInformationMessage(`Debug log exported to ${uri.fsPath}`);
            }
        }),
        vscode.commands.registerCommand('airtable-formula.debug.export', async () => {
            const extVersion = String((context.extension.packageJSON as { version?: string }).version ?? '0.0.0');
            const uri = await exportDebugLog(debugCollector, null, extVersion, getSettings().debug.bufferSize);
            if (uri) {
                const doc = await vscode.workspace.openTextDocument(uri);
                await vscode.window.showTextDocument(doc);
                vscode.window.showInformationMessage(`Debug log exported to ${uri.fsPath}`);
            }
        }),
    );

    // ── Formula File commands (upload / download) ────────────────────────
    context.subscriptions.push(
      vscode.commands.registerCommand('airtable-formula.uploadFormulaFile', (uri: vscode.Uri) => {
        uploadFormulaFile(uri, daemonManager).catch((err: unknown) =>
          vscode.window.showErrorMessage(`Upload failed: ${String(err)}`),
        );
      }),
      vscode.commands.registerCommand('airtable-formula.downloadFormulaField', () => {
        downloadFormulaField(daemonManager).catch((err: unknown) =>
          vscode.window.showErrorMessage(`Download failed: ${String(err)}`),
        );
      }),
    );
    registerFileTemplates(context);

    // React to setting changes at runtime
    context.subscriptions.push(
        traceConfigChanges(debugCollector),
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            const effectKeys: import('./webview/DashboardProvider.js').ConfigurationSideEffectKey[] = [
                'auth.autoRefresh',
                'auth.refreshIntervalHours',
                'mcp.serverSource',
                'mcp.authMode',
                'mcp.httpClient',
                'mcp.sessionCache',
                'mcp.browserIdleParkMinutes',
                'mcp.persistCredentials',
                'debug.enabled',
                'debug.bufferSize',
            ];
            let changed = false;
            for (const key of effectKeys) {
                if (e.affectsConfiguration(`airtableFormula.${key}`)) {
                    changed = true;
                    await dashboardProvider.applyConfigurationSideEffect(key);
                }
            }
            if (changed) {
                await dashboardProvider.refresh();
            }
        }),
    );

    // ── Native MCP registration ──────────────────────────────────────────
    const mcpChanged = new vscode.EventEmitter<void>();
    context.subscriptions.push(mcpChanged);
    registerMcpProvider(context, mcpChanged, authManager, daemonManager);
    // Let the dashboard re-provision the MCP servers when transport settings change in stdio mode
    // (no daemon to restart) — see the mcp.authMode/mcp.httpClient handler in DashboardProvider.
    dashboardProvider.setMcpChanged(mcpChanged);

    // ── Auth init & auto-refresh ─────────────────────────────────────────
    await authManager.init();

    // ── Tool profile sync (VS Code settings ↔ tools-config.json) ─────────
    // IMPORTANT: attach the onDidChange listener BEFORE init() so we catch
    // the final onDidChange fire at the end of init(). Without this, the
    // initial state push to the dashboard misses the fresh tool profile
    // snapshot and the dropdown stays out of sync until the user interacts.
    dashboardProvider.setToolProfileManager(toolProfileManager);
    toolProfileManager.onDidChange(() => dashboardProvider.refresh());
    await toolProfileManager.init();
    // Force a final refresh so the webview gets the post-init state even if
    // the webview wasn't yet resolved when init() fired onDidChange above.
    await dashboardProvider.refresh();

    // ── Auto-heal stale MCP paths on every activation ──────────────────
    {
        const allStatuses = await getAllIdeStatuses();
        const staleIdes = allStatuses.filter(s => s.detected && s.mcpConfigured && s.mcpServerHealthy === false);
        if (staleIdes.length > 0) {
            const entry = getServerEntry(context);
            const serverPath = getBundledServerPath(context);
            // Unhealthy implies the entry is ours (health never judges a hand-written one); reapply re-checks.
            const { failed } = await settleByClient(staleIdes, s => reapplyMcpForIde(s.ideId, serverPath, entry));
            logClientFailures('auto_heal', failed);
            dashboardProvider.refresh();
        }
    }

    // ── First-launch auto-setup ──────────────────────────────────────────
    const settings = getSettings();
    const firstLaunch = !context.globalState.get<boolean>('airtable-formula.initialized');
    if (firstLaunch) {
        await context.globalState.update('airtable-formula.initialized', true);
        if (settings.mcp.autoConfigureOnInstall) {
            const serverPath = getBundledServerPath(context);
            const entry = getServerEntry(context);
            const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
            const statuses = await getAllIdeStatuses();
            const detectedReady = statuses.filter(s => s.detected && !s.mcpConfigured);
            if (detectedReady.length > 0) {
                const { ok, failed } = await settleByClient(detectedReady, s => configureMcpForIde(s.ideId, serverPath, entry));
                logClientFailures('first_launch', failed);
                if (ok.length > 0) {
                    vscode.window.showInformationMessage(`Airtable Formula: MCP configured for ${ok.map(s => s.label).join(', ')}.`);
                }
            }
        }
        if (settings.ai.autoInstallFiles) {
            await installSkill(settings.ai.installScope, await skillEnv(context));
        }
    }
}

export function deactivate(): void {}

// ------------------ Helpers ------------------
// Reads `formula.formatterVersion`, falling back to legacy `beautifierVersion` /
// `minifierVersion` when set. Legacy keys are no longer contributed in the
// manifest but older user/workspace settings may still reference them.
function resolveFormatterVersion(cfg: vscode.WorkspaceConfiguration): 'v1' | 'v2' {
    const unified = cfg.get<'v1' | 'v2'>('formula.formatterVersion');
    if (unified === 'v1' || unified === 'v2') return unified;
    const legacyBeautify = cfg.get<'v1' | 'v2'>('beautifierVersion');
    if (legacyBeautify === 'v1' || legacyBeautify === 'v2') return legacyBeautify;
    const legacyMinify = cfg.get<'v1' | 'v2'>('minifierVersion');
    if (legacyMinify === 'v1' || legacyMinify === 'v2') return legacyMinify;
    return 'v2';
}

function getConfig(document?: vscode.TextDocument): ExtensionSettings {
    const cfg = vscode.workspace.getConfiguration('airtableFormula', document);
    return {
        scriptRoot: cfg.get<string>('scriptRoot'),
        formatterVersion: resolveFormatterVersion(cfg),
        beautify: {
            style: cfg.get('beautify.style'),
            indentSize: cfg.get('beautify.indentSize'),
            maxLineLength: cfg.get('beautify.maxLineLength'),
            quoteStyle: cfg.get('beautify.quoteStyle'),
        },
        minify: {
            level: cfg.get('minify.level'),
            preserveReadability: cfg.get('minify.preserveReadability'),
        },
    };
}

function resolveScriptPath(document: vscode.TextDocument, fileName: string): string | null {
    // 1) Prefer bundled vendor in dist
    const distVendor = path.join(__dirname, 'vendor', fileName);
    if (fs.existsSync(distVendor)) {
        return distVendor;
    }

    // 2) Dev mode: use src/vendor next to source
    const srcVendor = path.join(__dirname, '..', 'src', 'vendor', fileName);
    if (fs.existsSync(srcVendor)) {
        return srcVendor;
    }

    // 3) Legacy config / workspace fallback (draft/scripts or configured path)
    const settings = getConfig(document);
    const wsFolder = vscode.workspace.getWorkspaceFolder(document.uri) ?? vscode.workspace.workspaceFolders?.[0];
    const wsPath = wsFolder?.uri.fsPath;

    let root = settings.scriptRoot || (wsPath ? path.join(wsPath, 'draft', 'scripts') : '');
    if (wsPath && root.includes('${workspaceFolder}')) {
        root = root.replace('${workspaceFolder}', wsPath);
    }

    if (!root) {
        return null;
    }
    const fullPath = path.join(root, fileName);
    if (fs.existsSync(fullPath)) {
        return fullPath;
    }

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const candidate = path.join(folder.uri.fsPath, 'draft', 'scripts', fileName);
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    return null;
}

function getBeautifyFunction(document: vscode.TextDocument): BeautifyFn | null {
    const settings = getConfig(document);
    const version = settings.formatterVersion || 'v2';

    // Determine which file to load based on version setting
    const fileName = version === 'v2' ? 'formula-beautifier-v2.js' : 'formula-beautifier.js';
    const beautifierPath = resolveScriptPath(document, fileName);

    // If v2 is selected but not found, fall back to v1
    let fallbackPath: string | null = null;
    if (!beautifierPath && version === 'v2') {
        fallbackPath = resolveScriptPath(document, 'formula-beautifier.js');
        if (fallbackPath) {
            console.warn('Beautifier v2 not found, falling back to v1');
        }
    }

    const finalPath = beautifierPath || fallbackPath;
    if (!finalPath) {
        return null;
    }

    // Use Node.js require for dynamic loading of vendor scripts
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    let BeautifierClass: any;
    try {
        // Dynamic require - vendor files are copied to dist/vendor at build time
        BeautifierClass = require(finalPath);
    } catch (e) {
        console.error('Failed loading beautifier:', e);
        return null;
    }

    const options: BeautifyOptions = {
        max_line_length: settings.beautify?.maxLineLength ?? 120,
        quote_style: (settings.beautify?.quoteStyle as any) ?? 'double',
        indent_size: settings.beautify?.indentSize ?? 1,
        style: (settings.beautify?.style as any) ?? 'compact',
    } as any;

    try {
        const instance = new BeautifierClass(options);
        if (typeof instance.beautify === 'function') {
            return (text: string) => instance.beautify(text);
        }
    } catch (e) {
        console.error('Error creating beautifier instance:', e);
    }
    return null;
}

function getMinifyFunction(document: vscode.TextDocument): MinifyFn | null {
    const settings = getConfig(document);
    const version = settings.formatterVersion || 'v2';

    // Determine which file to load based on version setting
    const fileName = version === 'v2' ? 'formula-minifier-v2.js' : 'formula-minifier.js';
    const minifierPath = resolveScriptPath(document, fileName);

    // If v2 is selected but not found, fall back to v1
    let fallbackPath: string | null = null;
    if (!minifierPath && version === 'v2') {
        fallbackPath = resolveScriptPath(document, 'formula-minifier.js');
        if (fallbackPath) {
            console.warn('Minifier v2 not found, falling back to v1');
        }
    }

    const finalPath = minifierPath || fallbackPath;
    if (!finalPath) {
        return null;
    }

    // Use Node.js require for dynamic loading of vendor scripts
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    let MinifierClass: any;
    try {
        // Dynamic require - vendor files are copied to dist/vendor at build time
        MinifierClass = require(finalPath);
    } catch (e) {
        console.error('Failed loading minifier:', e);
        return null;
    }
    const options: MinifyOptions = {
        level: (settings.minify?.level as any) ?? 'standard',
        preserve_readability: settings.minify?.preserveReadability ?? false,
    } as any;

    try {
        const instance = new MinifierClass(options);
        if (typeof instance.minify === 'function') {
            return (text: string) => instance.minify(text);
        }
    } catch (e) {
        console.error('Error creating minifier instance:', e);
    }
    return null;
}
