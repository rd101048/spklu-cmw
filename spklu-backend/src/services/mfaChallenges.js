// Orkestrasi MFA yang menyentuh DB + email — dipakai bersama oleh auth.js
// (login) dan user.js (self-enable), supaya logika verifikasi OTP tidak
// terduplikasi di 2 file (risiko: fix keamanan di satu tempat, lupa di lain).
import { query } from '../db.js';
import { sendOtpEmail } from './mailer.js';
import {
  generateOtpCode, hashSecret, verifySecret, isExpired,
  generateDeviceLookupId, generateDeviceSecret, buildDeviceCookieValue, parseDeviceCookieValue,
  generateChallengeSecret, buildChallengeRef, parseChallengeRef,
  OTP_EXPIRY_MS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, DEVICE_TRUST_MS,
} from './mfa.js';

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Harus persis sama dgn ENUM kolom `purpose` di mfa_challenges (schema-delta).
const VALID_PURPOSES = ['LOGIN', 'SETUP', 'ENABLE'];

// Temuan #3: allowedPurposes adalah satu-satunya pagar yang mencegah "purpose
// confusion" (mis. challenge ENABLE ditebus sbg LOGIN). undefined/string bikin
// TypeError, [] bikin `IN ()` yg syntax error di MySQL -> 500 tak terduga.
// Salah pakai di sini adalah bug pemanggil (route salah kirim whitelist),
// bukan kesalahan input user -> lempar 500, bukan 400.
function assertValidPurposes(allowedPurposes) {
  const valid = Array.isArray(allowedPurposes)
    && allowedPurposes.length > 0
    && allowedPurposes.every((p) => VALID_PURPOSES.includes(p));
  if (!valid) {
    throw new ApiError(500, 'allowedPurposes tidak valid (bug pada pemanggil)');
  }
}

// Temuan #8: helper bersama verifyChallenge & resendChallenge — lookup by id
// + whitelist purpose (di predikat SQL, bukan filter di JS) supaya challenge
// dgn purpose di luar whitelist tidak pernah sampai terbaca sbg kandidat.
//
// Security review putaran ke-2 (Important 2): challengeId yg diterima dari
// request adalah token opaque "<id>.<secret>" (buildChallengeRef), BUKAN id
// auto-increment mentah. Alasan: kalau client cukup kirim angka, penyerang
// bisa menebak id korban (N±k) dan menguras 5 jatah percobaannya, lalu 401
// vs 400 jadi oracle keberhasilan tebakan. Di sini ref diparse & secretnya
// diverifikasi terhadap ref_secret_hash SEBELUM baris dianggap valid sama
// sekali — jadi tebakan id + secret sembarang gagal di titik ini, SEBELUM
// gerbang attempt_count di verifyChallenge sempat tersentuh.
async function loadChallenge(challengeRef, allowedPurposes) {
  assertValidPurposes(allowedPurposes);

  // Ref berformat salah ditolak duluan, tanpa query DB sama sekali — tidak
  // ada cara utk membedakan "format salah" dari "row tak ada" lewat timing.
  const parsed = parseChallengeRef(challengeRef);
  if (!parsed) return null;

  const placeholders = allowedPurposes.map(() => '?').join(',');
  const [challenge] = await query(
    `SELECT * FROM mfa_challenges WHERE id = ? AND purpose IN (${placeholders})`,
    [parsed.id, ...allowedPurposes],
  );
  if (!challenge) return null;

  // Inti fix: cek secret di SINI, sebelum caller (verifyChallenge) sempat
  // menyentuh gerbang attempt_count. Kalau urutan dibalik, penyerang yg
  // menebak id korban + secret asal2an tetap berhasil membakar jatah
  // percobaan korban walau secretnya salah — persis serangan yg mau dicegah.
  const secretOk = await verifySecret(parsed.secret, challenge.ref_secret_hash);
  if (!secretOk) return null;

  return challenge;
}

