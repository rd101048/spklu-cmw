# Spec: MFA via Email OTP

Tanggal: 2026-07-30
Status: Draft — menunggu review user

## 1. Latar belakang & tujuan

Audit keamanan (2026-07-30) menemukan bahwa akun ADMIN/SUPERADMIN adalah target
bernilai tinggi: JWT berlaku 7 hari, token WS dikirim lewat query-string URL
(berisiko ke-log), dan tidak ada revocation. Kalau kredensial admin bocor
(password atau token), penyerang langsung dapat kendali penuh sistem
(saldo semua user, parameter mesin charging).

Tujuan: tambahkan lapisan verifikasi kedua (MFA) berbasis kode OTP yang
dikirim ke email, agar kepemilikan password saja tidak cukup untuk login.

**Scope:**
- **Wajib** untuk akun ADMIN dan SUPERADMIN.
- **Opsional** (bisa diaktifkan sendiri) untuk akun USER biasa.
- Metode: OTP 6 digit dikirim ke email terdaftar (bukan TOTP/authenticator app,
  bukan SMS/WhatsApp).
- Ada fitur "ingat perangkat ini" 30 hari supaya tidak perlu OTP di setiap
  login pada device yang sama.

**Di luar scope (tidak dikerjakan di iterasi ini):**
- TOTP/authenticator app, SMS/WhatsApp OTP.
- Recovery codes / backup codes kalau email tidak bisa diakses.
- Password reset flow (masih belum ada di sistem, terpisah dari MFA ini).
- MFA untuk device gateway (ESP32/Raspberry Pi) — itu pakai device_key,
  bukan akun user, tidak relevan di sini.

## 2. Alur (data flow)

### 2.1 Login normal → tanpa MFA / device dikenali

```
POST /api/auth/login {identifier, password}
  → password cocok (bcrypt.compare, existing behavior)
  → cek cookie trusted_device_token:
      - valid & belum expired & cocok user ini → skip OTP, langsung signToken() seperti sekarang
  → response: {token, user}  (SAMA seperti sekarang, tidak ada perubahan)
```

### 2.2 Login → MFA aktif, device belum dikenali

```
POST /api/auth/login {identifier, password}
  → password cocok
  → device tidak dikenali (tidak ada cookie / expired / tidak match)
  → user.mfa_enabled === true
  → generate kode OTP 6 digit acak, hash (bcrypt/sha256+salt), simpan ke
    tabel mfa_challenges (expires_at = now+5menit)
  → kirim email berisi kode (lihat §5 template email)
  → response 202: {mfaRequired: true, challengeId, expiresInSeconds: 300}
  → TIDAK ada JWT yang diterbitkan di titik ini

POST /api/auth/mfa/verify {challengeId, code, rememberDevice: bool}
  → ambil baris mfa_challenges by challengeId
    - tidak ada / sudah consumed / expired → 400 "Kode kedaluwarsa, minta kode baru"
    - percobaan gagal ke-N kali (lihat §4 rate limit) → 429
  → bandingkan code dengan hash tersimpan
    - tidak cocok → increment attempt counter, 401 "Kode salah"
    - cocok → tandai consumed_at = now
  → signToken(user) — SAMA seperti fungsi existing di jwt.js
  → kalau rememberDevice: generate token acak baru, hash, simpan ke
    trusted_devices (expires_at = now+30hari), set cookie HttpOnly+Secure+SameSite=Lax
  → response 200: {token, user}   (bentuk sama dengan login sukses biasa)

POST /api/auth/mfa/resend {challengeId}
  → rate limited (1x per 60 detik per challengeId, lihat §4)
  → generate kode baru, invalidate kode lama, kirim ulang email
```

### 2.3 Login admin yang belum pernah setup MFA

```
POST /api/auth/login {identifier, password}
  → password cocok
  → user.role IN (ADMIN, SUPERADMIN) DAN user.mfa_enabled === false
  → generate & kirim OTP (sama seperti §2.2), TAPI response beda:
  → response 202: {mfaSetupRequired: true, challengeId, expiresInSeconds: 300}

POST /api/auth/mfa/setup-verify {challengeId, code}
  → validasi sama seperti mfa/verify
  → kalau cocok: SET users.mfa_enabled = true, lalu signToken() + response 200
    (device yang baru dipakai setup TIDAK otomatis "diingat" — admin harus
    login ulang normal setelah ini agar trusted-device flow diuji sendiri;
    atau langsung remember, lihat catatan §7 keputusan terbuka)
```

### 2.4 Toggle MFA oleh user biasa (opsional)

```
GET  /api/user/me/mfa-status → {enabled: bool}
POST /api/user/me/mfa/enable → kirim OTP ke email user ini dulu untuk
       konfirmasi kepemilikan email, lalu verify → set mfa_enabled=true
POST /api/user/me/mfa/disable → wajib re-entry password (bukan OTP) untuk
       mematikan, supaya sesi yang dicuri tidak bisa mematikan MFA sendiri
```

## 3. Skema database (tambahan, via schema-delta-5.sql)

