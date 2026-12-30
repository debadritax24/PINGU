import { validateChannelProviderConfig } from '../src/adapters/providerConfig.ts';
import { assertProductionEncryptionKey } from '../src/security/cryptoVault.ts';
import type { Channel } from '../src/shared/types.ts';

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const baseUrl = readArg('--url')?.replace(/\/$/, '');
const channels: Channel[] = ['email', 'sms', 'whatsapp'];
let hasFailure = false;

console.log(`PINGU Pre-flight Smoke Check (NODE_ENV=${process.env['NODE_ENV'] ?? 'development'})`);

try {
  assertProductionEncryptionKey();
  console.log('✓ Encryption key configuration valid');
} catch (err) {
  hasFailure = true;
  console.error(`✗ Encryption key check failed: ${err instanceof Error ? err.message : String(err)}`);
}

for (const ch of channels) {
  const res = validateChannelProviderConfig(ch);
  if (res.mode === 'REAL' && !res.valid) {
    hasFailure = true;
    console.error(`✗ Channel ${ch} in REAL mode is misconfigured: ${res.reason}`);
  } else {
    console.log(`✓ Channel ${ch}: mode=${res.mode}, valid=${res.valid}`);
  }
}

if (baseUrl) {
  for (const endpoint of ['/health', '/ready']) {
    try {
      const r = await fetch(`${baseUrl}${endpoint}`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) {
        hasFailure = true;
        console.error(`✗ ${baseUrl}${endpoint} returned HTTP ${r.status}`);
      } else {
        console.log(`✓ ${baseUrl}${endpoint} returned HTTP ${r.status}`);
      }
    } catch (err) {
      hasFailure = true;
      console.error(
        `✗ ${baseUrl}${endpoint} unreachable: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

if (hasFailure) {
  process.exit(1);
}
