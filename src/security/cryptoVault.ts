import crypto from 'node:crypto';

const DEV_FALLBACK_KEY = 'pingu-dev-vault-key-change-in-production';

export function assertProductionEncryptionKey(): string {
  const raw = process.env['PINGU_ENCRYPTION_KEY']?.trim();
  if (process.env['NODE_ENV'] === 'production') {
    if (!raw || raw === DEV_FALLBACK_KEY || raw.length < 16) {
      throw new Error(
        'PINGU_ENCRYPTION_KEY must be set to a strong secret (>= 16 chars) in production'
      );
    }
  }
  return raw || DEV_FALLBACK_KEY;
}

function deriveKey(): Buffer {
  const raw = assertProductionEncryptionKey();
  return crypto.createHash('sha256').update(raw).digest();
}

export function encryptSecretJson(payload: Record<string, string>): string {
  const iv = crypto.randomBytes(12);
  const key = deriveKey();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSecretJson(token: string): Record<string, string> {
  const parts = token.split('.');
  const [ivB64, tagB64, dataB64] = parts;
  if (parts.length !== 3 || !ivB64 || !tagB64 || !dataB64) {
    throw new Error('Malformed encrypted credential payload');
  }
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const key = deriveKey();

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as Record<string, string>;
}
