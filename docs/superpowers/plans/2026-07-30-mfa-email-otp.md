# MFA via Email OTP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tambahkan verifikasi 2 langkah (OTP 6 digit via email) — wajib untuk ADMIN/SUPERADMIN, opsional untuk USER — dengan fitur "ingat perangkat ini" 30 hari, sesuai `docs/superpowers/specs/2026-07-30-mfa-email-otp-design.md`.

**Architecture:** OTP dan trusted-device token disimpan ter-hash di 2 tabel baru (`mfa_challenges`, `trusted_devices`). Logika inti (generate/hash/verify kode, cookie value) diekstrak ke `src/services/mfa.js` (pure, unit-testable — pola sama seperti `billing.js`). Orkestrasi yang menyentuh DB+email (`createAndSendChallenge`, `verifyChallenge`, `resendChallenge`, trusted-device lookup/issue) diekstrak ke `src/services/mfaChallenges.js` (pola sama seperti `sessionService.js`, lempar `ApiError`) karena dipakai bersama oleh `auth.js` (login) **dan** `user.js` (self-enable) — duplikasi logika verifikasi OTP di 2 file adalah risiko keamanan (fix di satu tempat, lupa di tempat lain).

**Tech Stack:** Express, mysql2, bcryptjs (reuse, jangan tambah lib hash baru), `nodemailer` (baru), `cookie-parser` (baru), React/TS di frontend.

## Global Constraints

- OTP: 6 digit numerik, expired 5 menit, max 5 percobaan per challenge, cooldown resend 60 detik — nilai persis dari spec §3–4.
- Trusted-device: 30 hari (`DEVICE_TRUST_MS`), cookie `HttpOnly` + `Secure` (secure hanya saat `NODE_ENV=production`, supaya tetap bisa dites di localhost http) + `SameSite=Lax`, di-scope `path: '/api/auth'`.
- Kode OTP & token trusted-device disimpan **ter-hash** (bcrypt cost 10), tidak pernah plaintext di DB.
- Admin/SUPERADMIN: `mfa_enabled` wajib, dipaksa setup di login pertama setelah fitur ini aktif — tidak bisa dilewati.
- User biasa: `mfa_enabled` default `false`, opsional, toggle sendiri di halaman profil.
- SUPERADMIN **tidak** bisa reset MFA admin lain (dikonfirmasi user) — pemulihan darurat hanya manual via SQL langsung di server.
- Jangan tambah endpoint `GET /user/me/mfa-status` terpisah — `mfa_enabled` cukup ditambahkan ke response `/user/me` yang sudah ada (YAGNI, satu request lebih sedikit).
- `npm test` (12 test lama) harus tetap hijau — tidak boleh ada regresi ke alur login non-MFA.
- **SMTP tidak boleh fail-fast di production** (keputusan user 2026-07-30): backend
  production yang sedang berjalan tidak boleh menolak boot karena `SMTP_*` kosong.
  Warn-only di `config.js`; kegagalan kirim OTP muncul sebagai 503 dari `mailer.js`.
- **`challengeId` adalah token opaque, BUKAN angka auto-increment** (keputusan user
  2026-07-30, hasil security review Task 4). Formatnya string `"<id>.<secret>"` —
  pola identik dengan cookie trusted-device (`buildDeviceCookieValue`). Alasannya:
  kalau client cukup mengirim `id` numerik, penyerang bisa menebak `challengeId`
  milik admin lain, menghabiskan 5 percobaan OTP korban (lockout) dan berpeluang
  mengambil sesi korban — karena `verifyChallenge` menentukan user DARI challenge,
  bukan dari sesi pemanggil. Implikasi yang berlaku di SEMUA task:
  - Tabel `mfa_challenges` punya kolom `ref_secret_hash` (secret di-hash, bukan plaintext).
  - `createAndSendChallenge`/`resendChallenge` mengembalikan `challengeId` berupa
    string opaque itu, bukan `result.insertId` mentah.
  - `verifyChallenge`/`resendChallenge` memparse ref, cari baris by id, lalu WAJIB
    verifikasi secret terhadap `ref_secret_hash` sebelum melakukan apa pun.
    Ref yang formatnya salah / secret tidak cocok = ditolak seperti challenge invalid,
    dan TIDAK boleh menambah `attempt_count` baris milik orang lain.
  - Tipe di frontend: `challengeId: string` (bukan `number`).

---

## Task 1: Migrasi skema DB

**Files:**
- Create: `spklu-backend/db/schema-delta-5.sql`

**Interfaces:**
- Produces: kolom `users.mfa_enabled`, tabel `mfa_challenges`, tabel `trusted_devices` — dipakai oleh Task 4 & Task 6.

- [ ] **Step 1: Tulis file migrasi**

```sql
-- =============================================
-- Schema delta 5 — MFA via email OTP (wajib admin, opsional user)
-- =============================================
-- OTP & token trusted-device disimpan ter-hash (bcrypt), bukan plaintext.
-- mfa_challenges: satu baris per percobaan kirim OTP (login/setup/enable).
-- trusted_devices: perangkat yang sudah lolos OTP, "diingat" 30 hari.

ALTER TABLE users ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS mfa_challenges (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  user_id       INT NOT NULL,
  purpose       ENUM('LOGIN','SETUP','ENABLE') NOT NULL,
  code_hash     VARCHAR(255) NOT NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at    DATETIME NOT NULL,
  consumed_at   DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_mfa_challenges_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_mfa_challenges_user (user_id, purpose, created_at)
);

CREATE TABLE IF NOT EXISTS trusted_devices (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  user_id      INT NOT NULL,
  lookup_id    VARCHAR(32) NOT NULL UNIQUE,
  token_hash   VARCHAR(255) NOT NULL,
  user_agent   VARCHAR(255) NULL,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   DATETIME NOT NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_trusted_devices_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_trusted_devices_user (user_id, expires_at)
);
```

- [ ] **Step 2: Terapkan ke DB dev lokal**

Run: `mysql -u root spklu_db < spklu-backend/db/schema-delta-5.sql`
Expected: tidak ada error; lalu verifikasi:

Run: `mysql -u root spklu_db -e "DESCRIBE mfa_challenges; DESCRIBE trusted_devices; SHOW COLUMNS FROM users LIKE 'mfa_enabled';"`
Expected: kedua tabel baru tampil dengan kolom sesuai di atas, dan `mfa_enabled` muncul di `users` dengan default `0`.

- [ ] **Step 3: Commit**

```bash
git add spklu-backend/db/schema-delta-5.sql
git commit -m "feat(db): schema MFA email OTP (mfa_challenges, trusted_devices)"
```

---

## Task 2: `src/services/mfa.js` — logika pure (generate/hash/verify) + unit test

