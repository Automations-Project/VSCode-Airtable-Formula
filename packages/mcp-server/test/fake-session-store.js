/**
 * An in-memory stand-in for the secret store's `session` item, in the shape session-cache.js takes as
 * deps (`writeSecure` / `readSecure` / `deleteSecure`). It never starts an OS tool and never touches the
 * real store or the real home. `fail.write|read|delete` make the next calls throw an error with that code.
 */
export function createFakeSessionStore() {
  const items = new Map(); // configDir -> value
  const calls = [];
  const fail = { write: null, read: null, delete: null };
  const err = (code) => Object.assign(new Error('fake secret store failure'), { code });
  const copy = (v) => JSON.parse(JSON.stringify(v));
  return {
    items,
    calls,
    fail,
    deps: {
      writeSecure: async (value, { configDir, slot }) => {
        calls.push(['write', slot]);
        if (fail.write) throw err(fail.write);
        items.set(configDir, copy(value));
        return { backend: 'fake' };
      },
      readSecure: async ({ configDir, slot }) => {
        calls.push(['read', slot]);
        if (fail.read) throw err(fail.read);
        return items.has(configDir) ? copy(items.get(configDir)) : null;
      },
      deleteSecure: async ({ configDir, slot }) => {
        calls.push(['delete', slot]);
        if (fail.delete) throw err(fail.delete);
        return items.delete(configDir);
      },
    },
  };
}
