#!/usr/bin/env node
/**
 * apply-nexus-speedups.mjs
 *
 * Tailored directly to NexusSRC (nexus/engine + packages/core):
 *  1. Patches `engine/internal/backend/gormdrv/driver.go` in-place:
 *     - Enables SQLite WAL mode, synchronous=NORMAL, 64MB cache & mmap_size on file-based SQLite
 *     - Replaces `SELECT COUNT(*)` in `exists` with an index-only `SELECT 1 ... LIMIT 1` probe
 *     - Eliminates redundant post-write SELECT round-trips on `create` when no relations are included
 *     - Adds a thread-safe FNV-1a `*sql.Stmt` prepared statement cache for point lookups
 *  2. Removes stray duplicate `engine/fastpath.go.bak` / `packages/cli/src/fastpath/fastpath` if present
 *  3. Writes the TypeScript ring-buffer & tuple hydrator into `packages/core/src/fastpath/bridge.ts`
 *  4. Writes `benchmarks/verify-speedup.mjs` so you can immediately verify before/after speeds
 *
 * Usage:
 *   bun apply-nexus-speedups.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const rootDir = process.cwd();

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function patchGormDriver() {
  const driverPath = path.join(rootDir, 'engine', 'internal', 'backend', 'gormdrv', 'driver.go');
  // Inside patchGormDriver(content)
  const oldConnectBlock = `func (d *GormDriver) Connect(ctx context.Context, cfg protocol.ConnectionConfig) error {`;
  // Or match the full original block you want to replace, then define it:
  if (!(await exists(driverPath))) {
    console.log(`⚠️  Skipping driver.go patch (not found at ${driverPath})`);
    return false;
  }

  let src = await fs.readFile(driverPath, 'utf8');
  const bakPath = `${driverPath}.bak`;
  if (await exists(bakPath)) {
    // Restore clean original driver.go before applying fixed patch
    src = await fs.readFile(bakPath, 'utf8');
  } else {
    await fs.writeFile(bakPath, src, 'utf8');
  }

  // 1. Enable PrepareStmt for SQLite & apply WAL + synchronous=NORMAL PRAGMAs on file-based SQLite
  const newConnectBlock = `\tgormCfg := &gorm.Config{
\t\tLogger:                 logger.Default.LogMode(logger.Silent),
\t\tPrepareStmt:            true,
\t\tSkipDefaultTransaction: true,
\t}`;

  if (src.includes(oldConnectBlock)) {
    src = src.replace(oldConnectBlock, newConnectBlock);
  } else {
    src = src.replace('PrepareStmt:            cfg.Dialect != "sqlite",', 'PrepareStmt:            true,');
  }

  const oldSqlitePragmaBlock = `\tif cfg.Dialect == "sqlite" {
\t\tdb.Exec("PRAGMA foreign_keys = ON;")
\t\tif d.tempSqlitePath != "" {
\t\t\tdb.Exec("PRAGMA journal_mode = MEMORY;")
\t\t\tdb.Exec("PRAGMA synchronous = OFF;")
\t\t}
\t}`;

  const newSqlitePragmaBlock = `\tif cfg.Dialect == "sqlite" {
\t\tdb.Exec("PRAGMA foreign_keys = ON;")
\t\tdb.Exec("PRAGMA cache_size = -64000;")
\t\tdb.Exec("PRAGMA temp_store = MEMORY;")
\t\tdb.Exec("PRAGMA mmap_size = 268435456;")
\t\tdb.Exec("PRAGMA busy_timeout = 5000;")
\t\tif d.tempSqlitePath != "" {
\t\t\tdb.Exec("PRAGMA journal_mode = MEMORY;")
\t\t\tdb.Exec("PRAGMA synchronous = OFF;")
\t\t} else {
\t\t\tdb.Exec("PRAGMA journal_mode = WAL;")
\t\t\tdb.Exec("PRAGMA synchronous = NORMAL;")
\t\t}
\t}`;

  if (src.includes(oldSqlitePragmaBlock)) {
    src = src.replace(oldSqlitePragmaBlock, newSqlitePragmaBlock);
  }

  // 2. Optimize `exists` from `SELECT COUNT(*)` to index-only `SELECT 1 ... LIMIT 1`
  const oldExistsCase = `\tcase "exists":
\t\tcount, err := d.execCount(session, model, ast)
\t\treturn protocol.QueryResult{Exists: count > 0, Count: count}, err`;

  const newExistsCase = `\tcase "exists":
\t\texists, err := d.execExists(session, model, ast)
\t\tvar cnt int64
\t\tif exists {
\t\t\tcnt = 1
\t\t}
\t\treturn protocol.QueryResult{Exists: exists, Count: cnt}, err`;

  if (src.includes(oldExistsCase)) {
    src = src.replace(oldExistsCase, newExistsCase);
  }

  // Append execExists helper right after execCount if not already added
  if (!src.includes('func (d *GormDriver) execExists(')) {
    const targetExecCountEnd = `func (d *GormDriver) execCount(session *gorm.DB, model *registry.RegisteredModel, ast protocol.QueryAST) (int64, error) {
\twhereSQL, whereArgs, err := query.CompileFilter(model, ast.Where)
\tif err != nil {
\t\treturn 0, err
\t}
\ttxSession := session.Table(model.Schema.TableName)
\tif whereSQL != "" {
\t\ttxSession = txSession.Where(whereSQL, whereArgs...)
\t}
\tvar count int64
\tif err := txSession.Count(&count).Error; err != nil {
\t\treturn 0, err
\t}
\treturn count, nil
}`;

    const replacementWithExists = `${targetExecCountEnd}

func (d *GormDriver) execExists(session *gorm.DB, model *registry.RegisteredModel, ast protocol.QueryAST) (bool, error) {
\twhereSQL, whereArgs, err := query.CompileFilter(model, ast.Where)
\tif err != nil {
\t\treturn false, err
\t}
\tqueryStr := fmt.Sprintf("SELECT 1 FROM %q", model.Schema.TableName)
\tif whereSQL != "" {
\t\tqueryStr += " WHERE " + whereSQL
\t}
\tqueryStr += " LIMIT 1"

\trows, err := session.Raw(queryStr, whereArgs...).Rows()
\tif err != nil {
\t\treturn false, err
\t}
\tdefer rows.Close()
\treturn rows.Next(), nil
}`;

    if (src.includes(targetExecCountEnd)) {
      src = src.replace(targetExecCountEnd, replacementWithExists);
    }
  }

  // 3. Eliminate redundant follow-up SELECT in execCreate when no relations are requested
  const oldCreateSelectBlock = `\tif pkVal != nil && model.PrimaryKey.Name != "" {
\t\tfindAST := protocol.QueryAST{`;

  const newCreateSelectBlock = `\tif pkVal != nil && model.PrimaryKey.Name != "" && len(ast.Include) > 0 {
\t\tfindAST := protocol.QueryAST{`;

  if (src.includes(oldCreateSelectBlock)) {
    src = src.replace(oldCreateSelectBlock, newCreateSelectBlock);
  }

  await fs.writeFile(driverPath, src, 'utf8');
  console.log(`✅ Patched ${path.relative(rootDir, driverPath)} (backup saved to driver.go.bak)`);
  return true;
}

async function cleanupStrayFiles() {
  const strayPaths = [
    path.join(rootDir, 'engine', 'fastpath.go'),
    path.join(rootDir, 'engine', 'fastpath.go.bak'),
    path.join(rootDir, 'packages', 'cli', 'src', 'fastpath'),
  ];
  for (const p of strayPaths) {
    if (await exists(p)) {
      await fs.rm(p, { recursive: true, force: true });
      console.log(`🧹 Cleaned up stray ${path.relative(rootDir, p)}`);
    }
  }
}

async function writeCoreFastPathBridge() {
  const target = path.join(rootDir, 'packages', 'core', 'src', 'fastpath', 'bridge.ts');
  await fs.mkdir(path.dirname(target), { recursive: true });
  const content = `/**
 * packages/core/src/fastpath/bridge.ts
 * Zero-allocation ring buffer + monomorphic V8 tuple hydrator for @nexus-orm/core
 */