**Files:**
- Create: `spklu-backend/src/services/mfa.js`
- Test: `spklu-backend/test/mfa.test.js`

**Interfaces:**
- Produces (dipakai Task 4):
  - `OTP_EXPIRY_MS: number`, `OTP_MAX_ATTEMPTS: number`, `OTP_RESEND_COOLDOWN_MS: number`, `DEVICE_TRUST_MS: number`
  - `generateOtpCode(): string` — 6 digit, zero-padded
  - `hashSecret(plain: string): Promise<string>`
  - `verifySecret(plain: string, hash: string): Promise<boolean>`
  - `generateDeviceLookupId(): string`
  - `generateDeviceSecret(): string`
  - `buildDeviceCookieValue(lookupId: string, secret: string): string`
  - `parseDeviceCookieValue(value: string | undefined): {lookupId: string, secret: string} | null`
  - `isExpired(dateLike: string | Date): boolean`

- [ ] **Step 1: Tulis test (gagal dulu — file belum ada)**

```js
// spklu-backend/test/mfa.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateOtpCode, hashSecret, verifySecret,
  generateDeviceLookupId, generateDeviceSecret,
  buildDeviceCookieValue, parseDeviceCookieValue, isExpired,
  OTP_EXPIRY_MS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, DEVICE_TRUST_MS,
} from '../src/services/mfa.js';

test('generateOtpCode: selalu 6 digit numerik, zero-padded', () => {
  for (let i = 0; i < 50; i++) {
    const code = generateOtpCode();
    assert.match(code, /^\d{6}$/);
  }
});

test('hashSecret/verifySecret: roundtrip cocok, salah tertolak', async () => {
  const hash = await hashSecret('123456');
  assert.equal(await verifySecret('123456', hash), true);
  assert.equal(await verifySecret('654321', hash), false);
});

test('generateDeviceLookupId/generateDeviceSecret: unik & non-kosong', () => {
  const a = generateDeviceLookupId();
  const b = generateDeviceLookupId();
  assert.notEqual(a, b);
  assert.ok(a.length >= 16);
  const s = generateDeviceSecret();
  assert.ok(s.length >= 32);
});

test('buildDeviceCookieValue/parseDeviceCookieValue: roundtrip', () => {
  const value = buildDeviceCookieValue('lookup123', 'secretABC');
  assert.equal(value, 'lookup123.secretABC');
  assert.deepEqual(parseDeviceCookieValue(value), { lookupId: 'lookup123', secret: 'secretABC' });
});

test('parseDeviceCookieValue: format tidak valid -> null', () => {
  assert.equal(parseDeviceCookieValue(undefined), null);
  assert.equal(parseDeviceCookieValue(''), null);
  assert.equal(parseDeviceCookieValue('tanpa-titik'), null);
  assert.equal(parseDeviceCookieValue('terlalu.banyak.titik'), null);
});

test('isExpired: bandingkan ke waktu sekarang', () => {
  assert.equal(isExpired(new Date(Date.now() - 1000)), true);
  assert.equal(isExpired(new Date(Date.now() + 60_000)), false);
});

test('konstanta waktu sesuai spec', () => {
  assert.equal(OTP_EXPIRY_MS, 5 * 60 * 1000);
  assert.equal(OTP_MAX_ATTEMPTS, 5);
  assert.equal(OTP_RESEND_COOLDOWN_MS, 60 * 1000);
  assert.equal(DEVICE_TRUST_MS, 30 * 24 * 60 * 60 * 1000);
});
```

- [ ] **Step 2: Jalankan test, pastikan gagal (module belum ada)**

Run: `cd spklu-backend && npm test`
Expected: FAIL — `Cannot find module '../src/services/mfa.js'`

- [ ] **Step 3: Implementasi `src/services/mfa.js`**

```js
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

export function isExpired(dateLike) {
  return new Date(dateLike).getTime() < Date.now();
}
```

- [ ] **Step 4: Jalankan test, pastikan lolos**

Run: `cd spklu-backend && npm test`
Expected: PASS — semua test di `mfa.test.js` hijau, 12 test lama tetap hijau juga.

- [ ] **Step 5: Commit**

```bash
git add spklu-backend/src/services/mfa.js spklu-backend/test/mfa.test.js
git commit -m "feat: mfa.js — generate/hash/verify OTP & trusted-device token (pure, tested)"
```

---

## Task 3: `src/services/mailer.js` + konfigurasi SMTP

**Files:**
- Create: `spklu-backend/src/services/mailer.js`
- Test: `spklu-backend/test/mailer.test.js`
- Modify: `spklu-backend/src/config.js`
- Modify: `spklu-backend/package.json`

**Interfaces:**
- Consumes: `config.smtp.{host,port,user,pass,from}` (baru, dari `config.js`)
- Produces (dipakai Task 4): `buildOtpEmail(code: string): {subject, text, html}`, `sendOtpEmail(to: string, code: string): Promise<void>`

- [ ] **Step 1: Tambah dependency `nodemailer`**

Run: `cd spklu-backend && npm install nodemailer@^6.9.0`
Expected: `package.json` `dependencies` bertambah `"nodemailer": "^6.9.0"` (versi persis mengikuti resolusi npm).

- [ ] **Step 2: Tambah blok `smtp` ke `config.js`**

Edit `spklu-backend/src/config.js` — tambah field baru ke object `config` (setelah `corsOrigin`, sebelum `maxChannelsPerMachine`):

```js
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'CMW Charge <no-reply@cmwcharge.local>',
  },
```

Lalu tambahkan peringatan **warn-only** (BUKAN fail-fast) untuk SMTP. Letakkan
setelah blok `if (missing.length) { ... process.exit(1); }` yang sudah ada,
masih di dalam `if (process.env.NODE_ENV === 'production') { ... }`:

```js
  // SMTP sengaja TIDAK fail-fast: backend production yang sudah jalan tidak
  // boleh mati hanya karena env MFA belum diisi (deploy bertahap). Kalau
  // kosong, endpoint kirim-OTP yang gagal akan melempar 503 (lihat mailer.js).
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.warn('[config] PERINGATAN: SMTP_HOST/SMTP_USER/SMTP_PASS belum di-set — MFA email OTP tidak akan bisa mengirim kode.');
  }
```

Jangan tambahkan `SMTP_*` ke array `missing` — itu akan membuat
`process.exit(1)` dan mematikan production yang sudah berjalan.

- [ ] **Step 3: Tulis test untuk bagian pure (`buildOtpEmail`)**

```js
// spklu-backend/test/mailer.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOtpEmail } from '../src/services/mailer.js';

test('buildOtpEmail: subjek & isi memuat kode, tidak ada placeholder tersisa', () => {
  const { subject, text, html } = buildOtpEmail('482913');
  assert.equal(subject, 'Kode verifikasi CMW Charge');
  assert.match(text, /482913/);
  assert.match(text, /5 menit/);
  assert.match(html, /482913/);
  assert.doesNotMatch(text, /\$\{|undefined/);
});
```

