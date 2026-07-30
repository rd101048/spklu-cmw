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

ALTER TABLE users ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0;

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
