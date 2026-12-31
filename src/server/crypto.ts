import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/** Derives an independent key per purpose, so that no two features share one. */
function derive(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'build-killah', purpose, 32));
}

export function safeEqual(a: string, b: string): boolean {
  const hash = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}

export function createVault(appSecret: string) {
  const key = derive(appSecret, 'encryption');
  return {
    /** `context` ties the ciphertext to its row, so values cannot be swapped between rows. */
    encrypt(plain: string, context: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    decrypt(encoded: string, context: string): string {
      const raw = Buffer.from(encoded, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)).setAAD(Buffer.from(context));
      decipher.setAuthTag(raw.subarray(12, 28));
      try {
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
      } catch {
        throw new Error(`Could not decrypt ${context}. Was APP_SECRET changed?`);
      }
    },
  };
}

export type Vault = ReturnType<typeof createVault>;

export function webhookSecret(appSecret: string): string {
  return derive(appSecret, 'webhook').toString('hex');
}

export function verifyWebhook(secret: string, body: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  return safeEqual(signature, 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'));
}

/** Stateless session tokens. Changing the admin credentials or APP_SECRET ends every session. */
export function createSessions(appSecret: string, username: string, password: string) {
  const key = derive(appSecret, `session:${username}:${password}`);
  const sign = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url');
  return {
    issue(ttlMs: number): string {
      const payload = `${Date.now() + ttlMs}.${randomBytes(12).toString('base64url')}`;
      return `${payload}.${sign(payload)}`;
    },
    verify(token: string | undefined): boolean {
      if (!token) return false;
      const cut = token.lastIndexOf('.');
      const payload = token.slice(0, cut);
      return cut > 0 && safeEqual(token.slice(cut + 1), sign(payload)) && Number(payload.split('.')[0]) > Date.now();
    },
  };
}
