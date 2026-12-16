import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

/**
 * 平台模型路由 API Key 加密（AES-256-GCM）。
 * 主密钥优先取环境变量 CES_AI_ENC_KEY，其次 JWT_SECRET，本地开发最后兜底固定串。
 * 密文格式：enc:v1:<iv hex>:<tag hex>:<cipher hex>；GET 接口永远只回掩码。
 */
function masterKey(): Buffer {
  const raw =
    process.env.CES_AI_ENC_KEY ||
    process.env.JWT_SECRET ||
    'ces-ai-local-dev-key-change-me';
  return createHash('sha256').update(String(raw)).digest();
}

export function encryptSecret(plain: string): string {
  const s = String(plain || '');
  if (!s) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  const enc = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptSecret(enc: string | null | undefined): string {
  const raw = String(enc || '');
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') return '';
  try {
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const data = Buffer.from(parts[4], 'hex');
    const decipher = createDecipheriv('aes-256-gcm', masterKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function maskKey(value: string | null | undefined): string {
  const s = String(value || '');
  if (!s) return '';
  return s.length > 8 ? `${s.slice(0, 4)}****${s.slice(-4)}` : '****';
}
