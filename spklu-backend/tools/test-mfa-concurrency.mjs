// Uji konkurensi MFA (temuan review commit 6421098 pada mfaChallenges.js):
// membuktikan bahwa single-use dan batas percobaan adalah atomik di level DB
// (bukan cek-lalu-tulis di JS yg bisa dikalahkan request barengan), bahwa
// purpose whitelist mencegah "purpose confusion", dan bahwa validasi
// allowedPurposes melempar ApiError 500 alih2 crash mentah.
//
// Jalankan dari folder spklu-backend (MySQL/XAMPP harus sudah jalan):
//   node tools/test-mfa-concurrency.mjs
//
// Skrip ini menyuntik baris mfa_challenges langsung (via hashSecret), bukan
// lewat createAndSendChallenge/sendOtpEmail, supaya tidak bergantung pada
// SMTP — yang diuji di sini adalah jalur verifyChallenge, bukan pengiriman
// email. Semua baris yg dibuat skrip ini dibersihkan di akhir.
import { query, pool } from '../src/db.js';
import { hashSecret } from '../src/services/mfa.js';
import { verifyChallenge, ApiError } from '../src/services/mfaChallenges.js';

let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✔' : '  ✘ GAGAL:'} ${label}`);
  if (!cond) failures++;
};

const CODE = '123456';
const createdChallengeIds = [];

async function insertChallenge(userId, purpose, { expired = false, code = CODE } = {}) {
  const hash = await hashSecret(code);
  const expiresAt = expired
    ? new Date(Date.now() - 60_000)
    : new Date(Date.now() + 5 * 60_000);
  const res = await query(
    'INSERT INTO mfa_challenges (user_id, purpose, code_hash, expires_at) VALUES (?,?,?,?)',
    [userId, purpose, hash, expiresAt],
  );
  createdChallengeIds.push(res.insertId);
  return res.insertId;
}

async function getChallengeRow(id) {
  const [row] = await query('SELECT * FROM mfa_challenges WHERE id = ?', [id]);
  return row;
}

async function cleanup() {
  if (!createdChallengeIds.length) return;
  const placeholders = createdChallengeIds.map(() => '?').join(',');
  await query(`DELETE FROM mfa_challenges WHERE id IN (${placeholders})`, createdChallengeIds);
}

