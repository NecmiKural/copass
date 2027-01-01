/**
 * sqlite.js — read-only access to agents' SQLite indexes through Node's
 * built-in `node:sqlite` (Node >= 22.5, no npm dependency).
 *
 * Node 22 prints an ExperimentalWarning when the module loads; it is
 * suppressed here so copass output stays clean. Callers must treat a null
 * database (old Node, locked or missing file) as "fall back to file scanning".
 */

let DatabaseSync;

async function loadDriver() {
  if (DatabaseSync !== undefined) return DatabaseSync;
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) =>
    String(warning?.message ?? warning).includes('SQLite') ? undefined : emit.call(process, warning, ...rest);
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    DatabaseSync = null;
  } finally {
    process.emitWarning = emit;
  }
  return DatabaseSync;
}

/**
 * Open a database read-only, or return null.
 *
 * @param {string} path
 * @returns {Promise<import('node:sqlite').DatabaseSync|null>}
 */
export async function openReadOnly(path) {
  const Driver = await loadDriver();
  if (!Driver) return null;
  try {
    return new Driver(path, { readOnly: true });
  } catch {
    return null;
  }
}

/**
 * Open a database read-write with WAL and a busy timeout, or return null.
 * Closes the handle if setting pragmas fails.
 *
 * @param {string} path
 * @returns {Promise<import('node:sqlite').DatabaseSync|null>}
 */
export async function openReadWrite(path) {
  const Driver = await loadDriver();
  if (!Driver) return null;
  let db = null;
  try {
    db = new Driver(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    return db;
  } catch {
    closeQuietly(db);
    return null;
  }
}

function closeQuietly(db) {
  if (!db) return;
  try {
    db.close();
  } catch {
    // already closed or unusable
  }
}

/**
 * Run one query against a database file and close it. Returns null when the
 * database cannot be opened or queried (so callers can fall back to scanning
 * files), and [] when it simply has no matching rows.
 *
 * @param {string} path
 * @param {string} sql
 * @param {any[]} [params]
 * @returns {Promise<any[]|null>}
 */
export async function queryAll(path, sql, params = []) {
  const db = await openReadOnly(path);
  if (!db) return null;
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return null;
  } finally {
    db.close();
  }
}