export async function createAndSendChallenge(user, purpose) {
  const code = generateOtpCode();
  const hash = await hashSecret(code);
  const refSecret = generateChallengeSecret();
  const refSecretHash = await hashSecret(refSecret);
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);

  // Insert DULU, baru kirim email (temuan #5): kalau pengiriman gagal, kita
  // batalkan (consume) baris baru ini saja — challenge lama milik user (kalau
  // fungsi ini dipanggil dari resendChallenge) belum disentuh sama sekali,
  // jadi user tidak pernah berakhir tanpa satupun challenge yang bisa dipakai.
  const inserted = await query(
    'INSERT INTO mfa_challenges (user_id, purpose, code_hash, ref_secret_hash, expires_at) VALUES (?,?,?,?,?)',
    [user.id, purpose, hash, refSecretHash, expiresAt],
  );
  const challengeId = inserted.insertId;
  const challengeRef = buildChallengeRef(challengeId, refSecret);

  try {
    await sendOtpEmail(user.email, code);
  } catch (err) {
    // Bersihkan baris yg kodenya gagal terkirim, supaya tidak jadi "challenge
    // hantu" (ada row hidup di DB tapi tak seorang pun tahu kodenya).
    await query('UPDATE mfa_challenges SET consumed_at = NOW() WHERE id = ?', [challengeId]).catch(() => {});
    // err berasal dari nodemailer (lib pihak ketiga) — .status bisa berupa
    // apa saja yg truthy dan bukan integer HTTP valid, jadi divalidasi dulu.
    const status = Number.isInteger(err.status) ? err.status : 503;
    const wrapped = new ApiError(status, err.message || 'Gagal mengirim kode verifikasi, coba lagi');
    // Important 1: ApiError adalah instance baru, bukan `err` asli, jadi
    // tanda `expose` dari mailer.js (kalau ada) tidak ikut otomatis —
    // harus dibawa manual di sini. Hanya err.js (mailer) yang pernah
    // men-set expose=true untuk pesan buatan sendiri; error nodemailer
    // asli tidak pernah membawa tanda ini, jadi default-nya tetap masked.
    if (err.expose === true) wrapped.expose = true;
    throw wrapped;
  }

  // Baru SEKARANG invalidate challenge lama user dgn purpose yg sama (temuan
  // #4) — dilakukan SETELAH kode baru sukses terkirim, supaya tak pernah ada
  // jendela waktu di mana user sudah kehilangan challenge lama tapi yang baru
  // belum benar-benar terkirim. Tanpa langkah ini, login berulang mencetak
  // banyak challenge hidup sekaligus, masing2 dgn jatah 5 percobaan sendiri —
  // batas per-challenge jadi tak berarti (guess budget berlipat).
  //
  // "id < ?" (BUKAN "id != ?"): dua resend yg diklik dobel & barengan (temuan
  // security review putaran ke-2) masing2 insert baris baru lalu menjalankan
  // UPDATE ini. Dgn "!=", A (id1) menginvalidate id2 milik B, dan B (id2)
  // menginvalidate id1 milik A — HASIL: user kehilangan KEDUANYA, dua email
  // terkirim tapi tak satupun kode berfungsi. Karena id monoton naik, "<"
  // membuat si INSERT yg lebih baru (id lebih besar) selalu meng-invalidate
  // yg lebih lama, dan tak pernah sebaliknya — utk interleaving apa pun,
  // hasil akhirnya SELALU tepat satu baris LOGIN yg hidup: yg id-nya terbesar.
  await query(
    'UPDATE mfa_challenges SET consumed_at = NOW() WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND id < ?',
    [user.id, purpose, challengeId],
  );

  return { challengeId: challengeRef, expiresInSeconds: OTP_EXPIRY_MS / 1000 };
}

