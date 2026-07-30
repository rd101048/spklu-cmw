// Orkestrasi MFA yang menyentuh DB + email — dipakai bersama oleh auth.js
// (login) dan user.js (self-enable), supaya logika verifikasi OTP tidak
// terduplikasi di 2 file (risiko: fix keamanan di satu tempat, lupa di lain).
import { query } from '../db.js';
import { sendOtpEmail } from './mailer.js';
import {
  generateOtpCode, hashSecret, verifySecret, isExpired,
  generateDeviceLookupId, generateDeviceSecret, buildDeviceCookieValue, parseDeviceCookieValue,
  OTP_EXPIRY_MS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, DEVICE_TRUST_MS,
} from './mfa.js';

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function createAndSendChallenge(user, purpose) {
  const code = generateOtpCode();
  const hash = await hashSecret(code);
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);
  const result = await query(
    'INSERT INTO mfa_challenges (user_id, purpose, code_hash, expires_at) VALUES (?,?,?,?)',
    [user.id, purpose, hash, expiresAt],
  );
  await sendOtpEmail(user.email, code);
  return { challengeId: result.insertId, expiresInSeconds: OTP_EXPIRY_MS / 1000 };
}

export async function verifyChallenge({ challengeId, code, allowedPurposes }) {
  if (!challengeId || !code) throw new ApiError(400, 'challengeId & code wajib');
  const placeholders = allowedPurposes.map(() => '?').join(',');
  const [challenge] = await query(
    `SELECT * FROM mfa_challenges WHERE id = ? AND purpose IN (${placeholders})`,
    [challengeId, ...allowedPurposes],
  );
  if (!challenge || challenge.consumed_at) {
    throw new ApiError(400, 'Kode kedaluwarsa, minta kode baru');
  }
  if (isExpired(challenge.expires_at)) {
    throw new ApiError(400, 'Kode kedaluwarsa, minta kode baru');
  }
  if (challenge.attempt_count >= OTP_MAX_ATTEMPTS) {
    throw new ApiError(429, 'Terlalu banyak percobaan, minta kode baru');
  }

  const ok = await verifySecret(String(code), challenge.code_hash);
  if (!ok) {
    await query('UPDATE mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = ?', [challenge.id]);
    throw new ApiError(401, 'Kode salah');
  }
  await query('UPDATE mfa_challenges SET consumed_at = NOW() WHERE id = ?', [challenge.id]);

  const [user] = await query('SELECT * FROM users WHERE id = ?', [challenge.user_id]);
  if (!user || user.status !== 'ACTIVE') throw new ApiError(403, 'Akun tidak aktif');

  return { user, purpose: challenge.purpose };
}

export async function resendChallenge(challengeId, allowedPurposes) {
  if (!challengeId) throw new ApiError(400, 'challengeId wajib');
  const placeholders = allowedPurposes.map(() => '?').join(',');
  const [challenge] = await query(
    `SELECT * FROM mfa_challenges WHERE id = ? AND purpose IN (${placeholders})`,
    [challengeId, ...allowedPurposes],
  );
  if (!challenge || challenge.consumed_at) {
    throw new ApiError(400, 'Sesi verifikasi tidak valid, silakan ulangi dari awal');
  }
  if (Date.now() - new Date(challenge.created_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
    throw new ApiError(429, 'Tunggu sebentar sebelum minta kode baru');
  }
  const [user] = await query('SELECT * FROM users WHERE id = ?', [challenge.user_id]);
  if (!user) throw new ApiError(404, 'User tidak ditemukan');

  await query('UPDATE mfa_challenges SET consumed_at = NOW() WHERE id = ?', [challenge.id]);
  return createAndSendChallenge(user, challenge.purpose);
}

export async function findTrustedDevice(userId, cookieValue) {
  const parsed = parseDeviceCookieValue(cookieValue);
  if (!parsed) return null;
  const [device] = await query(
    'SELECT * FROM trusted_devices WHERE user_id = ? AND lookup_id = ? AND expires_at > NOW()',
    [userId, parsed.lookupId],
  );
  if (!device) return null;
  const ok = await verifySecret(parsed.secret, device.token_hash);
  return ok ? device : null;
}

export async function touchTrustedDevice(deviceId) {
  await query('UPDATE trusted_devices SET last_seen_at = NOW() WHERE id = ?', [deviceId]);
}

export async function issueTrustedDeviceCookie(res, userId, userAgent) {
  const lookupId = generateDeviceLookupId();
  const secret = generateDeviceSecret();
  const hash = await hashSecret(secret);
  const expiresAt = new Date(Date.now() + DEVICE_TRUST_MS);
  await query(
    'INSERT INTO trusted_devices (user_id, lookup_id, token_hash, user_agent, expires_at) VALUES (?,?,?,?,?)',
    [userId, lookupId, hash, userAgent || null, expiresAt],
  );
  res.cookie('cmw_device', buildDeviceCookieValue(lookupId, secret), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: DEVICE_TRUST_MS,
    path: '/api/auth',
  });
}