- [ ] **Step 4: Jalankan test, pastikan gagal (module belum ada)**

Run: `cd spklu-backend && npm test`
Expected: FAIL — `Cannot find module '../src/services/mailer.js'`

- [ ] **Step 5: Implementasi `src/services/mailer.js`**

```js
// Pengiriman OTP via email (Gmail SMTP/nodemailer). Di luar production,
// kalau SMTP_* belum di-set (dev lokal), kode dicetak ke console alih-alih
// dikirim — supaya alur MFA tetap bisa dites tanpa akun email sungguhan.
import nodemailer from 'nodemailer';
import { config } from '../config.js';

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  if (!config.smtp.host || !config.smtp.user || !config.smtp.pass) return null;
  transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: { user: config.smtp.user, pass: config.smtp.pass },
  });
  return transporter;
}

export function buildOtpEmail(code) {
  return {
    subject: 'Kode verifikasi CMW Charge',
    text: `Kode verifikasi Anda: ${code}\n\nBerlaku 5 menit. Jangan bagikan kode ini ke siapa pun.`,
    html: `<p>Kode verifikasi Anda:</p>`
      + `<p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p>`
      + `<p>Berlaku 5 menit. Jangan bagikan kode ini ke siapa pun.</p>`,
  };
}

export async function sendOtpEmail(to, code) {
  const { subject, text, html } = buildOtpEmail(code);
  const t = getTransporter();
  if (!t) {
    if (process.env.NODE_ENV === 'production') {
      const err = new Error('SMTP belum dikonfigurasi — kode OTP tidak bisa dikirim');
      err.status = 503;
      throw err;
    }
    console.warn(`[mailer] SMTP belum di-set (dev) — kode OTP untuk ${to}: ${code}`);
    return;
  }
  await t.sendMail({ from: config.smtp.from, to, subject, text, html });
}
```

- [ ] **Step 6: Jalankan test, pastikan lolos**

Run: `cd spklu-backend && npm test`
Expected: PASS — test `mailer.test.js` hijau.

- [ ] **Step 7: Commit**

```bash
git add spklu-backend/src/services/mailer.js spklu-backend/test/mailer.test.js \
        spklu-backend/src/config.js spklu-backend/package.json spklu-backend/package-lock.json
git commit -m "feat: mailer.js — kirim OTP via SMTP, fallback console-log di dev"
```

---

## Task 4: `src/services/mfaChallenges.js` — orkestrasi DB + email

**Files:**
- Create: `spklu-backend/src/services/mfaChallenges.js`

**Interfaces:**
- Consumes: semua export `mfa.js` (Task 2), `sendOtpEmail` dari `mailer.js` (Task 3), `query` dari `../db.js`
- Produces (dipakai Task 6 & Task 7):
  - `class ApiError extends Error` dengan `.status`
  - `createAndSendChallenge(user, purpose): Promise<{challengeId: string, expiresInSeconds: number}>`
  - `verifyChallenge({challengeId, code, allowedPurposes}): Promise<{user: object, purpose: string}>` — throw `ApiError` kalau invalid/expired/salah/kena limit
  - `resendChallenge(challengeId, allowedPurposes): Promise<{challengeId: string, expiresInSeconds: number}>`
  - `findTrustedDevice(userId, cookieValue): Promise<object | null>`
  - `touchTrustedDevice(deviceId): Promise<void>`
  - `issueTrustedDeviceCookie(res, userId, userAgent): Promise<void>` — set cookie `cmw_device` + insert baris `trusted_devices`

Tidak ada unit test otomatis untuk file ini — semua fungsinya menyentuh DB
(`query`) dan codebase ini belum punya harness mock-DB (`test/*.test.js`
yang ada semua pure-logic, lihat `billing.test.js`). Diverifikasi manual di
Task 6 Step 2 & Task 8 Step 1 lewat `curl` terhadap DB dev yang sungguhan.

- [ ] **Step 1: Implementasi**

> ⚠️ **SNIPPET DI BAWAH SUDAH TIDAK BERLAKU — JANGAN DIPAKAI SEBAGAI ACUAN.**
> Task 4 sudah selesai dan hasil akhirnya BERBEDA dari snippet ini setelah 2
> putaran security review. Yang berlaku adalah kode nyata di
> `spklu-backend/src/services/mfaChallenges.js` + Global Constraints di atas:
> `challengeId` adalah token opaque `"<id>.<secret>"` (BUKAN `result.insertId`),
> gate `attempt_count`/`consumed_at` memakai conditional UPDATE + `affectedRows`
> (BUKAN check-then-set), dan secret ref diverifikasi SEBELUM attempt-gate.
> Snippet ini disimpan hanya sebagai jejak historis.

```js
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
```

- [ ] **Step 2: Commit**

```bash
git add spklu-backend/src/services/mfaChallenges.js
git commit -m "feat: mfaChallenges.js — orkestrasi OTP + trusted-device (dipakai auth & user routes)"
```

---

## Task 5: Wiring `app.js` — cookie-parser + CORS credentials

**Files:**
- Modify: `spklu-backend/package.json`
- Modify: `spklu-backend/src/app.js`

**Interfaces:**
- Produces: `req.cookies` tersedia di semua route handler (dipakai Task 6); browser diizinkan kirim/terima cookie cross-origin dari `config.corsOrigin`.

- [ ] **Step 1: Tambah dependency `cookie-parser`**

Run: `cd spklu-backend && npm install cookie-parser@^1.4.6`

- [ ] **Step 2: Edit `app.js`**

Ubah baris import (tambah 1 baris) dan 2 baris `app.use`:

```js
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
```

```js
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: config.corsOrigin, credentials: true }));
app.use(cookieParser());
app.use(express.json({ limit: '64kb' }));
```

- [ ] **Step 3: Verifikasi manual — server tetap boot normal**

Run: `cd spklu-backend && npm start`
Expected: log `listening :3001 — DB ok (spklu_db)` seperti biasa, tidak ada error import.

Matikan server (Ctrl+C) setelah terverifikasi.

- [ ] **Step 4: Commit**

```bash
git add spklu-backend/package.json spklu-backend/package-lock.json spklu-backend/src/app.js
git commit -m "feat: wiring cookie-parser + CORS credentials untuk trusted-device cookie"
```

---

## Task 6: `auth.js` — login dengan cabang MFA + endpoint verify/resend

**Files:**
- Modify: `spklu-backend/src/routes/auth.js`

