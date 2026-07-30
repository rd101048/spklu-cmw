import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { query } from '../db.js';
import { authRequired } from '../auth/jwt.js';
import { paginate } from './helpers.js';
// ApiError TIDAK diimpor: ApiError sudah membawa .status sendiri, jadi cukup
// diteruskan via next(err) ke error handler terpusat (app.js) — menangkapnya
// di sini utk res.json(err.message) pernah jadi temuan security review (bisa
// membocorkan pesan 500/SMTP internal ke klien), sengaja tidak diulangi.
import { createAndSendChallenge, verifyChallenge } from '../services/mfaChallenges.js';

export const userRouter = Router();
userRouter.use(authRequired);

// Sama dengan ADMIN_ROLES di auth.js (dipakai untuk guard MFA-wajib di bawah).
const ADMIN_ROLES = ['ADMIN', 'SUPERADMIN'];

// Important 2 (final round): dipindah dari app.js. Dulu dipasang app-level di
// '/api/user/me/mfa' SEBELUM authRequired — request tanpa token pun memakan
// kuota (401 tetap menghabiskan jatah), dan cakupannya termasuk verify-enable
// & disable yang TIDAK kirim email sama sekali, jadi kuota "lindungi kirim
// Gmail" terkuras oleh rute yang tidak pernah kirim apa pun. Sekarang dipasang
// hanya pada satu rute di bawah (POST /me/mfa/enable, satu-satunya yang
// benar-benar memicu sendOtpEmail), SETELAH userRouter.use(authRequired) di
// atas — jadi permintaan tanpa token gagal 401 duluan tanpa menyentuh limiter
// ini sama sekali. Window/limit tetap 5/jam (sama seperti sebelumnya):
// enable + 2 verify salah + re-enable + verify sukses = 5, pas di batas
// untuk alur normal, masih cukup ketat untuk membatasi abuse kuota Gmail.
const mfaEnableLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });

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