```sql
ALTER TABLE users ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0;

CREATE TABLE mfa_challenges (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT NOT NULL,
  purpose       ENUM('LOGIN','SETUP','ENABLE') NOT NULL,
  code_hash     VARCHAR(255) NOT NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at    DATETIME NOT NULL,
  consumed_at   DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_mfa_challenges_user (user_id, expires_at)
);

CREATE TABLE trusted_devices (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT NOT NULL,
  token_hash  VARCHAR(255) NOT NULL,
  user_agent  VARCHAR(255) NULL,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at  DATETIME NOT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_trusted_devices_user (user_id, expires_at)
);
```

Kode OTP dan trusted-device token disimpan **ter-hash** (bukan plaintext) —
konsisten dengan pola password hashing yang sudah ada, supaya kalau DB bocor,
kode/token tidak langsung bisa dipakai.

## 4. Rate limiting & anti-abuse

Menggunakan `express-rate-limit` yang sudah ada di `app.js`, ditambah limiter baru:

| Endpoint | Limit |
|---|---|
| `POST /api/auth/mfa/verify` | 5 percobaan / 10 menit per `challengeId` (disimpan di kolom `attempt_count`, bukan in-memory, supaya konsisten walau PM2 multi-instance) |
| `POST /api/auth/mfa/resend` | 1x / 60 detik per `challengeId` |
| `POST /api/auth/login` | tetap pakai `authLimiter` yang sudah ada (30/15menit) — ini sudah menutup pintu utama brute-force password sebelum OTP dikirim |

Kalau `attempt_count` di sebuah `mfa_challenges` row mencapai 5, row itu
langsung dianggap invalid (harus resend/login ulang), supaya OTP 6 digit
(1 juta kemungkinan) tidak bisa ditebak brute-force dalam window 5 menitnya.

## 5. Pengiriman email

- Provider: SMTP biasa via **Gmail + App Password** (butuh 2FA Google aktif
  di akun pengirim untuk generate App Password).