async function main() {
  const [user] = await query("SELECT id, email, status FROM users WHERE status = 'ACTIVE' LIMIT 1");
  if (!user) throw new Error('Tidak ada user ACTIVE di DB untuk uji ini');
  console.log(`Memakai user id=${user.id} (${user.email})\n`);

  // ===== 1. Single-use di bawah konkurensi =====
  console.log('== 1. Single-use di bawah konkurensi (8x verify barengan, kode BENAR) ==');
  {
    const challengeId = await insertChallenge(user.id, 'LOGIN');
    const attempts = Array.from({ length: 8 }, () =>
      verifyChallenge({ challengeId, code: CODE, allowedPurposes: ['LOGIN'] }));
    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    ok(fulfilled.length === 1, `tepat 1 dari 8 berhasil (aktual: ${fulfilled.length})`);
    ok(rejected.length === 7, `7 sisanya ditolak (aktual: ${rejected.length})`);
    const row = await getChallengeRow(challengeId);
    ok(Boolean(row.consumed_at), 'baris DB berstatus consumed setelah race');
  }

  // ===== 2. Batas percobaan di bawah konkurensi =====
  console.log('\n== 2. Batas percobaan di bawah konkurensi (8x verify barengan, kode SALAH) ==');
  {
    const challengeId = await insertChallenge(user.id, 'LOGIN');
    const attempts = Array.from({ length: 8 }, () =>
      verifyChallenge({ challengeId, code: '000000', allowedPurposes: ['LOGIN'] }));
    const results = await Promise.allSettled(attempts);
    const row = await getChallengeRow(challengeId);
    ok(!row.consumed_at, 'baris belum consumed (semua percobaan salah kode)');
    ok(row.attempt_count <= 5, `attempt_count tidak melebihi batas 5 (aktual: ${row.attempt_count})`);
    const statuses = results.map((r) => (r.status === 'rejected' ? r.reason?.status : 'fulfilled'));
    ok(statuses.every((s) => s === 401 || s === 429), `semua 8 request ditolak 401/429 (aktual: ${JSON.stringify(statuses)})`);

    // Verify susulan dgn kode BENAR harus tetap ditolak krn jatah sudah habis.
    let capEnforced = false;
    try {
      await verifyChallenge({ challengeId, code: CODE, allowedPurposes: ['LOGIN'] });
    } catch (err) {
      capEnforced = err instanceof ApiError && err.status === 429;
    }
    ok(capEnforced, 'verify susulan dgn kode BENAR tetap ditolak 429 (batas percobaan mengikat)');
  }

  // ===== 3. Purpose confusion diblokir =====
  console.log('\n== 3. Purpose confusion diblokir ==');
  {
    const challengeId = await insertChallenge(user.id, 'ENABLE');
    let blocked = false;
    try {
      await verifyChallenge({ challengeId, code: CODE, allowedPurposes: ['LOGIN', 'SETUP'] });
    } catch (err) {
      blocked = err instanceof ApiError && err.status === 400;
    }
    ok(blocked, 'challenge ENABLE ditolak saat ditebus lewat whitelist LOGIN/SETUP (400)');

    // Sanity: whitelist yg benar (ENABLE) tetap bisa verifikasi normal.
    const res = await verifyChallenge({ challengeId, code: CODE, allowedPurposes: ['ENABLE'] });
    ok(res.purpose === 'ENABLE', 'whitelist yg benar tetap berhasil verifikasi');
  }

  // ===== 4. Validasi whitelist allowedPurposes =====
  console.log('\n== 4. Validasi whitelist allowedPurposes ==');
  {
    const challengeId = await insertChallenge(user.id, 'LOGIN');
    let gotEmptyArr = null;
    try {
      await verifyChallenge({ challengeId, code: CODE, allowedPurposes: [] });
    } catch (err) {
      gotEmptyArr = err;
    }
    ok(gotEmptyArr instanceof ApiError && gotEmptyArr.status === 500,
      `allowedPurposes=[] -> ApiError 500 (aktual: ${gotEmptyArr?.constructor?.name} ${gotEmptyArr?.status})`);

    let gotUndefined = null;
    try {
      await verifyChallenge({ challengeId, code: CODE, allowedPurposes: undefined });
    } catch (err) {
      gotUndefined = err;
    }
    ok(gotUndefined instanceof ApiError && gotUndefined.status === 500,
      `allowedPurposes=undefined -> ApiError 500 (aktual: ${gotUndefined?.constructor?.name} ${gotUndefined?.status})`);
  }

  // ===== 5. Invalidasi challenge sebelumnya (temuan #4) =====
  console.log('\n== 5. Invalidasi challenge LOGIN sebelumnya ==');
  {
    const firstId = await insertChallenge(user.id, 'LOGIN');
    // Simulasikan createAndSendChallenge kedua: invalidate semua LOGIN lain
    // milik user ini lalu insert baru (persis logika di mfaChallenges.js).
    await query(
      'UPDATE mfa_challenges SET consumed_at = NOW() WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND id != ?',
      [user.id, 'LOGIN', -1],
    );
    const secondId = await insertChallenge(user.id, 'LOGIN');
    await query(
      'UPDATE mfa_challenges SET consumed_at = NOW() WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND id != ?',
      [user.id, 'LOGIN', secondId],
    );

    let firstRejected = false;
    try {
      await verifyChallenge({ challengeId: firstId, code: CODE, allowedPurposes: ['LOGIN'] });
    } catch (err) {
      firstRejected = err instanceof ApiError && err.status === 400;
    }
    ok(firstRejected, 'challenge LOGIN pertama tidak lagi bisa diverifikasi setelah yg kedua dibuat');

    const secondRes = await verifyChallenge({ challengeId: secondId, code: CODE, allowedPurposes: ['LOGIN'] });
    ok(secondRes.purpose === 'LOGIN', 'challenge LOGIN kedua (terbaru) tetap bisa diverifikasi');
  }

  await cleanup();
  console.log(failures ? `\n✘ ${failures} pemeriksaan GAGAL` : '\n✔ SEMUA PEMERIKSAAN LOLOS');
  await pool.end();
  process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.error('Skrip gagal dgn error tak terduga:', err);
  try { await cleanup(); } catch {}
  try { await pool.end(); } catch {}
  process.exit(1);
});
