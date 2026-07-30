// Uji konkurensi MFA (temuan review commit 6421098 & security review putaran
// ke-2 pada mfaChallenges.js): membuktikan bahwa single-use dan batas
// percobaan adalah atomik di level DB (bukan cek-lalu-tulis di JS yg bisa
// dikalahkan request barengan), bahwa purpose whitelist mencegah "purpose
// confusion", bahwa validasi allowedPurposes melempar ApiError 500 alih2
// crash mentah, bahwa invalidasi challenge lama (predikat `id < ?`, BUKAN
// `id != ?`) tidak pernah mendampar user tanpa satupun challenge hidup, dan
// bahwa ref opaque (challengeId "<id>.<secret>") menahan tebakan id+secret
// sembarang TANPA membakar jatah percobaan korban.
//
// CATATAN RENAME (Minor 4, security review putaran ke-2): file ini SENGAJA
// di-rename dari `test-mfa-concurrency.mjs` -> `mfa-concurrency-check.mjs`.
// `npm test` (node --test) punya default glob yg mencocokkan `test-*.mjs`
// di mana pun di repo — termasuk di tools/ — jadi dgn nama lama skrip ini
// (yg butuh MySQL live, memilih 1 user ACTIVE asli, memutasi baris DB, lalu
// memanggil process.exit()/pool.end()) ikut "tertelan" npm test. Rename ini
// murni supaya nama file mencerminkan apa adanya (probe manual DB dev, BUKAN
// unit test) — bukan cara menghindari test suite.
//
// Jalankan dari folder spklu-backend (MySQL/XAMPP harus sudah jalan):
//   node tools/mfa-concurrency-check.mjs
//
// Skrip ini menyuntik baris mfa_challenges langsung (via hashSecret), bukan
// lewat createAndSendChallenge/sendOtpEmail — KECUALI skenario 5 & 6 yg
// justru sengaja memanggil createAndSendChallenge/verifyChallenge ASLI utk
// membuktikan perilakunya (bukan menguji SQL yg di-copy-paste ulang di sini,
// yg pernah jadi masalah di versi lama skrip ini). sendOtpEmail dinetralkan
// dgn TIDAK men-set SMTP_* (lihat guard di awal main()) — di kondisi itu
// mailer.js sudah punya jalur no-op resmi (console.warn, dev-only), jadi
// tidak ada email sungguhan yg dicoba dikirim; kode OTP-nya ditangkap dari
// console.warn itu lewat withCapturedOtp(). Semua baris yg dibuat skrip ini
// dilacak di createdChallengeIds & dibersihkan di akhir — tidak ada UPDATE/
// DELETE yg menyentuh baris user lain di luar yg skrip ini buat sendiri.
import { query, pool } from '../src/db.js';
import { hashSecret, generateChallengeSecret, buildChallengeRef, parseChallengeRef } from '../src/services/mfa.js';
import { createAndSendChallenge, verifyChallenge, ApiError } from '../src/services/mfaChallenges.js';

let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✔' : '  ✘ GAGAL:'} ${label}`);
  if (!cond) failures++;
};

const CODE = '123456';
const createdChallengeIds = [];

async function insertChallenge(userId, purpose, { expired = false, code = CODE } = {}) {
  const hash = await hashSecret(code);
  const refSecret = generateChallengeSecret();
  const refSecretHash = await hashSecret(refSecret);
  const expiresAt = expired
    ? new Date(Date.now() - 60_000)
    : new Date(Date.now() + 5 * 60_000);
  const res = await query(
    'INSERT INTO mfa_challenges (user_id, purpose, code_hash, ref_secret_hash, expires_at) VALUES (?,?,?,?,?)',
    [userId, purpose, hash, refSecretHash, expiresAt],
  );
  createdChallengeIds.push(res.insertId);
  return { id: res.insertId, ref: buildChallengeRef(res.insertId, refSecret) };
}

async function getChallengeRow(id) {
  const [row] = await query('SELECT * FROM mfa_challenges WHERE id = ?', [id]);
  return row;
}

// createAndSendChallenge (dipanggil asli di skenario 5/6) memakai kode acak
// internal & mengirimnya lewat sendOtpEmail. Tanpa SMTP_* ter-set & di luar
// production, mailer.js mencetak `console.warn(... kode OTP untuk X: NNNNNN)`
// alih2 mengirim beneran — kita tangkap kodenya dari situ supaya skenario
// bisa memverifikasi challenge yg baru dibuat dgn kode yg benar-benar valid.
async function withCapturedOtp(fn) {
  const original = console.warn;
  let captured = null;
  console.warn = (msg, ...rest) => {
    const text = typeof msg === 'string' ? msg : '';
    const m = text.match(/kode OTP untuk .*?:\s*(\d{6})/);
    if (m) captured = m[1];
    original(msg, ...rest);
  };
  try {
    const result = await fn();
    return { result, code: captured };
  } finally {
    console.warn = original;
  }
}