- Library: `nodemailer` (ditambahkan ke `package.json`).
- Env baru di `.env`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`,
  `SMTP_FROM` (mis. `"CMW Charge <noreply@...>"`).
- `config.js` mengikuti pola fail-fast yang sudah ada: kalau MFA dipakai
  (ada admin dengan `mfa_enabled=1` atau ada endpoint MFA dipanggil) tapi
  `SMTP_*` tidak lengkap di production, log error jelas saat boot
  (tidak sampai crash total sistem kalau MFA belum dipakai user manapun,
  tapi endpoint kirim-OTP akan balas 503 dengan pesan jelas bila SMTP gagal
  connect, bukan diam-diam gagal).
- Template email singkat: subjek "Kode verifikasi CMW Charge", isi kode
  6 digit besar + "Berlaku 5 menit. Jangan bagikan kode ini ke siapa pun."

## 6. Perubahan frontend

- **Layar OTP** (baru, mis. `spklu-frontend/src/pages/AuthMfaPage.tsx` atau
  state tambahan di `AuthPage.tsx`): muncul setelah `login()` mengembalikan
  `mfaRequired`/`mfaSetupRequired`. Input 6 digit, tombol "Kirim ulang kode"
  (disabled dengan countdown 60 detik), checkbox "Ingat perangkat ini
  selama 30 hari".
- **`lib/auth.tsx`**: `login()` perlu berubah tipe return-nya — bisa sukses
  langsung (token) ATAU perlu tahap OTP (`{mfaRequired, challengeId}`).
  Komponen pemanggil (`AuthPage.tsx`) menangani percabangan ini.
- **Halaman profil user** (baru/tambahan): toggle "Verifikasi 2 langkah",
  menampilkan status aktif/nonaktif, tombol aktifkan (memicu alur §2.4)
  dan nonaktifkan (minta password ulang).
- **Admin**: tidak ada UI toggle terpisah — begitu admin login dan
  `mfa_enabled=false`, otomatis diarahkan ke layar setup wajib (§2.3),
  tidak bisa dilewati/ditutup.

## 7. Keputusan (dikonfirmasi user 2026-07-30)

1. **Device setelah setup MFA admin pertama kali langsung dianggap "diingat"
   (30 hari)** — dikonfirmasi ya. Setup wajib (§2.3) otomatis set cookie
   trusted-device seperti alur `mfa/verify` biasa.
2. **Cookie trusted-device**: `HttpOnly` + `Secure`, `SameSite=Lax` untuk
   sekarang; akan direvisit ke `SameSite=None; Secure` kalau frontend/backend
   ternyata beda domain/subdomain setelah migrasi VPS baru selesai —
   dikonfirmasi ok, jadi item follow-up pasca-migrasi, bukan blocker.
3. **SUPERADMIN TIDAK bisa force-reset MFA admin lain** — dikonfirmasi tidak
   perlu endpoint reset. Konsekuensi: kalau seorang admin kehilangan akses
   ke emailnya sendiri (atau SMTP produksi belum/tidak dikonfigurasi),
   satu-satunya jalur pemulihan adalah manual lewat DB. Tidak ada endpoint
   API untuk ini di iterasi ini.

   **KOREKSI (final whole-branch review, 2026-07-30):** versi sebelumnya dari
   item ini menulis prosedurnya sebagai `UPDATE users SET mfa_enabled = 0`
   SAJA. Itu tidak cukup — `mfa_enabled = 0` sendirian adalah persis kondisi
   yang memicu alur setup wajib untuk admin di `auth.js`
   (`isAdmin && !user.mfa_enabled` → `createAndSendChallenge`), yang tetap
   memerlukan SMTP untuk mengirim OTP setup. Sebaliknya, menurunkan `role`
   saja (tanpa menyentuh `mfa_enabled`) juga tidak cukup: begitu `isAdmin`
   jadi false, alur jatuh ke cabang login MFA biasa yang tetap menguji
   `user.mfa_enabled` (masih 1) dan tetap mengirim OTP — kegagalan cuma
   pindah dari cabang setup ke cabang login, bukan hilang. Ini persis kasus
   setiap admin yang **sudah pernah** menyelesaikan setup wajib.

   Prosedur pemulihan yang **benar-benar bekerja** (didokumentasikan penuh di
   `DEPLOY.md` bagian "Troubleshooting — Admin terkunci karena SMTP"):
   turunkan role admin ke USER **dan** nolkan `mfa_enabled` **sekaligus**
   (satu statement), sehingga satu-satunya exit di `auth.js` yang
   mengembalikan token tanpa OTP (`!user.mfa_enabled`, dievaluasi setelah
   `isAdmin` sudah false) benar-benar tercapai; login; perbaiki akar masalah
   (biasanya SMTP); lalu kembalikan role semula — ini otomatis memicu setup
   wajib (OTP) lagi pada login berikutnya karena `mfa_enabled` masih 0,
   sehingga sifat "wajib, tidak bisa dilewati" tetap terjaga:
   ```sql
   UPDATE users SET role='USER', mfa_enabled=0 WHERE email='admin@example.com';  -- login normal, tanpa OTP
   UPDATE users SET role='SUPERADMIN' WHERE email='admin@example.com';  -- kembalikan setelah pulih; memicu setup wajib lagi
   ```

## 8. Testing

- Unit test: generate/verifikasi OTP (hash match, expiry, attempt limit).
- Unit test: trusted-device cookie set/read/expire.
- Integration test manual: alur admin pertama kali (setup wajib), alur
  login admin device baru, alur login admin device sudah diingat
  (harus skip OTP), alur user aktifkan MFA opsional, alur resend OTP
  kena rate limit setelah percobaan ke-2 dalam 60 detik.
- Regression: pastikan `npm test` existing (12 test) tetap hijau — perubahan
  di `auth.js`/`jwt.js` tidak boleh mengubah perilaku login untuk akun
  yang `mfa_enabled=false`.

## 9. Kriteria selesai (exit criteria)

- Admin baru wajib melalui setup OTP sebelum masuk dashboard — tidak bisa dilewati.
- Admin/user dengan MFA aktif, di device baru, tidak bisa dapat JWT tanpa OTP benar.
- Device yang sudah "diingat" tidak diminta OTP lagi selama ≤30 hari sejak verifikasi terakhir.
- OTP tidak bisa ditebak brute-force (habis dalam 5x percobaan/challenge, kedaluwarsa 5 menit).
- Kode OTP & trusted-device token tersimpan ter-hash di DB, bukan plaintext.
- `npm test` tetap hijau, tidak ada regresi ke alur login non-MFA.

## 10. Revisi pasca security review Task 4 (2026-07-30)

Security review pada implementasi `mfaChallenges.js` menemukan dua hal yang
mengubah desain di atas:

1. **`challengeId` bukan angka, tapi token opaque `"<id>.<secret>"`.**
   Desain awal (§2) mengirim `challengeId` numerik ke client. Karena
   `verifyChallenge` menentukan user DARI challenge (belum ada sesi saat OTP
   login), id numerik yang mudah ditebak berarti penyerang bisa menyasar
   challenge milik admin lain: menghabiskan 5 percobaan korban (lockout), dan
   berpeluang 5:1.000.000 mengambil sesi korban. Mitigasi: tambah kolom
   `mfa_challenges.ref_secret_hash`; server mengembalikan `"<id>.<secret>"` dan
   memverifikasi secret sebelum menyentuh baris. Pola ini sama dengan cookie
   trusted-device. Dikonfirmasi user: pakai token acak.

2. **Batas 5 percobaan & single-use harus atomik di DB, bukan check-then-set.**
   Membaca `attempt_count`/`consumed_at` lalu menulis setelah `bcrypt.compare`
   (~100 ms) membuat batas tidak berlaku pada request konkuren — termasuk antar
   instance PM2, yang justru alasan counter disimpan di DB. Mitigasi:
   `UPDATE ... WHERE attempt_count < ?` dan `UPDATE ... SET consumed_at = NOW()
   WHERE consumed_at IS NULL`, dengan `affectedRows` sebagai gerbangnya.
