/**
 * SQLite Adapter
 *
 * Thin wrapper over a real SQLite engine, exposed through a small
 * better-sqlite3-shaped interface so the rest of the codebase is
 * storage-agnostic.
 *
 * Two backends, selected at runtime:
 *  - `node-sqlite`: Node's built-in `node:sqlite` (`DatabaseSync`). Used under
 *    Node.js (>=22.5). CodeGraph ships with a bundled Node runtime so this is
 *    always available on the published binary — no native build step.
 *  - `bun-sqlite`: Bun's built-in `bun:sqlite` (`Database`). Used under Bun.
 *    Real SQLite, also WAL + FTS5, FTS5 always available with no bundled
 *    runtime.
 */

export interface SqliteStatement {
  run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: any[]): any;
  all(...params: any[]): any[];
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  pragma(str: string, options?: { simple?: boolean }): any;
  transaction<T>(fn: (...args: any[]) => T): (...args: any[]) => T;
  close(): void;
  readonly open: boolean;
}

/**
 * The active SQLite backend. `codegraph status` and per-instance reporting use
 * this string as-is, so don't rename existing variants without updating those
 * sites.
 */
export type SqliteBackend = 'node-sqlite' | 'bun-sqlite';

/**
 * Display name and runtime label for a backend. Centralized so adding a third
 * backend (better-sqlite3, …) only touches this file.
 */
export function backendInfo(backend: SqliteBackend): { module: string; runtime: string } {
  return backend === 'bun-sqlite'
    ? { module: 'bun:sqlite', runtime: 'Bun' }
    : { module: 'node:sqlite', runtime: 'Node' };
}

function isBun(): boolean {
  return 'bun' in process.versions;
}

/**
 * Shared lifecycle helpers. `exec`, `pragma`, and `transaction` go through
 * `this._db` only, so they don't depend on the engine — subclasses just
 * provide `prepare`, `close`, and the `open` getter.
 */
abstract class AbstractSqliteAdapter implements SqliteDatabase {
  protected _db: any;

  abstract get open(): boolean;
  abstract prepare(sql: string): SqliteStatement;
  abstract close(): void;

  exec(sql: string): void {
    this._db.exec(sql);
  }

  pragma(str: string, options?: { simple?: boolean }): any {
    const trimmed = str.trim();
    // Write pragma ("key = value") — every SQLite pragma (WAL, mmap, …) is
    // available since both engines link real SQLite.
    if (trimmed.includes('=')) {
      this._db.exec(`PRAGMA ${trimmed}`);
      return;
    }
    // Read pragma. Default: the row object (e.g. { journal_mode: 'wal' }).
    // `{ simple: true }` returns just the single column value, like better-sqlite3.
    const row = this._db.prepare(`PRAGMA ${trimmed}`).get();
    if (options?.simple) {
      return row && typeof row === 'object' ? Object.values(row)[0] : row;
    }
    return row;
  }

  transaction<T>(fn: (...args: any[]) => T): (...args: any[]) => T {
    return (...args: any[]) => {
      this._db.exec('BEGIN');
      try {
        const result = fn(...args);
        this._db.exec('COMMIT');
        return result;
      } catch (error) {
        this._db.exec('ROLLBACK');
        throw error;
      }
    };
  }
}

/**
 * Wraps Node's built-in `node:sqlite` (`DatabaseSync`).
 *
 * node:sqlite matches better-sqlite3's calling convention closely — variadic
 * positional args or a single bind object with bare keys for `@named` params
 * — so `prepare` is a straight passthrough.
 */
class NodeSqliteAdapter extends AbstractSqliteAdapter {
  constructor(dbPath: string) {
    super();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite');
    this._db = new DatabaseSync(dbPath);
  }

  get open(): boolean {
    return this._db.isOpen;
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this._db.prepare(sql);
    return {
      run(...params: any[]) {
        const r = stmt.run(...params);
        return {
          changes: Number(r?.changes ?? 0),
          lastInsertRowid: r?.lastInsertRowid ?? 0,
        };
      },
      get(...params: any[]) {
        return stmt.get(...params);
      },
      all(...params: any[]) {
        return stmt.all(...params);
      },
    };
  }

  close(): void {
    // DatabaseSync.close() throws if already closed; mirror better-sqlite3's
    // idempotent close.
    if (this._db.isOpen) this._db.close();
  }
}

