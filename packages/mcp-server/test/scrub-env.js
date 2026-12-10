// Helpers for tests that start the server or the CLI as a real process.
//
// Every AIRTABLE_* variable is a path or a credential the child would honour:
// AIRTABLE_PROFILE_DIR in particular is the browser profile that `logout`
// deletes, and AIRTABLE_USER_MCP_HOME is the config dir. A test that inherits
// them from the developer's shell can act on the REAL profile or the REAL
// daemon. So a child gets the parent's environment with all of them removed,
// plus only what the test sets itself.

const isAirtableVar = (name) => /^AIRTABLE_/i.test(name);

/** A copy of process.env with every AIRTABLE_* removed, plus `extra`. */
export function scrubbedEnv(extra = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!isAirtableVar(name)) env[name] = value;
  }
  return { ...env, ...extra };
}

/**
 * For code that builds its child's env from process.env itself (the launcher's
 * detached spawn): remove every AIRTABLE_* from process.env while `fn` runs,
 * restore them afterwards, also when `fn` throws.
 */
export async function withoutAirtableEnv(fn) {
  const saved = Object.entries(process.env).filter(([name]) => isAirtableVar(name));
  for (const [name] of saved) delete process.env[name];
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) process.env[name] = value;
  }
}