userRouter.patch('/me', async (req, res, next) => {
  try {
    const { name, phone } = req.body || {};
    if (phone) {
      const dup = await query('SELECT id FROM users WHERE phone = ? AND id <> ?', [phone, req.user.id]);
      if (dup.length) return res.status(409).json({ error: 'Nomor HP sudah dipakai akun lain' });
    }
    await query('UPDATE users SET full_name = COALESCE(?, full_name), phone = COALESCE(?, phone) WHERE id = ?',
      [name || null, phone || null, req.user.id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

userRouter.post('/me/password', async (req, res, next) => {
  try {
    const { old: oldPw, new: newPw } = req.body || {};
    if (!oldPw || !newPw || String(newPw).length < 8) {
      return res.status(400).json({ error: 'Password lama & baru (min 8 char) wajib' });
    }
    const [u] = await query('SELECT password FROM users WHERE id = ?', [req.user.id]);
    if (!u || !(await bcrypt.compare(oldPw, u.password))) {
      // 403, bukan 401: caller SUDAH terautentikasi (authRequired lolos di atas),
      // ini penolakan atas dasar isi request (password lama salah), bukan sesi
      // tidak valid. 401 wajib tetap eksklusif utk "sesi tidak lagi valid" agar
      // handler global 401 di frontend (api.ts) bisa dipercaya tanpa pengecualian.
      return res.status(403).json({ error: 'Password lama salah' });
    }
    await query('UPDATE users SET password = ? WHERE id = ?',
      [await bcrypt.hash(newPw, 10), req.user.id]);
    // Important I4: ganti password harus mencabut semua device "diingat" milik
    // akun ini — tanpa ini, laptop yang dicuri + password lama yang sudah tak
    // berlaku tetap punya cookie cmw_device valid dan bisa lewati OTP 30 hari.
    await query('DELETE FROM trusted_devices WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Top-up: nominal saja, tanpa upload bukti (keputusan desain) — admin
// memverifikasi manual lewat mutasi bank sebelum approve.
userRouter.post('/topups', async (req, res, next) => {
  try {
    const amount = Number(req.body?.amount);
    if (!(amount >= 10000)) return res.status(400).json({ error: 'Nominal minimal Rp 10.000' });
    const pending = await query(
      "SELECT id FROM topup_requests WHERE user_id = ? AND status = 'PENDING'", [req.user.id]);
    if (pending.length) return res.status(409).json({ error: 'Masih ada request top-up pending' });
    const r = await query('INSERT INTO topup_requests (user_id, amount) VALUES (?,?)',
      [req.user.id, amount]);
    res.status(201).json({ id: r.insertId, amount, status: 'PENDING' });
  } catch (err) { next(err); }
});

userRouter.get('/topups', async (req, res, next) => {
  try {
    res.json(await paginate(
      'SELECT id, amount, status, reason, created_at, decided_at FROM topup_requests WHERE user_id = ? ORDER BY id DESC',
      [req.user.id], req.query,
    ));
  } catch (err) { next(err); }
});

// Riwayat saldo gabungan untuk halaman Saldo: permintaan top-up user (semua
// status) + aksi admin dari transaction_logs (top-up langsung & rebalancing).
// Sesi charging/refund TIDAK termasuk — itu ada di riwayat sesi. TOPUP juga
// dikecualikan agar tidak dobel dengan baris APPROVED di topup_requests.
userRouter.get('/balance-history', async (req, res, next) => {
  try {
    res.json(await paginate(
      `SELECT CONCAT('req-', id) AS id, amount, status, reason AS note, created_at, 'REQUEST' AS kind
         FROM topup_requests WHERE user_id = ?
       UNION ALL
       SELECT CONCAT('log-', id) AS id, amount, NULL AS status, description AS note, created_at, type AS kind
         FROM transaction_logs WHERE user_id = ? AND type IN ('ADMIN_TOPUP','ADMIN_ADJUST')
       ORDER BY created_at DESC`,
      [req.user.id, req.user.id], req.query,
    ));
  } catch (err) { next(err); }
});

// Riwayat sesi charging milik user sendiri.
userRouter.get('/transactions', async (req, res, next) => {
  try {
    res.json(await paginate(
      `SELECT s.id, s.status, s.end_reason, s.start_mode, s.target_kwh, s.target_rp,
              s.consumed_kwh, s.total_cost, s.start_time, s.end_time,
              st.name AS station_name, c.device_ch, mp.brand, mp.model
       FROM sessions s
       JOIN channels c ON c.id = s.channel_id
       LEFT JOIN stations st ON st.id = c.station_id
       LEFT JOIN motor_profiles mp ON mp.id = s.motor_profile_id
       WHERE s.user_id = ? ORDER BY s.start_time DESC`,
      [req.user.id], req.query,
    ));
  } catch (err) { next(err); }
});

userRouter.get('/notifications', async (req, res, next) => {
  try {
    res.json(await paginate(
      'SELECT id, type, title, body, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC',
      [req.user.id], req.query,
    ));
  } catch (err) { next(err); }
});

userRouter.post('/notifications/read', async (req, res, next) => {
  try {
    await query('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// MFA opsional untuk user biasa: aktifkan butuh konfirmasi kepemilikan email
// via OTP (purpose ENABLE); nonaktifkan butuh re-entry password (bukan OTP),
// supaya sesi yang dicuri tidak bisa mematikan MFA korban.
userRouter.post('/me/mfa/enable', mfaEnableLimiter, async (req, res, next) => {
  try {
    const [u] = await query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!u) return res.status(404).json({ error: 'User tidak ditemukan' });
    if (u.mfa_enabled) return res.status(409).json({ error: 'MFA sudah aktif' });
    const { challengeId, expiresInSeconds } = await createAndSendChallenge(u, 'ENABLE');
    res.json({ challengeId, expiresInSeconds });
  } catch (err) { next(err); }
});

userRouter.post('/me/mfa/verify-enable', async (req, res, next) => {
  try {
    // challengeId adalah token opaque "<id>.<secret>" — diteruskan apa adanya
    // ke verifyChallenge, TIDAK di-Number()-kan, TIDAK pernah di-log.
    const { challengeId, code } = req.body || {};
    // allowedPurposes HANYA ['ENABLE']: challenge LOGIN/SETUP tidak boleh bisa
    // dipakai utk menyalakan MFA di sini, dan sebaliknya (lihat H di rencana
    // verifikasi) challenge ENABLE tidak boleh bisa dipakai utk login.
    const { user, purpose } = await verifyChallenge({
      challengeId, code, allowedPurposes: ['ENABLE'],
    });
    // verifyChallenge mengembalikan baris `users` pemilik challenge — WAJIB
    // dicek sama dgn caller sebelum menulis apa pun. Tanpa ini, caller X bisa
    // menebak/mengirim challengeId milik user lain & menyalakan MFA mereka
    // (atau lebih buruk, memanfaatkan alur ini utk aksi atas nama user lain).
    if (user.id !== req.user.id) return res.status(403).json({ error: 'Challenge bukan milik akun ini' });
    if (purpose !== 'ENABLE') return res.status(400).json({ error: 'Challenge tidak valid untuk aksi ini' });
    await query('UPDATE users SET mfa_enabled = 1 WHERE id = ?', [req.user.id]);
    // Jangan pernah res.json(user) — baris itu berisi password hash.
    res.json({ ok: true });
  } catch (err) {
    // verifyChallenge (dipakai bersama dgn alur LOGIN di auth.js) melempar 401
    // utk "Kode salah" — itu status yg benar di alur login (caller belum
    // terautentikasi). Di route INI caller sudah lolos authRequired di atas,
    // jadi kode salah adalah penolakan bisnis atas request yg sudah
    // terautentikasi, sama seperti password salah di /me/password &
    // /me/mfa/disable — diterjemahkan ke 403 di sini (bukan di mfaChallenges.js,
    // supaya alur login tetap memakai 401 apa adanya) agar 401 tetap eksklusif
    // utk "sesi tidak lagi valid" bagi handler global di frontend (api.ts).
    if (err && err.status === 401) return res.status(403).json({ error: err.message });
    next(err);
  }
});

userRouter.post('/me/mfa/disable', async (req, res, next) => {
  try {
    // Minor: MFA wajib untuk ADMIN/SUPERADMIN (keputusan "wajib admin") —
    // tanpa guard ini, admin bisa API-call mematikan MFA-nya sendiri, yang
    // bertentangan dengan "wajib" dan jadi jebakan self-lockout kalau SMTP
    // sedang bermasalah (auth.js memang memaksa setup ulang di login
    // berikutnya, tapi mencegahnya di sini lebih aman & lebih jelas).
    if (ADMIN_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'MFA wajib untuk akun admin, tidak bisa dinonaktifkan' });
    }
    // Sengaja minta password, BUKAN kode OTP: token sesi yang dicuri tidak
    // boleh cukup utk mematikan MFA korban.
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: 'Password wajib untuk menonaktifkan MFA' });
    const [u] = await query('SELECT password FROM users WHERE id = ?', [req.user.id]);
    if (!u || !(await bcrypt.compare(password, u.password))) {
      // 403, bukan 401: caller SUDAH terautentikasi, ini penolakan atas dasar
      // isi request (password salah), bukan sesi tidak valid — lihat komentar
      // sejenis di /me/password. 401 dicadangkan khusus utk sesi kedaluwarsa.
      return res.status(403).json({ error: 'Password salah' });
    }
    await query('UPDATE users SET mfa_enabled = 0 WHERE id = ?', [req.user.id]);
    // Important I4: nonaktifkan MFA juga harus mencabut device "diingat" —
    // opt-out MFA tidak boleh diam-diam meninggalkan cookie lama yang masih
    // bisa dipakai untuk lewati OTP kalau MFA diaktifkan lagi nanti.
    await query('DELETE FROM trusted_devices WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});