**Interfaces:**
- Consumes: `createAndSendChallenge`, `verifyChallenge`, `resendChallenge`, `findTrustedDevice`, `touchTrustedDevice`, `issueTrustedDeviceCookie`, `ApiError` dari `../services/mfaChallenges.js` (Task 4)
- Produces: `POST /api/auth/login` (perilaku baru, response lama tetap sama persis untuk user tanpa MFA), `POST /api/auth/mfa/verify`, `POST /api/auth/mfa/resend`

- [ ] **Step 1: Ganti isi `spklu-backend/src/routes/auth.js`**

```js
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { signToken } from '../auth/jwt.js';
import {
  createAndSendChallenge, verifyChallenge, resendChallenge,
  findTrustedDevice, touchTrustedDevice, issueTrustedDeviceCookie, ApiError,
} from '../services/mfaChallenges.js';

export const authRouter = Router();

// Hash valid dari password acak yang tidak dipakai siapa pun — hanya untuk
// menyamakan waktu respons login saat identifier tidak ditemukan.
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer-not-a-real-password', 10);

const publicUser = (u) => ({
  id: u.id, email: u.email, phone: u.phone, fullName: u.full_name,
  username: u.username, balance: Number(u.balance), role: u.role, status: u.status,
  mfaEnabled: Boolean(u.mfa_enabled),
});

const ADMIN_ROLES = ['ADMIN', 'SUPERADMIN'];

// Registrasi: email/phone + password, tanpa OTP (keputusan arsitektur).
authRouter.post('/register', async (req, res, next) => {
  try {
    const { name, email, phone, password } = req.body || {};
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'name, email, dan password wajib diisi' });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ error: 'Password minimal 8 karakter' });
    }
    const dup = await query('SELECT id FROM users WHERE email = ?', [email]);
    if (dup.length) return res.status(409).json({ error: 'Email sudah terdaftar' });
    if (phone) {
      const dupPhone = await query('SELECT id FROM users WHERE phone = ?', [phone]);
      if (dupPhone.length) return res.status(409).json({ error: 'Nomor HP sudah terdaftar' });
    }

    const hash = await bcrypt.hash(password, 10);
    const username = `${String(email).split('@')[0]}_${Date.now().toString(36)}`.slice(0, 80);
    const result = await query(
      'INSERT INTO users (email, password, full_name, username, phone) VALUES (?,?,?,?,?)',
      [email, hash, name, username, phone || null],
    );
    const [user] = await query('SELECT * FROM users WHERE id = ?', [result.insertId]);
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  } catch (err) { next(err); }
});

// Login dengan email ATAU phone. Cabang MFA (spec 2026-07-30):
// 1. Device dikenali (cookie cmw_device valid) -> lewati OTP, seperti biasa.
// 2. Admin/superadmin belum pernah setup MFA -> wajib setup (mfaSetupRequired).
// 3. mfa_enabled true & device baru -> minta OTP (mfaRequired).
// 4. User biasa tanpa MFA aktif -> login langsung, TIDAK ada perubahan perilaku.
authRouter.post('/login', async (req, res, next) => {
  try {
    const { identifier, email, phone, password } = req.body || {};
    const ident = identifier || email || phone;
    if (!ident || !password) return res.status(400).json({ error: 'identifier & password wajib' });

    const rows = await query('SELECT * FROM users WHERE email = ? OR phone = ?', [ident, ident]);
    const user = rows[0];
    const hash = user?.password || DUMMY_HASH;
    const ok = await bcrypt.compare(password, hash);
    if (!user || !ok) {
      return res.status(401).json({ error: 'Kredensial salah' });
    }
    if (user.status !== 'ACTIVE') return res.status(403).json({ error: 'Akun dinonaktifkan' });

    const trusted = await findTrustedDevice(user.id, req.cookies?.cmw_device);
    if (trusted) {
      await touchTrustedDevice(trusted.id);
      return res.json({ token: signToken(user), user: publicUser(user) });
    }

    const isAdmin = ADMIN_ROLES.includes(user.role);

    if (!user.mfa_enabled) {
      if (isAdmin) {
        const { challengeId, expiresInSeconds } = await createAndSendChallenge(user, 'SETUP');
        return res.status(202).json({ mfaSetupRequired: true, challengeId, expiresInSeconds });
      }
      return res.json({ token: signToken(user), user: publicUser(user) });
    }

    const { challengeId, expiresInSeconds } = await createAndSendChallenge(user, 'LOGIN');
    res.status(202).json({ mfaRequired: true, challengeId, expiresInSeconds });
  } catch (err) { next(err); }
});

// Verifikasi OTP setelah login (purpose LOGIN) atau setup wajib admin (purpose SETUP).
authRouter.post('/mfa/verify', async (req, res, next) => {
  try {
    const { challengeId, code, rememberDevice } = req.body || {};
    const { user, purpose } = await verifyChallenge({
      challengeId, code, allowedPurposes: ['LOGIN', 'SETUP'],
    });

    if (purpose === 'SETUP') {
      await query('UPDATE users SET mfa_enabled = 1 WHERE id = ?', [user.id]);
      user.mfa_enabled = 1;
    }
    if (rememberDevice) {
      await issueTrustedDeviceCookie(res, user.id, req.headers['user-agent']);
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Kirim ulang OTP untuk challenge yang sama (login atau setup).
authRouter.post('/mfa/resend', async (req, res, next) => {
  try {
    const { challengeId } = req.body || {};
    const result = await resendChallenge(challengeId, ['LOGIN', 'SETUP']);
    res.json(result);
  } catch (err) {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});
```

- [ ] **Step 2: Verifikasi manual — regresi login non-MFA**

Run: `cd spklu-backend && npm start` (di terminal terpisah, pastikan DB dev jalan)

Run (di terminal lain, ganti email/password dengan akun USER dev yang sudah ada & `mfa_enabled=0`):
```bash
curl -s -X POST http://localhost:3001/api/auth/login \
  -H "content-type: application/json" \
  -d '{"identifier":"<email_user_dev>","password":"<password_dev>"}'
```
Expected: `{"token":"...","user":{...,"mfaEnabled":false}}` — **sama seperti perilaku sebelum perubahan**, tidak ada `mfaRequired`.

- [ ] **Step 3: Verifikasi manual — alur setup wajib admin**

Siapkan 1 akun ADMIN dev via SQL (atau pakai yang sudah ada), pastikan `mfa_enabled = 0`.

Run:
```bash
curl -s -X POST http://localhost:3001/api/auth/login \
  -H "content-type: application/json" \
  -d '{"identifier":"<email_admin_dev>","password":"<password_dev>"}'
```
Expected: HTTP 202, body `{"mfaSetupRequired":true,"challengeId":"<ref>","expiresInSeconds":300}`. Cek terminal server — karena `SMTP_*` belum di-set di `.env` dev, akan tercetak log `[mailer] SMTP belum di-set (dev) — kode OTP untuk <email>: <6 digit>`. Catat kode itu.

