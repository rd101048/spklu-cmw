import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { signToken } from '../auth/jwt.js';
import {
  createAndSendChallenge, verifyChallenge, resendChallenge,
  findTrustedDevice, touchTrustedDevice, issueTrustedDeviceCookie,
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
    // Phone juga harus unik: login menerima phone sebagai identifier, jadi
    // duplikat phone = bisa login ke akun orang lain (security review #4).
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

// Login dengan email ATAU phone. Cabang MFA (spec 2026-07-30, §7 item 3):
// 1. Admin/superadmin belum pernah setup MFA -> wajib setup (mfaSetupRequired),
//    DIEVALUASI DULU sebelum cookie trusted-device dilihat sama sekali. Ini
//    satu-satunya cara reset darurat (operator set mfa_enabled=0 via SQL saat
//    admin kehilangan akses email, spec §7 item 3) benar-benar memaksa setup
//    ulang — kalau cookie dicek lebih dulu, admin yang di-reset tapi masih
//    pegang cookie lama akan lolos tanpa OTP sama sekali, dan "tidak bisa
//    dilewati" jadi bohong justru di skenario yang menciptakan kolom ini.
// 2. Device dikenali (cookie cmw_device valid) -> lewati OTP, seperti biasa.
// 3. mfa_enabled true & device baru -> minta OTP (mfaRequired).
// 4. User biasa tanpa MFA aktif -> login langsung, TIDAK ada perubahan perilaku.
authRouter.post('/login', async (req, res, next) => {
  try {
    const { identifier, email, phone, password } = req.body || {};
    const ident = identifier || email || phone;
    if (!ident || !password) return res.status(400).json({ error: 'identifier & password wajib' });

    const rows = await query('SELECT * FROM users WHERE email = ? OR phone = ?', [ident, ident]);
    const user = rows[0];
    // Selalu jalankan bcrypt.compare meski user tidak ditemukan — tanpa ini,
    // respons "email tak terdaftar" lebih cepat daripada "password salah"
    // dan bisa dipakai menebak email terdaftar (timing user-enumeration).
    const hash = user?.password || DUMMY_HASH;
    const ok = await bcrypt.compare(password, hash);
    if (!user || !ok) {
      return res.status(401).json({ error: 'Kredensial salah' });
    }
    if (user.status !== 'ACTIVE') return res.status(403).json({ error: 'Akun dinonaktifkan' });

    const isAdmin = ADMIN_ROLES.includes(user.role);

    if (isAdmin && !user.mfa_enabled) {
      const { challengeId, expiresInSeconds } = await createAndSendChallenge(user, 'SETUP');
      return res.status(202).json({ mfaSetupRequired: true, challengeId, expiresInSeconds });
    }

    const trusted = await findTrustedDevice(user.id, req.cookies?.cmw_device);
    if (trusted) {
      await touchTrustedDevice(trusted.id);
      return res.json({ token: signToken(user), user: publicUser(user) });
    }

    if (!user.mfa_enabled) {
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
      // Mutasi lokal di sini murni supaya publicUser() di bawah langsung
      // melaporkan mfaEnabled: true tanpa SELECT kedua — objek `user` ini
      // tidak dipakai lagi setelah response ini dikirim.
      user.mfa_enabled = 1;
    }
    // Spec §7 item 1 (keputusan dikonfirmasi user): setup wajib admin (purpose
    // SETUP) otomatis dianggap "diingat" 30 hari, sama seperti rememberDevice
    // manual — device ini baru saja membuktikan kepemilikan email admin, jadi
    // owner memutuskan itu cukup utk earn trusted-device tanpa checkbox.
    if (rememberDevice || purpose === 'SETUP') {
      await issueTrustedDeviceCookie(res, user.id, req.headers['user-agent']);
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) { next(err); }
});

// Kirim ulang OTP untuk challenge yang sama (login atau setup).
authRouter.post('/mfa/resend', async (req, res, next) => {
  try {
    const { challengeId } = req.body || {};
    const result = await resendChallenge(challengeId, ['LOGIN', 'SETUP']);
    res.json(result);
  } catch (err) { next(err); }
});
