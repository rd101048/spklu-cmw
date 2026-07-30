// Logika pure MFA (OTP + trusted-device token) — tanpa akses DB/email,
// supaya bisa diuji langsung seperti billing.js. Orkestrasi yang menyentuh
// DB ada di mfaChallenges.js.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

export const OTP_EXPIRY_MS = 5 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const DEVICE_TRUST_MS = 30 * 24 * 60 * 60 * 1000;

export function generateOtpCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export async function hashSecret(plain) {
  return bcrypt.hash(plain, 10);
}

export async function verifySecret(plain, hash) {
  return bcrypt.compare(plain, hash);
}

export function generateDeviceLookupId() {
  return crypto.randomBytes(16).toString('hex');
}

export function generateDeviceSecret() {
  return crypto.randomBytes(32).toString('hex');
}

export function buildDeviceCookieValue(lookupId, secret) {
  return `${lookupId}.${secret}`;
}

export function parseDeviceCookieValue(value) {
  if (!value || typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { lookupId: parts[0], secret: parts[1] };
}

// challengeId opaque token (keputusan 2026-07-30): "<id>.<secret>", pola sama
// persis dgn cookie trusted-device. Secret disimpan ter-hash di kolom
// ref_secret_hash — bukan bisa ditebak dari id auto-increment saja.
export function generateChallengeSecret() {
  return crypto.randomBytes(32).toString('hex');
}

export function buildChallengeRef(id, secret) {
  return `${id}.${secret}`;
}

export function parseChallengeRef(ref) {
  if (!ref || typeof ref !== 'string') return null;
  const parts = ref.split('.');
  if (parts.length !== 2) return null;
  const [idPart, secret] = parts;
  if (!idPart || !secret) return null;
  if (!/^[1-9]\d*$/.test(idPart)) return null;
  return { id: Number(idPart), secret };
}

export function isExpired(dateLike) {
  return new Date(dateLike).getTime() < Date.now();
}