/**
 * Wraps Bun's built-in `bun:sqlite` (`Database`).
 *
 * Two divergences from the Node branch:
 *  - Named-param bind keys must carry their prefix (`@id`, not `id`).
 *    better-sqlite3 and node:sqlite accept bare keys; bun:sqlite silently
 *    binds NULL. `prepare` rewrites bind objects so the rest of the codebase
 *    can stay on bare keys.
 *  - No `isOpen` property — `_open` tracks closure state for the `open`
 *    getter. (`bun:sqlite.close()` is itself idempotent.)
 */
class BunSqliteAdapter extends AbstractSqliteAdapter {
  private _open: boolean = true;

  constructor(dbPath: string) {
    super();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Database } = require('bun:sqlite');
    this._db = new Database(dbPath);
  }

  get open(): boolean {
    return this._open;
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this._db.prepare(sql);

    // SQL with no `@` cannot reference an `@name` placeholder — the prepared
    // statement only ever takes positional args, so the rewrite path can be
    // skipped entirely (we index millions of rows; this matters).
    const passthrough = !sql.includes('@');

    // For SQL with named placeholders, the rewriter caches the bind shape on
    // first call. A given prepared statement always sees the same object
    // schema, so subsequent calls do N direct property reads — no regex,
    // no Object.entries, no prototype check.
    const rekey = passthrough ? null : makeNamedParamRekeyer();

    return {
      run(...params: any[]) {
        const r = stmt.run(...(rekey ? rekey(params) : params));
        return {
          changes: Number(r?.changes ?? 0),
          lastInsertRowid: r?.lastInsertRowid ?? 0,
        };
      },
      get(...params: any[]) {
        return stmt.get(...(rekey ? rekey(params) : params));
      },
      all(...params: any[]) {
        return stmt.all(...(rekey ? rekey(params) : params));
      },
    };
  }

  close(): void {
    this._db.close();
    this._open = false;
  }
}

/**
 * Build a per-statement bind-object rewriter for `bun:sqlite`. On first call
 * with a plain object, captures the key set and precomputes prefixed names
 * (`id` → `@id`; existing `@`/`$`/`:` left alone). Subsequent calls reuse the
 * mapping — direct property reads, zero per-key allocation beyond the output
 * object itself.
 *
 * Positional args, arrays, Buffers, TypedArrays, and class instances pass
 * through untouched — only a single plain-object bind map is rewritten,
 * matching how node:sqlite and better-sqlite3 interpret named binds.
 */
function makeNamedParamRekeyer(): (params: any[]) => any[] {
  let mapping: [src: string, dst: string][] | null = null;
  return (params) => {
    if (params.length !== 1) return params;
    const arg = params[0];
    if (arg === null || typeof arg !== 'object') return params;
    if (ArrayBuffer.isView(arg) || arg instanceof ArrayBuffer || Array.isArray(arg)) return params;
    if (!mapping) {
      // Guard against class instances that happen to look like records.
      const proto = Object.getPrototypeOf(arg);
      if (proto !== Object.prototype && proto !== null) return params;
      mapping = Object.keys(arg).map((k) => {
        // `@` = 64, `$` = 36, `:` = 58 — char-code is ~10× cheaper than regex
        // on a hot-path called once per bound key per row.
        const c = k.charCodeAt(0);
        return [k, c === 64 || c === 36 || c === 58 ? k : `@${k}`];
      });
    }
    const out: Record<string, any> = {};
    for (const [src, dst] of mapping) out[dst] = arg[src];
    return [out];
  };
}

/**
 * Create a database connection.
 *
 * Returns the active backend alongside the db so each `DatabaseConnection` can
 * report it per-instance — MCP can open multiple project DBs in one process, so
 * a process-global would race.
 */
export function createDatabase(dbPath: string): { db: SqliteDatabase; backend: SqliteBackend } {
  if (isBun()) {
    try {
      return { db: new BunSqliteAdapter(dbPath), backend: 'bun-sqlite' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        'Failed to open SQLite via the built-in bun:sqlite module.\n' +
        `Underlying error: ${msg}`
      );
    }
  }
  try {
    return { db: new NodeSqliteAdapter(dbPath), backend: 'node-sqlite' };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(
      'Failed to open SQLite via the built-in node:sqlite module.\n' +
      'CodeGraph requires node:sqlite (Node.js 22.5+). Install the self-contained\n' +
      'CodeGraph release (it bundles a compatible Node), or run on Node 22.5+.\n' +
      `Underlying error: ${msg}`
    );
  }
}