Run (ganti `<ref>` dan `<kode>` dari hasil di atas):
```bash
curl -s -X POST http://localhost:3001/api/auth/mfa/verify \
  -H "content-type: application/json" \
  -d '{"challengeId":"<ref>","code":"<kode>","rememberDevice":true}'
```
Expected: `{"token":"...","user":{...,"mfaEnabled":true}}`, dan header response memuat `Set-Cookie: cmw_device=...`.

Run ulang request login admin yang sama dengan cookie yang baru didapat (`-b "cmw_device=<value_dari_set-cookie>"`):
Expected: login langsung sukses tanpa `mfaRequired` (device sudah diingat).

- [ ] **Step 4: Jalankan regresi unit test**

Run: `cd spklu-backend && npm test`
Expected: semua test (lama + `mfa.test.js` + `mailer.test.js`) tetap hijau — perubahan di `auth.js` tidak disentuh test otomatis (butuh DB), jadi ini memverifikasi tidak ada regresi di modul pure yang lain.

- [ ] **Step 5: Commit**

```bash
git add spklu-backend/src/routes/auth.js
git commit -m "feat: login dengan MFA (device trust, setup wajib admin, verify/resend OTP)"
```

---

## Task 7: `user.js` — self-service enable/disable MFA (opsional, untuk USER)

**Files:**
- Modify: `spklu-backend/src/routes/user.js`

**Interfaces:**
- Consumes: `createAndSendChallenge`, `verifyChallenge`, `ApiError` dari `../services/mfaChallenges.js`
- Produces: `mfa_enabled` ikut di response `GET /user/me` (bukan endpoint terpisah — lihat Global Constraints), `POST /user/me/mfa/enable`, `POST /user/me/mfa/verify-enable`, `POST /user/me/mfa/disable`

- [ ] **Step 1: Tambah `mfa_enabled` ke `GET /me`**

Di `spklu-backend/src/routes/user.js`, ganti query di handler `GET /me` (baris 12-13 saat ini):

```js
userRouter.get('/me', async (req, res, next) => {
  try {
    const [u] = await query(
      'SELECT id, email, phone, full_name, username, balance, role, status, mfa_enabled, created_at FROM users WHERE id = ?',
      [req.user.id],
    );
    if (!u) return res.status(404).json({ error: 'User tidak ditemukan' });
    res.json({ ...u, balance: Number(u.balance), mfa_enabled: Boolean(u.mfa_enabled) });
  } catch (err) { next(err); }
});
```

- [ ] **Step 2: Tambah import & 3 route MFA di akhir file**

Tambah import di baris atas file (setelah `import { paginate } from './helpers.js';`):

```js
import {
  createAndSendChallenge, verifyChallenge, ApiError,
} from '../services/mfaChallenges.js';
```

Tambah 3 route baru di akhir file, sebelum `export`/setelah route `notifications/read` terakhir:

```js
// MFA opsional untuk user biasa: aktifkan butuh konfirmasi kepemilikan email
// via OTP (purpose ENABLE); nonaktifkan butuh re-entry password (bukan OTP),
// supaya sesi yang dicuri tidak bisa mematikan MFA korban.
userRouter.post('/me/mfa/enable', async (req, res, next) => {
  try {
    const [u] = await query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (u.mfa_enabled) return res.status(409).json({ error: 'MFA sudah aktif' });
    const { challengeId, expiresInSeconds } = await createAndSendChallenge(u, 'ENABLE');
    res.json({ challengeId, expiresInSeconds });
  } catch (err) {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

userRouter.post('/me/mfa/verify-enable', async (req, res, next) => {
  try {
    const { challengeId, code } = req.body || {};
    const { user, purpose } = await verifyChallenge({
      challengeId, code, allowedPurposes: ['ENABLE'],
    });
    if (user.id !== req.user.id) return res.status(403).json({ error: 'Challenge bukan milik akun ini' });
    if (purpose !== 'ENABLE') return res.status(400).json({ error: 'Challenge tidak valid untuk aksi ini' });
    await query('UPDATE users SET mfa_enabled = 1 WHERE id = ?', [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

userRouter.post('/me/mfa/disable', async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: 'Password wajib untuk menonaktifkan MFA' });
    const [u] = await query('SELECT password FROM users WHERE id = ?', [req.user.id]);
    if (!u || !(await bcrypt.compare(password, u.password))) {
      return res.status(401).json({ error: 'Password salah' });
    }
    await query('UPDATE users SET mfa_enabled = 0 WHERE id = ?', [req.user.id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});
```

- [ ] **Step 2: Verifikasi manual**

Run server (`npm start`), lalu (ganti `<token>` dengan JWT hasil login USER dev):

```bash
curl -s -X POST http://localhost:3001/api/user/me/mfa/enable \
  -H "authorization: Bearer <token>"
```
Expected: `{"challengeId":"<ref>","expiresInSeconds":300}`, kode tercetak di log server (dev, SMTP belum diset).

```bash
curl -s -X POST http://localhost:3001/api/user/me/mfa/verify-enable \
  -H "authorization: Bearer <token>" -H "content-type: application/json" \
  -d '{"challengeId":"<ref>","code":"<kode>"}'
```
Expected: `{"ok":true}`.

```bash
curl -s http://localhost:3001/api/user/me -H "authorization: Bearer <token>"
```
Expected: field `mfa_enabled: true`.

```bash
curl -s -X POST http://localhost:3001/api/user/me/mfa/disable \
  -H "authorization: Bearer <token>" -H "content-type: application/json" \
  -d '{"password":"<password_dev>"}'
```
Expected: `{"ok":true}`; `GET /user/me` setelahnya menunjukkan `mfa_enabled: false` lagi.

- [ ] **Step 3: Jalankan regresi**

Run: `cd spklu-backend && npm test`
Expected: semua test tetap hijau.

- [ ] **Step 4: Commit**

```bash
git add spklu-backend/src/routes/user.js
git commit -m "feat: self-service enable/disable MFA untuk user biasa"
```

---

## Task 8: Frontend — tipe, `api.ts` credentials, `auth.tsx` alur MFA

**Files:**
- Modify: `spklu-frontend/src/lib/types.ts`
- Modify: `spklu-frontend/src/lib/api.ts`
- Modify: `spklu-frontend/src/lib/auth.tsx`

**Interfaces:**
- Produces (dipakai Task 9 & 10):
  - `User.mfaEnabled: boolean` (baru)
  - `type LoginResult = { status: 'ok'; user: User } | { status: 'mfaRequired' | 'mfaSetupRequired'; challengeId: string; expiresInSeconds: number }`
  - `useAuth().login(identifier, password): Promise<LoginResult>` — **ganti tipe return**, dulu `Promise<User>`
  - `useAuth().verifyMfa(challengeId: string, code: string, rememberDevice: boolean): Promise<User>`
  - `useAuth().resendMfa(challengeId: string): Promise<{challengeId: string; expiresInSeconds: number}>`

