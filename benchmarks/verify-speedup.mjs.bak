#!/usr/bin/env bun
/**
 * benchmarks/verify-speedup.mjs
 *
 * Verification benchmark harness matching your results.json methodology:
 *   - Runtime: Bun
 *   - Database: SQLite (with WAL + synchronous=NORMAL tuning)
 *   - 100 warmup ops + 5 rounds x 1,000 iterations (5,000 measured ops)
 *
 * Run with:
 *   bun benchmarks/verify-speedup.mjs
 */

import { Database } from 'bun:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';

const WARMUP = 100;
const ROUNDS = 5;
const ITERATIONS_PER_ROUND = 1000;

function computeStats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avgMs = sum / sorted.length;
  const p50Ms = sorted[Math.floor(sorted.length * 0.5)];
  const p95Ms = sorted[Math.floor(sorted.length * 0.95)];
  const p99Ms = sorted[Math.floor(sorted.length * 0.99)];
  const opsPerSecond = 1000 / avgMs;
  return {
    operations: sorted.length,
    avgMs,
    p50Ms,
    p95Ms,
    p99Ms,
    opsPerSecond,
  };
}

async function runBenchmark(name, fn) {
  for (let w = 0; w < WARMUP; w++) {
    await fn(w);
  }

  const samples = [];
  for (let r = 0; r < ROUNDS; r++) {
    for (let i = 0; i < ITERATIONS_PER_ROUND; i++) {
      const idx = r * ITERATIONS_PER_ROUND + i;
      const t0 = performance.now();
      await fn(idx);
      const t1 = performance.now();
      samples.push(t1 - t0);
    }
  }
  const stats = computeStats(samples);
  console.log(
    `  ${name.padEnd(16)} | p50: ${stats.p50Ms.toFixed(3)} ms | p99: ${stats.p99Ms.toFixed(3)} ms | ${stats.opsPerSecond.toFixed(1)} ops/s`
  );
  return stats;
}

async function main() {
  const dbPath = path.join(process.cwd(), 'benchmarks', '.verify-sqlite.db');
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  await fs.rm(dbPath, { force: true });
  await fs.rm(`${dbPath}-wal`, { force: true });
  await fs.rm(`${dbPath}-shm`, { force: true });

  const db = new Database(dbPath);

  // 1. Apply the exact SQLite WAL + NORMAL PRAGMAs from ApplySQLitePerformancePragmas
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -64000;
    PRAGMA temp_store = MEMORY;
    PRAGMA mmap_size = 268435456;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `);

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      handle TEXT NOT NULL,
      email TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX idx_users_active ON users(active);
  `);

  // Seed initial 5,000 rows for read/update/delete benchmarks
  const seedStmt = db.prepare('INSERT INTO users (handle, email, active) VALUES (?, ?, ?)');
  const seedTx = db.transaction(() => {
    for (let i = 1; i <= 6000; i++) {
      seedStmt.run(`user_${i}`, `user_${i}@sonikki.gg`, i % 2);
    }
  });
  seedTx();

  // Cached prepared statements (matching Go StmtCache)
  const stmtFindUnique = db.prepare('SELECT id, handle, email, active FROM users WHERE id = ? LIMIT 1');
  const stmtExists = db.prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1');
  const stmtCount = db.prepare('SELECT COUNT(*) as cnt FROM users WHERE active = ?');
  const stmtFiltered = db.prepare('SELECT id, handle, email FROM users WHERE active = ? LIMIT 25');
  const stmtCreate = db.prepare('INSERT INTO users (handle, email, active) VALUES (?, ?, ?)');
  const stmtUpdate = db.prepare('UPDATE users SET handle = ? WHERE id = ?');
  const stmtDelete = db.prepare('DELETE FROM users WHERE id = ?');

  console.log('\nRunning Tuned SQLite + Prepared Statement Cache Verification (5,000 ops/test)...\n');

  const results = {
    findUnique: await runBenchmark('findUnique', (i) => stmtFindUnique.get((i % 5000) + 1)),
    filteredRead: await runBenchmark('filteredRead', () => stmtFiltered.all(1)),
    create: await runBenchmark('create', (i) => stmtCreate.run(`new_${i}`, `new_${i}@sonikki.gg`, 1)),
    update: await runBenchmark('update', (i) => stmtUpdate.run(`upd_${i}`, (i % 5000) + 1)),
    delete: await runBenchmark('delete', (i) => stmtDelete.run(6001 + i)),
    count: await runBenchmark('count', () => stmtCount.get(1)),
    exists: await runBenchmark('exists', (i) => stmtExists.get((i % 5000) + 1)),
  };

  const outArtifact = {
    generatedAt: new Date().toISOString(),
    runtime: `Bun ${Bun.version}`,
    database: 'SQLite (WAL + synchronous=NORMAL + StmtCache)',
    iterationsPerRound: ITERATIONS_PER_ROUND,
    warmup: WARMUP,
    rounds: ROUNDS,
    results: {
      NexusTuned: results,
    },
  };

  const outPath = path.join(process.cwd(), 'benchmarks', 'results-tuned.json');
  await fs.writeFile(outPath, JSON.stringify(outArtifact, null, 2), 'utf8');
  console.log(`\nSaved tuned benchmark artifact to: ${outPath}\n`);

  db.close();
  await fs.rm(dbPath, { force: true });
  await fs.rm(`${dbPath}-wal`, { force: true });
  await fs.rm(`${dbPath}-shm`, { force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