export async function verifyChallenge({ challengeId, code, allowedPurposes }) {
  if (!challengeId || !code) throw new ApiError(400, 'challengeId & code wajib');

  const challenge = await loadChallenge(challengeId, allowedPurposes);
  if (!challenge || challenge.consumed_at) {
    throw new ApiError(400, 'Kode kedaluwarsa, minta kode baru');
  }
  if (isExpired(challenge.expires_at)) {
    throw new ApiError(400, 'Kode kedaluwarsa, minta kode baru');
  }

  // Temuan #1/#2: gerbang percobaan HARUS berupa UPDATE bersyarat, bukan
  // baca-attempt_count-lalu-bandingkan-di-JS. Kalau kita cuma membandingkan
  // snapshot yg dibaca di atas, N request verifyChallenge yg barengan semua
  // melihat attempt_count yg sama SEBELUM salah satu sempat menambahnya —
  // batas OTP_MAX_ATTEMPTS efektif jadi "5 + berapa pun yg barengan", lolos
  // lintas proses PM2 sekalipun (persis skenario yg bikin kolom ini di DB,
  // bukan Map in-memory). Di sini affectedRows dari DB yg jadi wasit.
  // Increment terjadi SEBELUM bcrypt.compare, jadi verifikasi yg BERHASIL pun
  // tetap memakan satu jatah percobaan — ini disengaja, jangan di-refund.
  const gate = await query(
    'UPDATE mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = ? AND consumed_at IS NULL AND attempt_count < ?',
    [challenge.id, OTP_MAX_ATTEMPTS],
  );
  if (!gate.affectedRows) {
    // Gerbang gagal: baris sudah dikonsumsi ATAU jatah percobaan habis.
    // Baca ulang sekali lagi hanya utk memilih pesan yg tepat (429 vs 400) —
    // bukan utk keputusan keamanan, keputusan itu sudah final di UPDATE atomik di atas.
    const [recheck] = await query(
      'SELECT consumed_at, attempt_count FROM mfa_challenges WHERE id = ?', [challenge.id],
    );
    if (recheck && !recheck.consumed_at && recheck.attempt_count >= OTP_MAX_ATTEMPTS) {
      throw new ApiError(429, 'Terlalu banyak percobaan, minta kode baru');
    }
    throw new ApiError(400, 'Kode kedaluwarsa, minta kode baru');
  }

  const ok = await verifySecret(String(code), challenge.code_hash);
  if (!ok) {
    throw new ApiError(401, 'Kode salah');
  }

  // Temuan #1/#2: klaim konsumsi juga lewat UPDATE bersyarat (affectedRows sbg
  // wasit) — BUKAN dgn asumsi "consumed_at sudah dicek null di atas jadi pasti
  // aman". Cek itu snapshot yg bisa basi: verify lain yg barengan bisa saja
  // lolos gerbang percobaan + bcrypt lebih dulu & sudah mengklaim baris ini
  // duluan. Tanpa gerbang atomik di sini, satu OTP bisa mencetak dua sesi.
  const claim = await query(
    'UPDATE mfa_challenges SET consumed_at = NOW() WHERE id = ? AND consumed_at IS NULL',
    [challenge.id],
  );
  if (!claim.affectedRows) {
    throw new ApiError(400, 'Kode sudah terpakai, minta kode baru');
  }

  // Status user dibaca ULANG (bukan dari objek/cache lama) setelah konsumsi
  // berhasil diklaim — akun bisa saja di-nonaktifkan tepat di antara request
  // dikirim dan challenge dikonsumsi; keputusan aktif/tidaknya harus pakai
  // data seketika ini, bukan yg mungkin sudah basi.
  const [user] = await query('SELECT * FROM users WHERE id = ?', [challenge.user_id]);
  if (!user || user.status !== 'ACTIVE') throw new ApiError(403, 'Akun tidak aktif');

  return { user, purpose: challenge.purpose };
}

export async function resendChallenge(challengeId, allowedPurposes) {
  if (!challengeId) throw new ApiError(400, 'challengeId wajib');

  const challenge = await loadChallenge(challengeId, allowedPurposes);
  if (!challenge || challenge.consumed_at) {
    throw new ApiError(400, 'Sesi verifikasi tidak valid, silakan ulangi dari awal');
  }
  if (Date.now() - new Date(challenge.created_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
    throw new ApiError(429, 'Tunggu sebentar sebelum minta kode baru');
  }
  const [user] = await query('SELECT * FROM users WHERE id = ?', [challenge.user_id]);
  if (!user) throw new ApiError(404, 'User tidak ditemukan');

  // Temuan #5: JANGAN consume challenge lama di sini dulu. createAndSendChallenge
  // yg akan meng-invalidate-nya (temuan #4) — tapi hanya SETELAH kode baru
  // sukses terkirim (lihat komentar di sana). Kalau urutan dibalik (consume
  // dulu baru kirim, spt versi lama file ini), kegagalan SMTP akan mendampar
  // user tanpa satupun challenge yg bisa dipakai.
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

export async function issueTrustedDeviceCookie(req, res, userId) {
  const lookupId = generateDeviceLookupId();
  const secret = generateDeviceSecret();
  const hash = await hashSecret(secret);
  const expiresAt = new Date(Date.now() + DEVICE_TRUST_MS);
  await query(
    'INSERT INTO trusted_devices (user_id, lookup_id, token_hash, user_agent, expires_at) VALUES (?,?,?,?,?)',
    [userId, lookupId, hash, req.headers['user-agent'] || null, expiresAt],
  );
  res.cookie('cmw_device', buildDeviceCookieValue(lookupId, secret), {
    httpOnly: true,
    // req.secure (bukan NODE_ENV) supaya cookie tetap tersimpan browser saat
    // deploy interim di HTTP-only (belum ada domain/TLS) — cookie Secure
    // ditolak browser di koneksi non-HTTPS, membuat "ingat perangkat" gagal
    // total walau server berhasil menerbitkannya tiap login (insiden
    // produksi 2026-07-31). trust proxy sudah di-set di app.js jadi
    // req.secure ikut header X-Forwarded-Proto dari Nginx dengan benar.
    secure: req.secure,
    sameSite: 'lax',
    maxAge: DEVICE_TRUST_MS,
    path: '/api/auth',
  });
}
