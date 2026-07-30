import 'dotenv/config';

// Fail-fast di produksi: jangan pernah jalan dengan secret/kredensial default.
// (Temuan audit keamanan C1/H2 — fallback dev membuat token SUPERADMIN bisa dipalsukan.)
if (process.env.NODE_ENV === 'production') {
  const missing = [];
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 ||
      process.env.JWT_SECRET.includes('ganti-dengan')) missing.push('JWT_SECRET (min 32 char acak)');
  if (process.env.DB_PASSWORD === undefined || process.env.DB_PASSWORD === '') missing.push('DB_PASSWORD');
  if (missing.length) {
    console.error(`[config] FATAL: env produksi belum di-set: ${missing.join(', ')}`);
    process.exit(1);
  }

  // SMTP sengaja TIDAK fail-fast: backend production yang sudah jalan tidak
  // boleh mati hanya karena env MFA belum diisi (deploy bertahap). Kalau
  // kosong, endpoint kirim-OTP yang gagal akan melempar 503 (lihat mailer.js).
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.warn('[config] PERINGATAN: SMTP_HOST/SMTP_USER/SMTP_PASS belum di-set — OTP MFA tidak bisa dikirim, dan karena MFA WAJIB untuk ADMIN/SUPERADMIN, SEMUA akun admin TIDAK AKAN BISA LOGIN sampai SMTP dikonfigurasi (lihat DEPLOY.md bagian Troubleshooting untuk pemulihan darurat).');
  }
}

export const config = {
  port: Number(process.env.PORT || 3001),
  // Default bind loopback: backend selalu di belakang Nginx — jangan pernah
  // terekspos langsung ke internet walau firewall berubah (security review H/M1).
  host: process.env.HOST || '127.0.0.1',
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'spklu_db',
  },
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret',
  jwtExpires: process.env.JWT_EXPIRES || '7d',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'CMW Charge <no-reply@cmwcharge.local>',
  },
  // Konstanta hardware fleet (lihat spec): 3 channel & 7 kW per mesin
  maxChannelsPerMachine: 3,
  machinePowerKw: 7,
};
