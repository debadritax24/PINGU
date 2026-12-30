import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function runOnlineBackup(
  sourceDbPath = process.env['PINGU_DB_PATH'] || path.resolve(process.cwd(), 'data', 'pingu.db'),
  backupDir = process.env['PINGU_BACKUP_DIR'] || path.resolve(process.cwd(), 'backups'),
  retainCount = Number(process.env['PINGU_BACKUP_RETAIN'] ?? 7)
) {
  if (!fs.existsSync(sourceDbPath)) {
    throw new Error(`Source SQLite database not found at ${sourceDbPath}`);
  }
  fs.mkdirSync(backupDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(backupDir, `pingu-${stamp}.db`);

  const db = new DatabaseSync(sourceDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const escaped = destPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}';`);
  } finally {
    db.close();
  }

  // Verify snapshot integrity before pruning older backups
  const verifyDb = new DatabaseSync(destPath, { readOnly: true });
  try {
    const row = verifyDb.prepare('PRAGMA integrity_check;').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error(`Backup integrity check failed: ${JSON.stringify(row)}`);
    }
  } finally {
    verifyDb.close();
  }

  // Prune older backups beyond retainCount
  if (retainCount > 0) {
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('pingu-') && f.endsWith('.db'))
      .sort()
      .reverse();
    for (const old of files.slice(retainCount)) {
      fs.unlinkSync(path.join(backupDir, old));
    }
  }

  return destPath;
}

const isCliEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const out = runOnlineBackup();
  console.log(`PINGU SQLite online backup created & verified: ${out}`);
}
