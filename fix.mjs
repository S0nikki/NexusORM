import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

const driverPath = path.join('engine', 'internal', 'backend', 'gormdrv', 'driver.go');
const backupPath = driverPath + '.bak';

console.log('🔄 Restoring driver.go from clean backup...');
if (fs.existsSync(backupPath)) {
  fs.copyFileSync(backupPath, driverPath);
} else {
  console.error('❌ Backup driver.go.bak not found!');
  process.exit(1);
}

let code = fs.readFileSync(driverPath, 'utf8');

// Insert the WAL pragmas correctly right after sqlDB is initialized in Connect
const target = `        sqlDB, err := db.DB()
        if err != nil {
                return err
        }`;

const replacement = `        sqlDB, err := db.DB()
        if err != nil {
                return err
        }

        // SQLite high-performance WAL mode & normal synchronous writes
        if cfg.Dialect == "sqlite" {
                db.Exec("PRAGMA journal_mode = WAL;")
                db.Exec("PRAGMA synchronous = NORMAL;")
                db.Exec("PRAGMA cache_size = -64000;")
                db.Exec("PRAGMA foreign_keys = ON;")
        }`;

if (code.includes(target)) {
  code = code.replace(target, replacement);
  fs.writeFileSync(driverPath, code, 'utf8');
  console.log('✅ Successfully added SQLite WAL pragmas to driver.go.');
} else {
  console.error('⚠️ Could not find target block in driver.go to inject pragmas.');
}

console.log('🧪 Running Go unit tests...');
try {
  execSync('cd engine && go test ./...', { stdio: 'inherit' });
  console.log('📦 Building nexus-engine.exe binary...');
  execSync('cd engine && go build -o ../packages/core/bin/nexus-engine.exe ./cmd/nexus-engine', { stdio: 'inherit' });
  console.log('🎉 Build completed successfully!');
} catch (err) {
  console.error('❌ Build or test execution failed.');
  process.exit(1);
}
