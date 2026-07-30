-- =============================================
-- Schema delta 5 — MFA via email OTP (wajib admin, opsional user)
-- =============================================
-- OTP & token trusted-device disimpan ter-hash (bcrypt), bukan plaintext.
-- mfa_challenges: satu baris per percobaan kirim OTP (login/setup/enable).
-- trusted_devices: perangkat yang sudah lolos OTP, "diingat" 30 hari.
--
-- AMANDEMEN 2026-07-30 (security review Task 4, putaran ke-2): kolom
-- `ref_secret_hash` ditambahkan di sini (bukan schema-delta-6) karena delta
-- ini belum pernah diterapkan ke production, hanya ke DB dev lokal — jadi
-- mengubahnya di tempat adalah hal yang benar. challengeId sekarang token
-- opaque "<id>.<secret>" (lihat mfa.js: buildChallengeRef/parseChallengeRef),
-- supaya id auto-increment saja tidak cukup utk menebak challenge user lain.

-- Penting I2 (final whole-branch review), REVISI Important 3 (final fix
-- round 2): `ALTER TABLE users ADD COLUMN mfa_enabled` TIDAK punya guard
-- idempoten (MySQL/MariaDB tidak punya `ADD COLUMN IF NOT EXISTS`) — kalau
-- file ini di-re-run pada DB yang sudah punya kolom `mfa_enabled`, statement
-- itu SELALU error. Karena itu, ALTER ini sengaja ditaruh PALING TERAKHIR di
-- file (bukan pertama seperti sebelumnya): kedua CREATE TABLE IF NOT EXISTS
-- di bawah ini idempoten dan aman diulang, jadi kalau file di-re-run pada DB
-- yang sudah punya `users.mfa_enabled` tapi (karena run pertama terhenti di
-- tengah, atau diterapkan manual sebagian) belum punya `mfa_challenges` /
-- `trusted_devices`, urutan ini membuat kedua tabel tsb tetap berhasil
-- dibuat sebelum skrip akhirnya berhenti di ALTER yang non-idempoten —
-- bukan berhenti di baris pertama sebelum sempat menyentuh tabel yang
-- justru masih hilang. MIGRATE-VPS.md meminta operator menerapkan delta
-- ini tanpa selalu yakin run sebelumnya tuntas, jadi re-run yang aman
-- separuh jalan ini penting.

CREATE TABLE IF NOT EXISTS mfa_challenges (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  user_id       INT NOT NULL,
  purpose       ENUM('LOGIN','SETUP','ENABLE') NOT NULL,
  code_hash     VARCHAR(255) NOT NULL,
  ref_secret_hash VARCHAR(255) NOT NULL,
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

-- ALTER non-idempoten ditaruh terakhir dengan sengaja — lihat komentar
-- "Penting I2 / Important 3" di atas kedua CREATE TABLE di atas.
ALTER TABLE users ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0;

-- =============================================
-- Blok pemulihan (Important I2) — HANYA untuk database yang menerima versi
-- file ini SEBELUM amandemen 2026-07-30 di atas (lihat komentar amandemen di
-- awal file). Versi pra-amandemen membuat `mfa_challenges` TANPA kolom
-- `ref_secret_hash`. Karena baris `CREATE TABLE IF NOT EXISTS mfa_challenges`
-- di atas tidak akan mengubah tabel yang sudah ada (IF NOT EXISTS = no-op
-- kalau tabel sudah ada, sekalipun definisinya beda), re-run file ini TIDAK
-- memperbaiki DB yang sudah kadung punya `mfa_challenges` versi lama —
-- setiap insert challenge (login/setup/enable admin) akan gagal di kolom
-- NOT NULL yang tidak ada, dan setiap login admin akan 500.
--
-- Cara cek apakah DB Anda kena kondisi ini:
--   DESCRIBE mfa_challenges;   -- kalau `ref_secret_hash` TIDAK muncul, jalankan blok di bawah.
--
-- Minor: ALTER di bawah ini NOT NULL tanpa DEFAULT — kalau tabel `mfa_challenges`
-- sudah punya baris (challenge lama), setiap baris yang ada akan diisi
-- `ref_secret_hash = ''` (string kosong), yang TIDAK PERNAH bisa cocok dengan
-- secret asli mana pun (loadChallenge di mfaChallenges.js membandingkan via
-- verifySecret/bcrypt) — baris lama jadi permanen tidak bisa dipakai, bukan
-- error, tapi silent-dead. Ini AMAN diabaikan: challenge hidup kedaluwarsa
-- dalam 5 menit, jadi baris lama umumnya sudah basi. Tapi supaya bersih,
-- jalankan `DELETE FROM mfa_challenges;` dulu sebelum ALTER ini (aman —
-- tidak ada state login yang dipertaruhkan, paling buruk user yg sedang di
-- tengah alur OTP harus login ulang), ATAU pastikan blok ini hanya dijalankan
-- pada tabel yang benar-benar tidak punya baris hidup (fresh/kosong).
--
-- Uncomment & jalankan HANYA kalau kondisi di atas terbukti benar:
--
-- DELETE FROM mfa_challenges;
-- ALTER TABLE mfa_challenges ADD COLUMN ref_secret_hash VARCHAR(255) NOT NULL AFTER code_hash;