- [ ] **Step 1: `types.ts` — tambah field & tipe baru**

Edit `spklu-frontend/src/lib/types.ts`, ubah `interface User` (tambah 1 field):

```ts
export interface User {
  id: number;
  email: string;
  phone: string | null;
  fullName?: string;
  full_name?: string;
  balance: number;
  role: 'USER' | 'ADMIN' | 'SUPERADMIN';
  status: string;
  mfaEnabled: boolean;
}

export type LoginResult =
  | { status: 'ok'; user: User }
  | { status: 'mfaRequired' | 'mfaSetupRequired'; challengeId: string; expiresInSeconds: number };
```

- [ ] **Step 2: `api.ts` — kirim cookie cross-request**

Edit `spklu-frontend/src/lib/api.ts`, tambah `credentials: 'include'` di `fetch()` (di dalam fungsi `request`):

```ts
  const res = await fetch(BASE + path, {
    method,
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      ...(tokenStore.get() ? { authorization: `Bearer ${tokenStore.get()}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
```

- [ ] **Step 3: `auth.tsx` — ganti `login()`, tambah `verifyMfa`/`resendMfa`**

Ganti seluruh isi `spklu-frontend/src/lib/auth.tsx`:

```tsx
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, tokenStore } from './api';
import { clientSocket } from './ws';
import type { User, LoginResult } from './types';

interface AuthState {
  user: User | null;
  loading: boolean;
  login: (identifier: string, password: string) => Promise<LoginResult>;
  register: (data: { name: string; email: string; phone?: string; password: string }) => Promise<User>;
  verifyMfa: (challengeId: string, code: string, rememberDevice: boolean) => Promise<User>;
  resendMfa: (challengeId: string) => Promise<{ challengeId: string; expiresInSeconds: number }>;
  logout: () => void;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState>(null!);
export const useAuth = () => useContext(AuthContext);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    if (!tokenStore.get()) { setUser(null); return; }
    try {
      const me = await api.get<User & { full_name: string; mfa_enabled: boolean }>('/user/me');
      setUser({ ...me, fullName: me.full_name, mfaEnabled: Boolean(me.mfa_enabled) });
    } catch {
      tokenStore.clear();
      setUser(null);
    }
  };

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, []);

  const applySession = (res: { token: string; user: User }) => {
    tokenStore.set(res.token);
    clientSocket.reset();
    setUser(res.user);
    return res.user;
  };

  const login = async (identifier: string, password: string): Promise<LoginResult> => {
    const res = await api.post<
      { token: string; user: User }
      | { mfaRequired: true; challengeId: string; expiresInSeconds: number }
      | { mfaSetupRequired: true; challengeId: string; expiresInSeconds: number }
    >('/auth/login', { identifier, password });
    if ('mfaRequired' in res) return { status: 'mfaRequired', challengeId: res.challengeId, expiresInSeconds: res.expiresInSeconds };
    if ('mfaSetupRequired' in res) return { status: 'mfaSetupRequired', challengeId: res.challengeId, expiresInSeconds: res.expiresInSeconds };
    return { status: 'ok', user: applySession(res) };
  };

  const verifyMfa = async (challengeId: string, code: string, rememberDevice: boolean) => {
    const res = await api.post<{ token: string; user: User }>('/auth/mfa/verify', { challengeId, code, rememberDevice });
    return applySession(res);
  };

  const resendMfa = (challengeId: string) =>
    api.post<{ challengeId: string; expiresInSeconds: number }>('/auth/mfa/resend', { challengeId });

  const register = async (data: { name: string; email: string; phone?: string; password: string }) => {
    const res = await api.post<{ token: string; user: User }>('/auth/register', data);
    return applySession(res);
  };

  const logout = () => {
    tokenStore.clear();
    clientSocket.reset();
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, verifyMfa, resendMfa, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}
```

- [ ] **Step 4: Verifikasi tipe (tidak ada test otomatis frontend di repo ini)**

Run: `cd spklu-frontend && npx tsc --noEmit`
Expected: tidak ada error tipe baru terkait `auth.tsx`/`types.ts`/`api.ts` (error di `AuthPage.tsx` soal `login()` yang tipenya berubah itu **wajar** — akan diperbaiki di Task 9).

- [ ] **Step 5: Commit**

```bash
git add spklu-frontend/src/lib/types.ts spklu-frontend/src/lib/api.ts spklu-frontend/src/lib/auth.tsx
git commit -m "feat(frontend): lib auth mendukung alur MFA (login/verifyMfa/resendMfa)"
```

---

## Task 9: Frontend — `AuthPage.tsx` layar OTP

**Files:**
- Modify: `spklu-frontend/src/pages/AuthPage.tsx`

**Interfaces:**
- Consumes: `useAuth().login/verifyMfa/resendMfa` (Task 8)

- [ ] **Step 1: Tambah state MFA & ubah `submit()`**

Di `spklu-frontend/src/pages/AuthPage.tsx`, tambah import `useAuth` sudah ada — tambah destructure `verifyMfa, resendMfa`. Ubah bagian state (setelah baris `const [pending, setPending] = useState<PendingRegister | null>(null);`):

```tsx
  const [mfa, setMfa] = useState<{ challengeId: string; setup: boolean; expiresAt: number } | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [remember, setRemember] = useState(true);
  const [resendCooldown, setResendCooldown] = useState(0);
```

Ganti destructure di baris atas komponen:

```tsx
  const { login, register, verifyMfa, resendMfa } = useAuth();
```

Ganti isi `submit` untuk mode `'login'` (blok `if (mode === 'login') { ... }`):

```tsx
    if (mode === 'login') {
      setBusy(true);
      try {
        const result = await login(String(f.get('identifier')), String(f.get('password')));
        if (result.status === 'ok') {
          navigate('/', { replace: true });
        } else {
          setMfa({ challengeId: result.challengeId, setup: result.status === 'mfaSetupRequired', expiresAt: Date.now() + result.expiresInSeconds * 1000 });
          setResendCooldown(60);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Terjadi kesalahan');
      } finally {
        setBusy(false);
      }
      return;
    }
```

- [ ] **Step 2: Tambah handler verifikasi OTP & resend + countdown**

Tambah fungsi baru setelah `confirmRegister`:

```tsx
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setTimeout(() => setResendCooldown((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendCooldown]);

  const submitOtp = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!mfa) return;
    setError(''); setBusy(true);
    try {
      await verifyMfa(mfa.challengeId, otpCode, remember);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kode salah');
    } finally {
      setBusy(false);
    }
  };

  const handleResend = async () => {
    if (!mfa || resendCooldown > 0) return;
    setError('');
    try {
      const r = await resendMfa(mfa.challengeId);
      setMfa({ ...mfa, challengeId: r.challengeId, expiresAt: Date.now() + r.expiresInSeconds * 1000 });
      setResendCooldown(60);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengirim ulang');
    }
  };