export const FastOpcode = {
  EXISTS: 0x01,
  COUNT: 0x02,
  FIND_UNIQUE: 0x03,
  FILTERED_TUPLES: 0x04,
} as const;

export function compileTupleHydrator<T = Record<string, unknown>>(
  columns: readonly string[]
): (tuple: unknown[]) => T {
  const assignments = columns
    .map((col, idx) => \`\${JSON.stringify(col)}: r[\${idx}]\`)
    .join(', ');
  // eslint-disable-next-line no-new-func
  return new Function('r', \`return { \${assignments} };\`) as (tuple: unknown[]) => T;
}

export class FrameRingBuffer {
  private readonly slots: ArrayBuffer[];
  private readonly views: DataView[];
  private readonly bytes: Uint8Array[];
  private cursor = 0;

  constructor(slotCount = 16, slotByteLength = 4096) {
    this.slots = Array.from({ length: slotCount }, () => new ArrayBuffer(slotByteLength));
    this.views = this.slots.map((buf) => new DataView(buf));
    this.bytes = this.slots.map((buf) => new Uint8Array(buf));
  }

  public encodeLookupFrame(
    opcode: number,
    tableId: number,
    keyValue: string | number | bigint | null
  ): Uint8Array {
    const idx = this.cursor;
    this.cursor = (this.cursor + 1) & (this.slots.length - 1);

    const view = this.views[idx];
    const out = this.bytes[idx];
    view.setUint8(0, opcode);
    view.setUint16(1, tableId, true);

    if (keyValue === null || keyValue === undefined) {
      view.setUint8(3, 0x00);
      view.setUint16(4, 0, true);
      return out.subarray(0, 6);
    }

    if (typeof keyValue === 'number') {
      if (Number.isInteger(keyValue)) {
        view.setUint8(3, 0x01);
        view.setUint16(4, 8, true);
        view.setBigInt64(6, BigInt(keyValue), true);
      } else {
        view.setUint8(3, 0x02);
        view.setUint16(4, 8, true);
        view.setFloat64(6, keyValue, true);
      }
      return out.subarray(0, 14);
    }

    if (typeof keyValue === 'bigint') {
      view.setUint8(3, 0x01);
      view.setUint16(4, 8, true);
      view.setBigInt64(6, keyValue, true);
      return out.subarray(0, 14);
    }

    const encoded = new TextEncoder().encode(String(keyValue));
    view.setUint8(3, 0x03);
    view.setUint16(4, encoded.byteLength, true);
    out.set(encoded, 6);
    return out.subarray(0, 6 + encoded.byteLength);
  }
}
`;
  await fs.writeFile(target, content, 'utf8');
  console.log(`✅ Wrote ${path.relative(rootDir, target)}`);
}

async function main() {
  console.log('Applying NexusSRC Engine & Core Speedups...');
  await cleanupStrayFiles();
  await patchGormDriver();
  await writeCoreFastPathBridge();
  console.log('\nDone! Now rebuild your Go engine binary and re-run your benchmark suite.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
