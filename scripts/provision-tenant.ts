import path from 'node:path';
import { PinguDatabase } from '../src/db/database.ts';
import type { ApiKeyRole } from '../src/shared/types.ts';

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const tenantName = readArg('--name')?.trim();
const rawRole = (readArg('--role')?.trim().toUpperCase() ?? 'ADMIN') as ApiKeyRole;
const dbPath =
  readArg('--db') ?? process.env['PINGU_DB_PATH'] ?? path.resolve(process.cwd(), 'data', 'pingu.db');

if (!tenantName) {
  console.error('Usage: node scripts/provision-tenant.ts --name "<Org Name>" [--role ADMIN|DEVELOPER|VIEWER] [--db <path>]');
  process.exit(1);
}

const role: ApiKeyRole =
  rawRole === 'ADMIN' || rawRole === 'DEVELOPER' || rawRole === 'VIEWER' ? rawRole : 'ADMIN';

const db = new PinguDatabase(dbPath);
try {
  const provisioned = db.createTenantWithKey({ name: tenantName, role });
  console.log(
    JSON.stringify(
      {
        tenant_id: provisioned.tenant_id,
        name: tenantName,
        role,
        api_key: provisioned.api_key,
        key_id: provisioned.record.id,
        db_path: dbPath,
      },
      null,
      2
    )
  );
} finally {
  db.close();
}