```

Tambah import `useEffect` di baris import teratas file:

```tsx
import { useState, useEffect, type FormEvent } from 'react';
```

- [ ] **Step 3: Tambah `import { Button, Field } from '../components/ui';` sudah ada — render layar OTP**

Ubah bagian JSX: bungkus card login/daftar yang sudah ada dengan percabangan `mfa`. Cari blok:

```tsx
        <div className="rounded-card bg-white/85 p-7 shadow-raise backdrop-blur-xl">
          {/* Tab login/daftar dengan garis arus sebagai indikator */}
```

Ganti pembuka `<div className="rounded-card ...">` sampai penutup `</div>` sebelum `<p className="mt-6 text-center...">` menjadi (percabangan `mfa ? (...) : (...)`):

```tsx
        <div className="rounded-card bg-white/85 p-7 shadow-raise backdrop-blur-xl">
          {mfa ? (
            <>
              <h2 className="mb-1 font-display text-[17px] font-bold">
                {mfa.setup ? 'Aktifkan verifikasi 2 langkah' : 'Masukkan kode verifikasi'}
              </h2>
              <p className="mb-5 text-sm text-ink-400">
                {mfa.setup
                  ? 'Akun admin wajib pakai verifikasi 2 langkah. Kami sudah kirim kode ke email Anda.'
                  : 'Kode 6 digit sudah dikirim ke email Anda.'}
              </p>
              <form onSubmit={submitOtp} className="flex flex-col gap-4">
                <Field
                  label="Kode OTP" name="otp" required autoComplete="one-time-code"
                  inputMode="numeric" minLength={6} maxLength={6} placeholder="123456"
                  value={otpCode} onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                />
                <label className="flex items-center gap-2 text-[13px] font-medium text-ink-600">
                  <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                  Ingat perangkat ini selama 30 hari
                </label>
                {error && (
                  <p className="rounded-control bg-danger-50 px-4 py-3 text-[13px] font-semibold text-danger-700" role="alert">
                    {error}
                  </p>
                )}
                <Button type="submit" variant="energy" loading={busy} className="shine w-full" disabled={otpCode.length !== 6}>
                  Verifikasi
                </Button>
                <button
                  type="button" onClick={handleResend} disabled={resendCooldown > 0}
                  className="cursor-pointer text-center text-[13px] font-semibold text-cmw-700 disabled:cursor-not-allowed disabled:text-ink-300"
                >
                  {resendCooldown > 0 ? `Kirim ulang kode (${resendCooldown}s)` : 'Kirim ulang kode'}
                </button>
              </form>
            </>
          ) : (
          <>
          {/* Tab login/daftar dengan garis arus sebagai indikator */}
```

Lalu di akhir blok yang sebelumnya (tepat sebelum `</div>` penutup card, yaitu setelah `</form>` terakhir dari mode login/register), tutup percabangan dengan `</>)}`:

```tsx
          </form>
          </>
          )}
        </div>
```

- [ ] **Step 4: Cek `Field` menerima prop `value`/`onChange` controlled**

Baca `spklu-frontend/src/components/ui.tsx` bagian `Field` — kalau propnya belum meneruskan `value`/`onChange` ke elemen `<input>` (kemungkinan besar sudah, karena spread props umum di komponen field), jalankan:

Run: `cd spklu-frontend && npx tsc --noEmit`
Expected: tidak ada error tipe di `AuthPage.tsx`. Kalau error "Property 'value' does not exist" pada `Field`, buka `components/ui.tsx`, cari definisi `FieldProps`, dan pastikan ia meng-extend `React.InputHTMLAttributes<HTMLInputElement>` (kemungkinan besar sudah — komponen lain di codebase ini seperti `Wallet.tsx` pakai `Field` tanpa masalah tipe untuk atribut HTML standar). Kalau memang belum, tambah `value` & `onChange` ke union prop yang diteruskan ke `<input {...rest} />`.

- [ ] **Step 5: Verifikasi manual di browser**

Run dev server backend (`cd spklu-backend && npm start`) dan frontend (`cd spklu-frontend && npm run dev`), buka `http://localhost:5173/auth`.

- Login pakai akun ADMIN dev yang `mfa_enabled=0` → harus muncul layar "Aktifkan verifikasi 2 langkah". Ambil kode dari log server (SMTP belum diset di dev), masukkan → berhasil masuk ke `/`.
- Logout, login ulang dengan akun admin yang sama, dari browser yang sama → **tidak** diminta OTP lagi (device diingat).
- Buka private/incognito window (device baru), login dengan akun admin yang sama → diminta OTP lagi (`mfaRequired`, bukan `mfaSetupRequired` karena sudah pernah setup).
- Klik "Kirim ulang kode" sebelum 60 detik → tombol disabled dengan countdown.

- [ ] **Step 6: Commit**

```bash
git add spklu-frontend/src/pages/AuthPage.tsx
git commit -m "feat(frontend): layar OTP di AuthPage — login MFA, setup wajib admin, resend"
```

---

## Task 10: Frontend — `Profile.tsx` toggle MFA untuk user biasa

**Files:**
- Modify: `spklu-frontend/src/pages/user/Profile.tsx`

**Interfaces:**
- Consumes: `user.mfaEnabled` dari `useAuth()`, `api.post('/user/me/mfa/enable'|'verify-enable'|'disable', ...)`

- [ ] **Step 1: Tambah state & handler MFA**

Di `spklu-frontend/src/pages/user/Profile.tsx`, tambah import `Modal` (sudah ada `ConfirmDialog` dari `../../components/overlay` — tambahkan `Modal` ke import yang sama):

```tsx
import { Modal, ConfirmDialog } from '../../components/overlay';
```

Tambah state setelah `const [logoutConfirm, setLogoutConfirm] = useState(false);`:

```tsx
  const [mfaChallengeId, setMfaChallengeId] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [disablePw, setDisablePw] = useState('');
  const [disableOpen, setDisableOpen] = useState(false);
  const [mfaBusy, setMfaBusy] = useState(false);
```

Tambah handler setelah `changePassword`:

