import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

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
    const escaped = destPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}';`);
  } finally {
    db.close();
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = runOnlineBackup();
  console.log(`PINGU SQLite online backup created: ${out}`);
}