async function cleanup() {
  if (!createdChallengeIds.length) return;
  const placeholders = createdChallengeIds.map(() => '?').join(',');
  await query(`DELETE FROM mfa_challenges WHERE id IN (${placeholders})`, createdChallengeIds);
}

async function main() {
  // Skenario 5/6 memanggil createAndSendChallenge ASLI, yg akan benar-benar
  // memanggil sendOtpEmail. Kita TOLAK jalan kalau SMTP_HOST ter-set, supaya
  // skrip ini tidak pernah mengirim email sungguhan ke siapa pun.
  if (process.env.SMTP_HOST) {
    throw new Error('SMTP_HOST ter-set — batalkan run ini (skenario 5/6 akan mencoba kirim email sungguhan). Kosongkan SMTP_HOST dulu.');
  }

  const [user] = await query("SELECT id, email, status FROM users WHERE status = 'ACTIVE' LIMIT 1");
  if (!user) throw new Error('Tidak ada user ACTIVE di DB untuk uji ini');
  console.log(`Memakai user id=${user.id} (${user.email})\n`);

  // ===== 1. Single-use di bawah konkurensi =====
  console.log('== 1. Single-use di bawah konkurensi (8x verify barengan, kode BENAR) ==');
  {
    const { id, ref } = await insertChallenge(user.id, 'LOGIN');
    const attempts = Array.from({ length: 8 }, () =>
      verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: ['LOGIN'] }));
    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    ok(fulfilled.length === 1, `tepat 1 dari 8 berhasil (aktual: ${fulfilled.length})`);
    ok(rejected.length === 7, `7 sisanya ditolak (aktual: ${rejected.length})`);
    const row = await getChallengeRow(id);
    ok(Boolean(row.consumed_at), 'baris DB berstatus consumed setelah race');
  }

  // ===== 2. Batas percobaan di bawah konkurensi =====
  console.log('\n== 2. Batas percobaan di bawah konkurensi (8x verify barengan, kode SALAH) ==');
  {
    const { id, ref } = await insertChallenge(user.id, 'LOGIN');
    const attempts = Array.from({ length: 8 }, () =>
      verifyChallenge({ challengeId: ref, code: '000000', allowedPurposes: ['LOGIN'] }));
    const results = await Promise.allSettled(attempts);
    const row = await getChallengeRow(id);
    ok(!row.consumed_at, 'baris belum consumed (semua percobaan salah kode)');
    ok(row.attempt_count === 5, `attempt_count TEPAT 5 (batas mengikat, bukan cuma <= 5) (aktual: ${row.attempt_count})`);

    const statuses = results.map((r) => (r.status === 'rejected' ? r.reason?.status : 'fulfilled'));
    const count401 = statuses.filter((s) => s === 401).length;
    const count429 = statuses.filter((s) => s === 429).length;
    ok(count401 === 5 && count429 === 3,
      `distribusi status TEPAT 5x401 + 3x429 dari 8 request (aktual: ${JSON.stringify(statuses)})`);

    // Verify susulan dgn kode BENAR harus tetap ditolak krn jatah sudah habis.
    let capEnforced = false;
    try {
      await verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: ['LOGIN'] });
    } catch (err) {
      capEnforced = err instanceof ApiError && err.status === 429;
    }
    ok(capEnforced, 'verify susulan dgn kode BENAR tetap ditolak 429 (batas percobaan mengikat)');
  }

  // ===== 3. Purpose confusion diblokir =====
  console.log('\n== 3. Purpose confusion diblokir ==');
  {
    const { ref } = await insertChallenge(user.id, 'ENABLE');
    let blocked = false;
    try {
      await verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: ['LOGIN', 'SETUP'] });
    } catch (err) {
      blocked = err instanceof ApiError && err.status === 400;
    }
    ok(blocked, 'challenge ENABLE ditolak saat ditebus lewat whitelist LOGIN/SETUP (400)');

    // Sanity: whitelist yg benar (ENABLE) tetap bisa verifikasi normal.
    const res = await verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: ['ENABLE'] });
    ok(res.purpose === 'ENABLE', 'whitelist yg benar tetap berhasil verifikasi');
  }

  // ===== 4. Validasi whitelist allowedPurposes =====
  console.log('\n== 4. Validasi whitelist allowedPurposes ==');
  {
    const { ref } = await insertChallenge(user.id, 'LOGIN');
    let gotEmptyArr = null;
    try {
      await verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: [] });
    } catch (err) {
      gotEmptyArr = err;
    }
    ok(gotEmptyArr instanceof ApiError && gotEmptyArr.status === 500,
      `allowedPurposes=[] -> ApiError 500 (aktual: ${gotEmptyArr?.constructor?.name} ${gotEmptyArr?.status})`);

    let gotUndefined = null;
    try {
      await verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: undefined });
    } catch (err) {
      gotUndefined = err;
    }
    ok(gotUndefined instanceof ApiError && gotUndefined.status === 500,
      `allowedPurposes=undefined -> ApiError 500 (aktual: ${gotUndefined?.constructor?.name} ${gotUndefined?.status})`);
  }

  // ===== 5. Invalidasi challenge sebelumnya (Important 1, `id < ?`) =====
  // Memanggil createAndSendChallenge ASLI 2x (bukan copy-paste SQL) — versi
  // lama skenario ini menulis ulang SQL invalidasi inline, jadi tetap lolos
  // walau createAndSendChallenge sendiri tidak punya invalidasi sama sekali.
  console.log('\n== 5. Invalidasi challenge LOGIN sebelumnya (createAndSendChallenge asli, 2x panggilan) ==');
  {
    const { result: first, code: code1 } = await withCapturedOtp(() => createAndSendChallenge(user, 'LOGIN'));
    const firstParsed = parseChallengeRef(first.challengeId);
    createdChallengeIds.push(firstParsed.id);

    const { result: second, code: code2 } = await withCapturedOtp(() => createAndSendChallenge(user, 'LOGIN'));
    const secondParsed = parseChallengeRef(second.challengeId);
    createdChallengeIds.push(secondParsed.id);

    ok(Boolean(code1) && Boolean(code2), `kode OTP berhasil ditangkap dari log dev (code1=${code1}, code2=${code2})`);

    let firstRejected = false;
    try {
      await verifyChallenge({ challengeId: first.challengeId, code: code1, allowedPurposes: ['LOGIN'] });
    } catch (err) {
      firstRejected = err instanceof ApiError && err.status === 400;
    }
    ok(firstRejected, 'challenge LOGIN pertama tidak lagi bisa diverifikasi setelah yg kedua dibuat');

    const secondRes = await verifyChallenge({ challengeId: second.challengeId, code: code2, allowedPurposes: ['LOGIN'] });
    ok(secondRes.purpose === 'LOGIN', 'challenge LOGIN kedua (terbaru) tetap bisa diverifikasi');
  }

  // ===== 6. Ref dgn secret palsu TIDAK membakar jatah percobaan korban =====
  // (Important 2) Ini properti inti dari fix opaque-token: menebak id yg
  // benar + secret sembarang harus ditolak SEBELUM gerbang attempt_count
  // tersentuh sama sekali — kalau tidak, penyerang yg tahu id korban tetap
  // bisa menghabiskan 5 jatah percobaannya walau tak pernah tahu secretnya.
  console.log('\n== 6. Ref dgn secret palsu/rusak tidak membakar jatah percobaan korban ==');
  {
    const { id, ref } = await insertChallenge(user.id, 'LOGIN');
    const before = await getChallengeRow(id);
    ok(before.attempt_count === 0, `attempt_count awal 0 (aktual: ${before.attempt_count})`);

    const forgedRefs = [
      buildChallengeRef(id, 'f'.repeat(64)),
      buildChallengeRef(id, 'a'.repeat(64)),
      buildChallengeRef(id, '0'.repeat(64)),
      buildChallengeRef(id, '1'.repeat(64)),
      buildChallengeRef(id, 'deadbeef'.repeat(8)),
    ];
    const malformedRefs = [
      `${id}.`,               // secret kosong
      `abc.${'a'.repeat(64)}`, // id bukan angka
      `${id}`,                 // tanpa titik sama sekali
      `-1.${'a'.repeat(64)}`,  // id negatif
      `${id}.a.b`,             // terlalu banyak titik
    ];

    for (const forged of [...forgedRefs, ...malformedRefs]) {
      let rejected = false;
      try {
        await verifyChallenge({ challengeId: forged, code: CODE, allowedPurposes: ['LOGIN'] });
      } catch (err) {
        rejected = err instanceof ApiError;
      }
      ok(rejected, `ref palsu/rusak ditolak: "${forged}"`);
    }

    const after = await getChallengeRow(id);
    ok(after.attempt_count === 0, `attempt_count TETAP 0 setelah 10 probe ref palsu/rusak (aktual: ${after.attempt_count})`);

    const legit = await verifyChallenge({ challengeId: ref, code: CODE, allowedPurposes: ['LOGIN'] });
    ok(legit.purpose === 'LOGIN', 'ref asli dgn kode benar tetap berhasil verifikasi (korban TIDAK terlockout oleh probe)');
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