```tsx
  const startEnableMfa = async () => {
    setMsg(null); setMfaBusy(true);
    try {
      const r = await api.post<{ challengeId: string }>('/user/me/mfa/enable');
      setMfaChallengeId(r.challengeId);
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Gagal memulai aktivasi' });
    } finally { setMfaBusy(false); }
  };

  const confirmEnableMfa = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!mfaChallengeId) return;
    setMfaBusy(true);
    try {
      await api.post('/user/me/mfa/verify-enable', { challengeId: mfaChallengeId, code: otpCode });
      setMfaChallengeId(null); setOtpCode('');
      await refresh();
      setMsg({ kind: 'ok', text: 'Verifikasi 2 langkah aktif.' });
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Kode salah' });
    } finally { setMfaBusy(false); }
  };

  const confirmDisableMfa = async () => {
    setMfaBusy(true);
    try {
      await api.post('/user/me/mfa/disable', { password: disablePw });
      setDisableOpen(false); setDisablePw('');
      await refresh();
      setMsg({ kind: 'ok', text: 'Verifikasi 2 langkah dinonaktifkan.' });
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Password salah' });
    } finally { setMfaBusy(false); }
  };
```

- [ ] **Step 2: Tambah UI Card + 2 Modal**

Tambah `Card` baru di JSX, setelah Card "Ubah password" (`</Card>` yang kedua) dan sebelum tombol `Keluar`:

```tsx
      <Card className="rise-in" style={{ animationDelay: '150ms' }}>
        <h2 className="mb-1 font-display text-[15px] font-bold">Verifikasi 2 langkah</h2>
        <p className="mb-4 text-sm text-ink-400">
          {user?.mfaEnabled
            ? 'Aktif — setiap login dari perangkat baru akan diminta kode dari email Anda.'
            : 'Belum aktif — aktifkan untuk lapisan keamanan tambahan saat login.'}
        </p>
        {user?.mfaEnabled ? (
          <Button variant="danger" onClick={() => setDisableOpen(true)}>Nonaktifkan</Button>
        ) : (
          <Button onClick={startEnableMfa} loading={mfaBusy}>Aktifkan verifikasi 2 langkah</Button>
        )}
      </Card>
```

Tambah 2 `Modal` sebelum `</div>` penutup komponen paling akhir (sejajar dengan `<ConfirmDialog ... />` yang sudah ada):

```tsx
      <Modal open={mfaChallengeId !== null} onClose={() => setMfaChallengeId(null)} title="Masukkan kode verifikasi">
        <p className="mb-4 text-sm text-ink-600">Kode 6 digit sudah dikirim ke <b>{user?.email}</b>.</p>
        <form onSubmit={confirmEnableMfa} className="flex flex-col gap-4">
          <Field
            label="Kode OTP" name="otp" required inputMode="numeric" minLength={6} maxLength={6}
            value={otpCode} onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          <Button type="submit" loading={mfaBusy} disabled={otpCode.length !== 6}>Verifikasi & aktifkan</Button>
        </form>
      </Modal>

      <Modal open={disableOpen} onClose={() => setDisableOpen(false)} title="Nonaktifkan verifikasi 2 langkah">
        <p className="mb-4 text-sm text-ink-600">Masukkan password Anda untuk konfirmasi.</p>
        <div className="flex flex-col gap-4">
          <Field
            label="Password" name="pw" type="password" required autoComplete="current-password"
            value={disablePw} onChange={(e) => setDisablePw(e.target.value)}
          />
          <Button variant="danger" loading={mfaBusy} disabled={!disablePw} onClick={confirmDisableMfa}>
            Nonaktifkan
          </Button>
        </div>
      </Modal>
```

Tambah import `Field` sudah ada di baris atas file (`Button, Card, Field` sudah diimpor dari `'../../components/ui'` — cek baris 5, sudah cukup, tidak perlu ubah).

- [ ] **Step 3: Verifikasi tipe**

Run: `cd spklu-frontend && npx tsc --noEmit`
Expected: tidak ada error tipe baru.

- [ ] **Step 4: Verifikasi manual di browser**

Login sebagai USER biasa → buka halaman Profil → klik "Aktifkan verifikasi 2 langkah" → ambil kode dari log server dev → masukkan di modal → status berubah jadi "Aktif". Klik "Nonaktifkan" → masukkan password salah (harus gagal, pesan error tampil) → masukkan password benar → status kembali "Belum aktif".

- [ ] **Step 5: Commit**

```bash
git add spklu-frontend/src/pages/user/Profile.tsx
git commit -m "feat(frontend): toggle aktifkan/nonaktifkan MFA di halaman profil user"
```

---

## Task 11: Regresi penuh & verifikasi akhir

**Files:** tidak ada file baru — verifikasi menyeluruh sebelum menutup fitur.

- [ ] **Step 1: Jalankan seluruh unit test backend**

Run: `cd spklu-backend && npm test`
Expected: semua test PASS (12 test lama + test `mfa.test.js` + `mailer.test.js` baru), 0 failing.

- [ ] **Step 2: Jalankan type-check frontend penuh**

Run: `cd spklu-frontend && npx tsc --noEmit`
Expected: 0 error.

- [ ] **Step 3: Ulangi skenario manual end-to-end sekali lagi berurutan (checklist)**

Dengan backend (`npm start`, `.env` dev **tanpa** `SMTP_*` — pakai fallback console-log) dan frontend (`npm run dev`) jalan bersamaan:

1. Register user baru → langsung masuk (tidak ada MFA, seperti sebelumnya).
2. Login user itu lagi → langsung masuk (mfa_enabled masih false, tidak berubah perilaku).
3. Login sebagai admin dev pertama kali → `mfaSetupRequired` → verifikasi kode dari log → masuk, `mfa_enabled` jadi true.
4. Login admin lagi dari browser sama → langsung masuk (device diingat).
5. Login admin dari incognito window → diminta OTP (`mfaRequired`, bukan setup lagi).
6. Di halaman Profil user biasa → aktifkan MFA sendiri → verifikasi → status aktif → nonaktifkan dengan password → status nonaktif lagi.
7. Coba masukkan kode OTP salah 5 kali berturut-turut pada satu challenge → percobaan ke-6 harus ditolak dengan pesan "Terlalu banyak percobaan" (429), meski kode yang dimasukkan kebetulan benar.

Expected: semua 7 skenario berjalan sesuai deskripsi, tanpa error tak tertangani di console browser atau log server.

- [ ] **Step 4: Update `.env.example` / `.env.production.example` (kalau ada) dengan placeholder SMTP baru**

Run: cari file contoh env yang ada:
```bash
cd "C:\Users\TECH ASIA\CMW-Charger" && find spklu-backend -maxdepth 1 -iname ".env*example*"
```
Untuk tiap file yang ditemukan, tambahkan baris berikut (dengan `Edit`, bukan overwrite total):
```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=akun-pengirim@gmail.com
SMTP_PASS=GANTI_DENGAN_APP_PASSWORD_GMAIL
SMTP_FROM=CMW Charge <akun-pengirim@gmail.com>
```

- [ ] **Step 5: Commit akhir**

```bash
git add -A
git commit -m "chore: tambah placeholder SMTP ke .env.example untuk fitur MFA"
```
