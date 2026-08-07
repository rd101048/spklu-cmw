# Auto-Sync Parameter Motor ke NVS Mesin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Parameter elektrik (V-SET/I-SET/OCP/OTP/LVP) di NVS mesin otomatis menyesuaikan profil motor yang dipilih user setiap kali sesi charging dimulai, sehingga beberapa profil motor boleh berbagi slot `fw_slot` yang sama dengan nilai berbeda.

**Architecture:** Backend menulis `$SETPARAM` ke mesin tepat setelah klaim channel atomik dan **sebelum** reservasi saldo, dengan retry 3x dan deadline total 10 detik. Karena saldo belum tersentuh saat sync berjalan, kegagalan cukup ditangani dengan melepas klaim channel — tanpa logika refund. Fitur tulis parameter manual (superadmin) dihapus karena menjadi mubazir.

**Tech Stack:** Node.js 20 (ESM), Express 4, `ws`, MySQL (mysql2), `node --test` untuk unit test. Frontend React 18 + TypeScript + Vite + Tailwind + framer-motion.

## Global Constraints

- Spec acuan: `docs/superpowers/specs/2026-08-07-auto-sync-motor-params-design.md`. Menggantikan Bagian B dari `docs/superpowers/specs/2026-07-10-motor-selection-authority-design.md`.
- **Firmware ESP32 TIDAK diubah.** Tidak ada perubahan di `SPKLU_Esp32_Rev8.2/`. Mesin di lapangan tidak perlu di-flash ulang.
- **Skala register arus ×100 TIDAK diubah.** Jangan menyentuh konstanta skala di firmware maupun backend.
- **Tidak ada migrasi database.** Tabel `motor_param_audit_log` dipertahankan apa adanya, hanya berhenti ditulis.
- Rentang parameter (satu sumber kebenaran di `spklu-backend/src/services/commands.js`): `vset 1..125`, `iset 0..50`, `ocp 0.1..52`, `otp 60..120`, `lvp 10..145`, dan `ocp >= iset`.
- Retry auto-sync: **3 percobaan total**, jeda **1500 ms**, deadline total **10000 ms**.
- Semua komentar kode ditulis dalam Bahasa Indonesia, mengikuti gaya codebase yang ada.
- Branch kerja: `feat/auto-sync-motor-params` (sudah dibuat, berisi commit spec).
- Jalankan test backend dengan `npm test` dari direktori `spklu-backend`.

## File Structure

**Dibuat:**
- `spklu-backend/src/services/motorProfile.js` — validasi & normalisasi field profil motor (dipindah dari `admin.js`, ditambah validasi rentang).
- `spklu-backend/test/motorProfile.test.js` — unit test untuk di atas.

**Dimodifikasi:**
- `spklu-backend/src/services/commands.js` — export `PARAM_RANGE`/`assertParamRange`, tambah `verifyParamsApplied()`, hapus `buildGetParam()`.
- `spklu-backend/test/commands.test.js` — test `verifyParamsApplied()`, hapus test `buildGetParam`.
- `spklu-backend/src/services/sessionService.js` — tambah `syncMotorParams()`, sisipkan ke `startSession()`.
- `spklu-backend/src/routes/admin.js` — pakai `motorFields` dari modul baru, validasi koherensi di POST/PATCH, hapus 2 route parameter manual.
- `spklu-frontend/src/components/overlay.tsx` — prop `dismissible` pada `Modal`.
- `spklu-frontend/src/pages/user/Wizard.tsx` — overlay proses saat start.
- `spklu-frontend/src/pages/admin/Channels.tsx` — hapus tombol & pemakaian modal parameter.
- `tools/machine-sim/sim.js` — fault injection `SIM_SETPARAM_FAIL`.

**Dihapus:**
- `spklu-frontend/src/pages/admin/MotorParamsModal.tsx`

---

### Task 1: Modul validasi profil motor

Memindahkan `motorFields()` keluar dari Express router supaya bisa diuji, sekaligus menambahkan validasi rentang yang selama ini hanya ada di jalur tulis-ke-mesin.

**Files:**
- Modify: `spklu-backend/src/services/commands.js:23-32`
- Create: `spklu-backend/src/services/motorProfile.js`
- Create: `spklu-backend/test/motorProfile.test.js`
- Modify: `spklu-backend/src/routes/admin.js:310-348`

**Interfaces:**
- Consumes: `assertParamRange(name, value)` dari `commands.js` (di-export di task ini).
- Produces:
  - `PARAM_RANGE: Record<string, [number, number]>` dan `assertParamRange(name: string, value: number): void` — export baru dari `commands.js`.
  - `motorFields(body: object): object` — parse + validasi per-field. Melempar `Error` dengan properti `.status = 400`.
  - `assertMotorCoherent(values: object): void` — validasi lintas-field (`ocp_a >= iset_a`). Melempar `Error` dengan `.status = 400`.

- [ ] **Step 1: Export konstanta rentang dari `commands.js`**

Di `spklu-backend/src/services/commands.js`, tambahkan kata kunci `export` pada dua deklarasi yang sudah ada (baris 23 dan 27). Isi keduanya tidak diubah sama sekali.

```js
// Batas identik dengan constrain() di firmware (ADJ, — halaman Settings
// lokal), supaya remote-write tidak bisa menulis nilai yang tak akan
// pernah lolos lewat jalur fisik.
export const PARAM_RANGE = {
  vset: [1, 125], iset: [0, 50], ocp: [0.1, 52], otp: [60, 120], lvp: [10, 145],
};

export function assertParamRange(name, value) {
  const [min, max] = PARAM_RANGE[name];
  if (!(Number(value) >= min && Number(value) <= max)) {
    throw new Error(`${name} harus ${min}..${max}, dapat: ${value}`);
  }
}
```

- [ ] **Step 2: Tulis test yang gagal**

Buat file baru `spklu-backend/test/motorProfile.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { motorFields, assertMotorCoherent } from '../src/services/motorProfile.js';

const VALID = {
  brand: 'Honda', model: 'PCX', category: 'MATIC',
  fw_slot: 0, vset_v: 60, iset_a: 15, ocp_a: 16, otp_c: 65, lvp_v: 85,
};

test('motorFields meneruskan field valid apa adanya', () => {
  const f = motorFields(VALID);
  assert.equal(f.brand, 'Honda');
  assert.equal(f.fw_slot, 0);
  assert.equal(f.vset_v, 60);
  assert.equal(f.lvp_v, 85);
});

test('motorFields mengubah angka berbentuk string menjadi Number', () => {
  const f = motorFields({ ...VALID, vset_v: '60.5', fw_slot: '3' });
  assert.equal(f.vset_v, 60.5);
  assert.equal(f.fw_slot, 3);
});

test('motorFields menolak fw_slot di luar 0..9', () => {
  assert.throws(() => motorFields({ ...VALID, fw_slot: 10 }), /fw_slot/);
  assert.throws(() => motorFields({ ...VALID, fw_slot: -1 }), /fw_slot/);
  assert.throws(() => motorFields({ ...VALID, fw_slot: 1.5 }), /fw_slot/);
});

test('motorFields menolak nilai elektrik di luar rentang firmware', () => {
  assert.throws(() => motorFields({ ...VALID, vset_v: 0 }), /vset_v/);
  assert.throws(() => motorFields({ ...VALID, vset_v: 126 }), /vset_v/);
  assert.throws(() => motorFields({ ...VALID, iset_a: 51 }), /iset_a/);
  assert.throws(() => motorFields({ ...VALID, ocp_a: 53 }), /ocp_a/);
  assert.throws(() => motorFields({ ...VALID, otp_c: 59 }), /otp_c/);
  assert.throws(() => motorFields({ ...VALID, otp_c: 121 }), /otp_c/);
  assert.throws(() => motorFields({ ...VALID, lvp_v: 9 }), /lvp_v/);
  assert.throws(() => motorFields({ ...VALID, lvp_v: 146 }), /lvp_v/);
});

test('motorFields menerima nilai tepat di batas rentang', () => {
  assert.equal(motorFields({ ...VALID, vset_v: 1 }).vset_v, 1);
  assert.equal(motorFields({ ...VALID, vset_v: 125 }).vset_v, 125);
  assert.equal(motorFields({ ...VALID, otp_c: 60 }).otp_c, 60);
  assert.equal(motorFields({ ...VALID, otp_c: 120 }).otp_c, 120);
});

test('motorFields melempar error dengan status 400', () => {
  try {
    motorFields({ ...VALID, vset_v: 999 });
    assert.fail('seharusnya melempar');
  } catch (err) {
    assert.equal(err.status, 400);
  }
});

test('motorFields hanya memproses field yang dikirim (PATCH parsial)', () => {
  const f = motorFields({ brand: 'Yamaha' });
  assert.deepEqual(f, { brand: 'Yamaha' });
});

test('motorFields menormalkan is_active menjadi 1/0', () => {
  assert.equal(motorFields({ is_active: true }).is_active, 1);
  assert.equal(motorFields({ is_active: false }).is_active, 0);
});

test('assertMotorCoherent menolak ocp_a lebih kecil dari iset_a', () => {
  assert.throws(() => assertMotorCoherent({ iset_a: 20, ocp_a: 15 }), /ocp_a/);
});

test('assertMotorCoherent menerima ocp_a sama dengan atau lebih besar dari iset_a', () => {
  assert.doesNotThrow(() => assertMotorCoherent({ iset_a: 15, ocp_a: 15 }));
  assert.doesNotThrow(() => assertMotorCoherent({ iset_a: 15, ocp_a: 16 }));
});

test('assertMotorCoherent melewati pemeriksaan kalau salah satu nilai tidak ada', () => {
  assert.doesNotThrow(() => assertMotorCoherent({ iset_a: 15 }));
  assert.doesNotThrow(() => assertMotorCoherent({ ocp_a: 15 }));
  assert.doesNotThrow(() => assertMotorCoherent({}));
});
```

- [ ] **Step 3: Jalankan test untuk memastikan gagal**

Run: `cd spklu-backend && npm test`
Expected: FAIL dengan `Cannot find module ... motorProfile.js`

- [ ] **Step 4: Buat modul `motorProfile.js`**

Buat file baru `spklu-backend/src/services/motorProfile.js`:

```js
// Validasi & normalisasi field profil motor (dipakai POST/PATCH /admin/motors).
// Rentang nilai elektrik memakai konstanta yang SAMA dengan buildSetParam(),
// supaya profil yang lolos disimpan dijamin diterima firmware saat auto-sync
// di awal sesi charging (spec 2026-08-07). Dipisah dari router supaya bisa
// diuji tanpa menyeret Express.
import { assertParamRange } from './commands.js';

// Nama kolom DB -> nama parameter firmware di PARAM_RANGE.
const ELECTRIC_FIELDS = {
  vset_v: 'vset', iset_a: 'iset', ocp_a: 'ocp', otp_c: 'otp', lvp_v: 'lvp',
};

const NUMERIC_FIELDS = [
  'max_power_kw', 'batt_cap_kwh', 'fw_slot',
  'vset_v', 'iset_a', 'ocp_a', 'otp_c', 'lvp_v',
];

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export function motorFields(body) {
  const f = {};
  for (const k of ['brand', 'model', 'category']) if (body[k] !== undefined) f[k] = body[k];
  for (const k of NUMERIC_FIELDS) if (body[k] !== undefined) f[k] = Number(body[k]);
  if (body.is_active !== undefined) f.is_active = body.is_active ? 1 : 0;

  if (f.fw_slot !== undefined && !(Number.isInteger(f.fw_slot) && f.fw_slot >= 0 && f.fw_slot <= 9)) {
    throw badRequest('fw_slot harus 0..9 (slot M0..M9 firmware)');
  }

  for (const [col, param] of Object.entries(ELECTRIC_FIELDS)) {
    if (f[col] === undefined) continue;
    try {
      assertParamRange(param, f[col]);
    } catch (err) {
      // Pesan dari commands.js memakai nama parameter firmware; ganti ke nama
      // kolom supaya admin melihat nama field yang sama dengan form-nya.
      throw badRequest(err.message.replace(param, col));
    }
  }
  return f;
}

// Pemeriksaan lintas-field. Dipanggil terpisah karena PATCH parsial perlu
// digabung dulu dengan baris yang sudah ada di DB sebelum diperiksa.
export function assertMotorCoherent(values) {
  const { iset_a: iset, ocp_a: ocp } = values;
  if (iset === undefined || ocp === undefined || iset === null || ocp === null) return;
  if (Number(ocp) < Number(iset)) {
    throw badRequest(`ocp_a (${ocp}) harus >= iset_a (${iset})`);
  }
}
```

- [ ] **Step 5: Jalankan test untuk memastikan lulus**

Run: `cd spklu-backend && npm test`
Expected: PASS — semua test di `motorProfile.test.js` hijau, test lama tetap hijau.

- [ ] **Step 6: Pakai modul baru di `admin.js`**

Di `spklu-backend/src/routes/admin.js`, tambahkan import setelah baris import `commands.js` yang sudah ada:

```js
import { motorFields, assertMotorCoherent } from '../services/motorProfile.js';
```

Hapus seluruh definisi `function motorFields(body) { ... }` (baris 310-321) karena sudah pindah ke modul.

Ganti route POST `/motors` (baris 323-336) menjadi:

```js
adminRouter.post('/motors', async (req, res, next) => {
  try {
    const f = motorFields(req.body || {});
    for (const k of ['brand', 'model', 'fw_slot', 'vset_v', 'iset_a', 'ocp_a', 'otp_c', 'lvp_v']) {
      if (f[k] === undefined) return res.status(400).json({ error: `${k} wajib diisi` });
    }
    assertMotorCoherent(f);
    const cols = Object.keys(f);
    const r = await query(
      `INSERT INTO motor_profiles (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      Object.values(f),
    );
    res.status(201).json({ id: r.insertId });
  } catch (err) { next(err); }
});
```

Ganti route PATCH `/motors/:id` (baris 338-348) menjadi:

```js
adminRouter.patch('/motors/:id', async (req, res, next) => {
  try {
    const f = motorFields(req.body || {});
    if (!Object.keys(f).length) return res.status(400).json({ error: 'Tidak ada field' });

    // PATCH parsial: gabung dulu dengan nilai yang tersimpan sebelum memeriksa
    // aturan lintas-field, supaya menurunkan ocp_a saja tidak bisa menghasilkan
    // profil ocp < iset yang nanti ditolak mesin saat user mulai charging.
    const [existing] = await query('SELECT * FROM motor_profiles WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Profil motor tidak ditemukan' });
    assertMotorCoherent({ ...existing, ...f });

    await query(
      `UPDATE motor_profiles SET ${Object.keys(f).map((k) => `${k}=?`).join(',')} WHERE id=?`,
      [...Object.values(f), req.params.id],
    );
    res.json({ ok: true });
  } catch (err) { next(err); }
});
```

- [ ] **Step 7: Pastikan tidak ada sisa referensi lama**

Run: `cd spklu-backend && grep -n "function motorFields" src/routes/admin.js`
Expected: tidak ada output (exit code 1) — definisi lama sudah terhapus.

Run: `cd spklu-backend && node -e "import('./src/routes/admin.js').then(() => console.log('OK'))"`
Expected: `OK` — modul termuat tanpa error import.

- [ ] **Step 8: Commit**

```bash
git add spklu-backend/src/services/commands.js spklu-backend/src/services/motorProfile.js spklu-backend/test/motorProfile.test.js spklu-backend/src/routes/admin.js
git commit -m "feat(admin): validasi rentang parameter saat simpan profil motor"
```

---

### Task 2: Fungsi verifikasi hasil tulis parameter

Fungsi murni pembanding nilai yang dikirim vs nilai yang dikonfirmasi firmware. Dipisah supaya bisa diuji tanpa mesin/DB.

**Files:**
- Modify: `spklu-backend/src/services/commands.js` (tambah di bawah `buildSetParam`)
- Modify: `spklu-backend/test/commands.test.js`

**Interfaces:**
- Consumes: tidak ada dari task sebelumnya.
- Produces: `verifyParamsApplied(sent: {vset,iset,ocp,otp,lvp}, confirmed: object|null): boolean` — `true` bila semua nilai cocok dalam toleransi.

- [ ] **Step 1: Tulis test yang gagal**

Tambahkan di akhir `spklu-backend/test/commands.test.js`, dan tambahkan `verifyParamsApplied` ke daftar import di baris 3-7 file tersebut:

```js
test('verifyParamsApplied menerima balasan yang identik', () => {
  const sent = { vset: 60, iset: 15, ocp: 16, otp: 65, lvp: 85 };
  assert.equal(verifyParamsApplied(sent, { vset: 60, iset: 15, ocp: 16, otp: 65, lvp: 85 }), true);
});

test('verifyParamsApplied menerima balasan berbentuk string toFixed(2) dari firmware', () => {
  const sent = { vset: 60, iset: 15, ocp: 16, otp: 65, lvp: 85 };
  const confirmed = { vset: '60.00', iset: '15.00', ocp: '16.00', otp: 65, lvp: '85.00' };
  assert.equal(verifyParamsApplied(sent, confirmed), true);
});

test('verifyParamsApplied menerima selisih dalam toleransi 0.01', () => {
  const sent = { vset: 60.30, iset: 15, ocp: 16, otp: 65, lvp: 85 };
  assert.equal(verifyParamsApplied(sent, { vset: 60.31, iset: 15, ocp: 16, otp: 65, lvp: 85 }), true);
  assert.equal(verifyParamsApplied(sent, { vset: 60.29, iset: 15, ocp: 16, otp: 65, lvp: 85 }), true);
});

test('verifyParamsApplied menolak selisih di luar toleransi', () => {
  const sent = { vset: 60, iset: 15, ocp: 16, otp: 65, lvp: 85 };
  assert.equal(verifyParamsApplied(sent, { vset: 71, iset: 15, ocp: 16, otp: 65, lvp: 85 }), false);
  assert.equal(verifyParamsApplied(sent, { vset: 60.05, iset: 15, ocp: 16, otp: 65, lvp: 85 }), false);
  assert.equal(verifyParamsApplied(sent, { vset: 60, iset: 15, ocp: 16, otp: 66, lvp: 85 }), false);
});

test('verifyParamsApplied menolak balasan yang tidak lengkap atau kosong', () => {
  const sent = { vset: 60, iset: 15, ocp: 16, otp: 65, lvp: 85 };
  assert.equal(verifyParamsApplied(sent, null), false);
  assert.equal(verifyParamsApplied(sent, undefined), false);
  assert.equal(verifyParamsApplied(sent, {}), false);
  assert.equal(verifyParamsApplied(sent, { vset: 60, iset: 15, ocp: 16, otp: 65 }), false);
  assert.equal(verifyParamsApplied(sent, { vset: 60, iset: 15, ocp: 16, otp: 65, lvp: null }), false);
});
```

- [ ] **Step 2: Jalankan test untuk memastikan gagal**

Run: `cd spklu-backend && npm test`
Expected: FAIL dengan `verifyParamsApplied is not a function` (atau error import).

- [ ] **Step 3: Implementasi `verifyParamsApplied`**

Tambahkan di `spklu-backend/src/services/commands.js`, tepat setelah fungsi `buildSetParam`:

```js
// Perbandingan dilakukan dalam satuan "centi" (nilai x100 dibulatkan) supaya
// bebas dari galat floating point — firmware mengirim balasan hasil toFixed(2),
// jadi selisih 1 centi setara toleransi 0.01. OTP dibandingkan sebagai integer
// karena firmware menyimpannya bulat (derajat Celsius).
const centi = (x) => Math.round(Number(x) * 100);

export function verifyParamsApplied(sent, confirmed) {
  if (!confirmed || typeof confirmed !== 'object') return false;
  for (const k of ['vset', 'iset', 'ocp', 'otp', 'lvp']) {
    const got = Number(confirmed[k]);
    if (confirmed[k] === null || confirmed[k] === undefined || !Number.isFinite(got)) return false;
    if (k === 'otp') {
      if (Math.round(Number(sent[k])) !== Math.round(got)) return false;
    } else if (Math.abs(centi(sent[k]) - centi(got)) > 1) {
      return false;
    }
  }
  return true;
}
```

- [ ] **Step 4: Jalankan test untuk memastikan lulus**

Run: `cd spklu-backend && npm test`
Expected: PASS — semua test hijau.

- [ ] **Step 5: Commit**

```bash
git add spklu-backend/src/services/commands.js spklu-backend/test/commands.test.js
git commit -m "feat(commands): verifikasi balasan setparam dari firmware"
```

---

### Task 3: Auto-sync parameter di `startSession()`

Inti fitur. Menyisipkan langkah tulis+verifikasi parameter ke alur start, di posisi yang membuat kegagalan aman dibatalkan tanpa refund.

**Files:**
- Modify: `spklu-backend/src/services/sessionService.js:1-10` (import), `:92-101` (alur start)

**Interfaces:**
- Consumes: `verifyParamsApplied()` dari Task 2, `buildSetParam()` dari `commands.js`.
- Produces: `syncMotorParams(deviceId, deviceCh, profile)` — fungsi internal modul (tidak di-export). Melempar `ApiError(502)` bila gagal setelah retry, atau `ApiError(422)` bila profil di DB di luar rentang firmware.

- [ ] **Step 1: Tambah import dan konstanta**

Di `spklu-backend/src/services/sessionService.js`, ubah blok import dari `commands.js` (baris 6-8) menjadi:

```js
import {
  buildSelect, buildAuth, buildStart, buildStop, buildDeauth, buildClear,
  buildSetParam, verifyParamsApplied, CH_STATE,
} from './commands.js';
```

Tambahkan konstanta dan helper tepat di bawah kelas `ApiError` (setelah baris 15):

```js
// Auto-sync parameter motor (spec 2026-08-07). sendToDevice punya timeout 5 s
// per perintah, jadi 3x timeout beruntun = ~18 s — terlalu lama untuk operasi
// yang ditunggu user di layar. Deadline total memotongnya di 10 s.
const PARAM_SYNC_ATTEMPTS = 3;
const PARAM_SYNC_GAP_MS = 1500;
const PARAM_SYNC_DEADLINE_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
```

- [ ] **Step 2: Implementasi `syncMotorParams()`**

Tambahkan fungsi ini tepat sebelum `export async function startSession(...)` (sebelum baris 18):

```js
// Tulis parameter elektrik profil motor ke slot NVS mesin, lalu verifikasi
// balasan firmware. DB adalah sumber kebenaran; NVS mesin hanya cache yang
// di-refresh setiap sesi — ini yang membuat beberapa profil motor boleh
// berbagi fw_slot yang sama dengan nilai berbeda.
async function syncMotorParams(deviceId, deviceCh, profile) {
  const wanted = {
    vset: profile.vset_v, iset: profile.iset_a, ocp: profile.ocp_a,
    otp: profile.otp_c, lvp: profile.lvp_v,
  };

  let line;
  try {
    line = buildSetParam(deviceCh, profile.fw_slot, wanted);
  } catch (err) {
    // Profil tersimpan di luar rentang yang firmware terima — retry percuma.
    throw new ApiError(422, `Profil motor tidak valid untuk mesin: ${err.message}`);
  }

  const deadline = Date.now() + PARAM_SYNC_DEADLINE_MS;
  let lastErr = 'tidak diketahui';

  for (let attempt = 1; attempt <= PARAM_SYNC_ATTEMPTS; attempt += 1) {
    try {
      const reply = await sendToDevice(deviceId, line);
      const json = JSON.parse(String(reply).slice('#OK setparam '.length));
      if (verifyParamsApplied(wanted, json.new)) return;
      lastErr = 'nilai konfirmasi mesin tidak cocok';
    } catch (err) {
      lastErr = err.message;
    }
    const isLast = attempt === PARAM_SYNC_ATTEMPTS;
    const noTimeLeft = Date.now() + PARAM_SYNC_GAP_MS >= deadline;
    if (isLast || noTimeLeft) break;
    await sleep(PARAM_SYNC_GAP_MS);
  }

  throw new ApiError(502, `Gagal menyiapkan parameter charger: ${lastErr}`);
}
```

- [ ] **Step 3: Sisipkan ke alur `startSession()`**

Di `spklu-backend/src/services/sessionService.js`, sisipkan blok berikut **setelah** definisi `releaseClaim` (setelah baris 61) dan **sebelum** komentar `// Reservasi saldo + insert sesi` (baris 63):

```js
  // Sinkron parameter elektrik SEBELUM saldo direservasi. Di titik ini channel
  // sudah terkunci (tidak bisa diserobot sesi lain) tapi saldo belum tersentuh,
  // sehingga kegagalan cukup ditangani dengan melepas klaim — tanpa refund.
  // Firmware masih IDLE/SELECT di sini, jadi interlock CHARGING tidak menolak.
  const ch = channel.device_ch;
  try {
    const st0 = getDevice(channel.dev_id)?.lastState?.ch?.find((x) => x.ch === ch)?.st;
    if (st0 === CH_STATE.DONE) await sendToDevice(channel.dev_id, buildClear(ch));
    await syncMotorParams(channel.dev_id, ch, profile);
  } catch (err) {
    await releaseClaim();
    throw err;
  }
```

- [ ] **Step 4: Hapus deklarasi `ch` dan `$CLEAR` yang lama**

Blok lama (baris 92-101) sekarang punya `const ch` duplikat dan `$CLEAR` yang sudah dipindah. Ganti seluruh blok tersebut menjadi:

```js
  // Kirim rangkaian perintah. Bila gagal, JANGAN langsung refund (audit H1):
  // #OK bisa hilang padahal firmware sudah mengisi. Verifikasi dulu via $STATUS.
  // Catatan: $CLEAR dan $SETPARAM sudah dijalankan sebelum reservasi saldo.
  try {
    await sendToDevice(channel.dev_id, buildSelect(ch, profile.fw_slot, `${profile.brand} ${profile.model}`));
    await sendToDevice(channel.dev_id, buildAuth(ch, sid, limitType, limitValue));
    await sendToDevice(channel.dev_id, buildStart(ch));
  } catch (err) {
```

Sisa blok `catch` (baris 103-116) tidak diubah.

- [ ] **Step 5: Verifikasi sintaks dan tidak ada deklarasi ganda**

Run: `cd spklu-backend && node --check src/services/sessionService.js && grep -c "const ch = channel.device_ch" src/services/sessionService.js`
Expected: tidak ada error sintaks, dan hitungan `1` (bukan 2).

- [ ] **Step 6: Jalankan seluruh test**

Run: `cd spklu-backend && npm test`
Expected: PASS — semua test lama tetap hijau (perubahan ini tidak punya unit test langsung; diuji di Task 6).

- [ ] **Step 7: Commit**

```bash
git add spklu-backend/src/services/sessionService.js
git commit -m "feat(session): auto-sync parameter motor ke mesin saat start charging"
```

---

### Task 4: Hapus fitur tulis parameter manual

Setelah auto-sync bekerja, jalur manual menjadi mubazir. Menghapusnya sekaligus menghilangkan bug "tanpa try/catch" di modal frontend.

**Files:**
- Modify: `spklu-backend/src/routes/admin.js:205-297` (hapus 2 route), baris 8 (import)
- Modify: `spklu-backend/src/services/commands.js:70-74` (hapus `buildGetParam`)
- Modify: `spklu-backend/test/commands.test.js` (hapus test `buildGetParam`)
- Delete: `spklu-frontend/src/pages/admin/MotorParamsModal.tsx`
- Modify: `spklu-frontend/src/pages/admin/Channels.tsx:9,81,110`

**Interfaces:**
- Consumes: tidak ada.
- Produces: tidak ada API baru. Endpoint `GET/POST /api/admin/channels/:id/params*` tidak lagi tersedia.

- [ ] **Step 1: Hapus dua route parameter manual di backend**

Di `spklu-backend/src/routes/admin.js`, hapus seluruh blok dari baris 205 (komentar `// ===== Parameter Motor per-slot (SUPERADMIN) — remote V/I write =====`) sampai baris 297 (penutup `});` route POST `/channels/:id/params`).

Ubah baris import 8 dari:

```js
import { buildGetParam, buildSetParam } from '../services/commands.js';
```

menjadi — dihapus seluruhnya, karena `admin.js` tidak lagi memakai builder perintah apa pun setelah kedua route hilang.

- [ ] **Step 2: Verifikasi tidak ada sisa referensi**

Run: `cd spklu-backend && grep -n "buildSetParam\|buildGetParam\|motor_param_audit_log\|channels/:id/params" src/routes/admin.js`
Expected: tidak ada output (exit code 1).

Run: `cd spklu-backend && grep -rn "sendToDevice\|isDeviceOnline" src/routes/admin.js`
Expected: ada output — `isDeviceOnline`/`sendToDevice` mungkin masih dipakai route lain. Bila TIDAK ada output sama sekali, hapus juga baris import `import { isDeviceOnline, sendToDevice } from '../realtime/deviceHub.js';`.

- [ ] **Step 3: Hapus `buildGetParam` dari `commands.js`**

Di `spklu-backend/src/services/commands.js`, hapus fungsi berikut (baris 70-74) beserta baris kosong di bawahnya:

```js
export function buildGetParam(ch, slot) {
  assertChannel(ch);
  assertSlot(slot);
  return `$GETPARAM,${ch},${slot}`;
}
```

`assertSlot` tetap dipertahankan karena masih dipakai `buildSetParam`.

- [ ] **Step 4: Hapus test `buildGetParam`**

Di `spklu-backend/test/commands.test.js`, hapus `buildGetParam` dari daftar import di baris 3-7, dan hapus semua blok `test(...)` yang memanggil `buildGetParam`.

Run: `cd spklu-backend && grep -n "buildGetParam" test/commands.test.js`
Expected: tidak ada output (exit code 1).

- [ ] **Step 5: Jalankan test backend**

Run: `cd spklu-backend && npm test`
Expected: PASS — semua test hijau.

- [ ] **Step 6: Hapus modal dan tombolnya di frontend**

Hapus file:

```bash
git rm spklu-frontend/src/pages/admin/MotorParamsModal.tsx
```

Di `spklu-frontend/src/pages/admin/Channels.tsx`, lakukan enam suntingan berikut.

Baris 2 — `SlidersHorizontal` hanya dipakai tombol yang dihapus:

```tsx
import { Wrench } from 'lucide-react';
```

Baris 8 dan 9 — hapus kedua baris ini seluruhnya (`user` hanya dipakai untuk gating tombol yang dihapus):

```tsx
import { useAuth } from '../../lib/auth';
import { MotorParamsModal } from './MotorParamsModal';
```

Baris 31 dan 32 — hapus kedua baris ini seluruhnya:

```tsx
  const [editingParams, setEditingParams] = useState<ChannelRow | null>(null);
  const { user } = useAuth();
```

Baris 81-90 — hapus seluruh blok tombol berikut, sehingga di dalam `<div className="flex flex-wrap gap-2">` hanya tersisa tombol Maintenance:

```tsx
                  {user?.role === 'SUPERADMIN' && (
                    <button
                      onClick={() => setEditingParams(ch)}
                      disabled={ch.status === 'CHARGING'}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-surface-sunken px-3 py-2 text-[12px] font-bold text-ink-600 transition-colors hover:bg-cmw-100 hover:text-cmw-700 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <SlidersHorizontal size={13} />
                      Parameter Motor
                    </button>
                  )}
```

Baris 109-116 — hapus seluruh blok berikut beserta baris kosong di atasnya:

```tsx
      {editingParams && (
        <MotorParamsModal
          channelId={editingParams.id}
          channelLabel={`CH ${editingParams.device_ch} — ${editingParams.machine_name ?? 'mesin'}`}
          open={editingParams !== null}
          onClose={() => setEditingParams(null)}
        />
      )}
```

- [ ] **Step 7: Verifikasi frontend tetap kompilasi**

Run: `cd spklu-frontend && npx tsc --noEmit`
Expected: tidak ada error. Bila muncul error "declared but never read", hapus deklarasi/import yang disebutkan lalu jalankan ulang sampai bersih.

Run: `cd spklu-frontend && grep -rn "MotorParamsModal\|channels/.*params" src/`
Expected: tidak ada output (exit code 1).

- [ ] **Step 8: Commit**

```bash
git add -A spklu-backend/src spklu-backend/test spklu-frontend/src
git commit -m "refactor: hapus fitur tulis parameter motor manual (digantikan auto-sync)"
```

---

### Task 5: Overlay proses di wizard user

Memberi umpan balik visual selama tulis+verifikasi berlangsung (bisa sampai 10 detik), plus pesan gagal yang menegaskan saldo tidak terpotong.

**Files:**
- Modify: `spklu-frontend/src/components/overlay.tsx:14-16,33-34,61,75-84`
- Modify: `spklu-frontend/src/pages/user/Wizard.tsx:121-144,437-439`

**Interfaces:**
- Consumes: `Modal` dari `components/overlay.tsx`, `PulseWave` dari `components/motion.tsx`.
- Produces: prop baru `dismissible?: boolean` pada `Modal` (default `true`, backward-compatible).

- [ ] **Step 1: Tambah prop `dismissible` ke `Modal`**

Di `spklu-frontend/src/components/overlay.tsx`, ubah signature (baris 14-16) menjadi:

```tsx
export function Modal({
  open, onClose, title, children, wide, dismissible = true,
}: {
  open: boolean; onClose: () => void; title: string; children: ReactNode;
  wide?: boolean; dismissible?: boolean;
}) {
```

Simpan nilai terbaru di ref supaya effect tidak perlu bergantung padanya — tambahkan tepat di bawah `onCloseRef.current = onClose;` (setelah baris 23):

```tsx
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
```

Ubah handler Escape (baris 34) menjadi:

```tsx
      if (e.key === 'Escape') { if (dismissibleRef.current) onCloseRef.current(); return; }
```

Ubah klik latar (baris 61) menjadi:

```tsx
          onMouseDown={(e) => { if (dismissible && e.target === e.currentTarget) onClose(); }}
```

Ubah header (baris 75-84) supaya tombol tutup disembunyikan saat tidak dismissible:

```tsx
            <div className="mb-5 flex items-center justify-between">
              <h2 className="font-display text-[17px] font-bold">{title}</h2>
              {dismissible && (
                <button
                  onClick={onClose}
                  aria-label="Tutup dialog"
                  className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl text-ink-600 transition-colors hover:bg-surface-sunken hover:text-ink-900"
                >
                  <X size={18} />
                </button>
              )}
            </div>
```

- [ ] **Step 2: Tambah state tahapan di `Wizard.tsx`**

Di `spklu-frontend/src/pages/user/Wizard.tsx`, tambahkan state tepat di bawah `const [starting, setStarting] = useState(false);` (baris 47):

```tsx
  const [prepStage, setPrepStage] = useState(0);
```

Tambahkan konstanta di luar komponen, tepat setelah deklarasi `STEPS` di baris 20:

```tsx
// Label indikatif untuk overlay "menyiapkan charger". Backend hanya satu
// panggilan, jadi tahapan digerakkan timer lokal mengikuti urutan nyata di
// sessionService: $CLEAR -> $SETPARAM -> verifikasi -> retry. Dijamin
// berakhir <= ~10 detik karena deadline auto-sync di backend.
const PREP_STAGES = [
  'Menghubungkan ke charger…',
  'Menulis parameter motor ke mesin…',
  'Memverifikasi parameter…',
  'Mencoba ulang, mohon tunggu…',
];
const PREP_STAGE_AT_MS = [0, 1500, 4000, 6500];
```

Tambahkan effect untuk menjalankan tahapan, tepat di bawah deklarasi state (setelah `prepStage`):

```tsx
  useEffect(() => {
    if (!starting) { setPrepStage(0); return; }
    const timers = PREP_STAGE_AT_MS.slice(1).map((ms, i) =>
      setTimeout(() => setPrepStage(i + 1), ms));
    return () => timers.forEach(clearTimeout);
  }, [starting]);
```

- [ ] **Step 3: Perbarui pesan gagal di `startSession`**

Di `spklu-frontend/src/pages/user/Wizard.tsx`, ganti blok `catch` pada fungsi `startSession` (baris 139-141) menjadi:

```tsx
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // Kegagalan saat menyiapkan parameter terjadi SEBELUM saldo direservasi
      // di backend, jadi aman menegaskan saldo utuh — mencegah user panik.
      setError(msg.includes('parameter charger')
        ? 'Charger gagal disiapkan. Saldo Anda tidak terpotong. Silakan coba lagi atau pilih charger lain.'
        : msg || 'Gagal memulai sesi');
    } finally {
```

- [ ] **Step 4: Render overlay**

Di `spklu-frontend/src/pages/user/Wizard.tsx`, ganti tombol di baris 437-439 menjadi tombol yang tidak lagi memakai prop `loading` (spinner digantikan overlay), lalu tambahkan overlay setelahnya:

```tsx
              <Button variant="energy" disabled={starting} onClick={startSession}>
                <Zap size={16} /> Mulai sekarang
              </Button>
```

Tambahkan blok berikut di akhir file, tepat setelah `</AnimatePresence>` dan sebelum `</div>` penutup elemen root (baris 558-561):

```tsx
      <Modal open={starting} onClose={() => {}} title="Menyiapkan charger" dismissible={false}>
        <div className="flex flex-col items-center gap-5 py-4 text-center" role="status" aria-live="polite">
          <span className="relative flex h-20 w-20 items-center justify-center rounded-2xl bg-sky-100/60">
            <PulseWave />
            <Zap size={28} className="text-energy-600" />
          </span>
          <p className="text-sm font-bold">{PREP_STAGES[prepStage]}</p>
          <p className="text-[12.5px] font-medium leading-relaxed text-ink-400">
            Parameter motor sedang ditulis ke mesin. Mohon jangan tutup halaman ini.
          </p>
        </div>
      </Modal>
```

`Modal` sudah diimpor di baris 16. `PulseWave` belum — ubah baris 15 menjadi:

```tsx
import { BoltRain, Confetti, PulseWave } from '../../components/motion';
```

- [ ] **Step 5: Verifikasi kompilasi**

Run: `cd spklu-frontend && npx tsc --noEmit`
Expected: tidak ada error.

Run: `cd spklu-frontend && npm run build`
Expected: build sukses tanpa error.

- [ ] **Step 6: Commit**

```bash
git add spklu-frontend/src/components/overlay.tsx spklu-frontend/src/pages/user/Wizard.tsx
git commit -m "feat(wizard): overlay proses saat menyiapkan parameter charger"
```

---

### Task 6: Fault injection simulator + uji integrasi

Membuktikan jalur retry dan pembatalan benar-benar bekerja, serta skenario inti: dua motor berbeda di slot yang sama.

**Files:**
- Modify: `tools/machine-sim/sim.js:1-20` (env), `:158-172` (handler `$SETPARAM`)

**Interfaces:**
- Consumes: alur `startSession()` dari Task 3.
- Produces: env var `SIM_SETPARAM_FAIL=<n>` — sim membalas `#ERR setparam_fail` untuk `n` permintaan `$SETPARAM` pertama, lalu normal.

- [ ] **Step 1: Tambah fault injection ke simulator**

Di `tools/machine-sim/sim.js`, tambahkan setelah baris 18 (`const TRIAL_AFTER_S = ...`):

```js
// Fault injection untuk menguji retry auto-sync parameter (spec 2026-08-07):
// n permintaan $SETPARAM pertama dibalas #ERR, sisanya normal.
let setparamFailLeft = Number(process.env.SIM_SETPARAM_FAIL || 0);
```

Di handler `$SETPARAM`, tambahkan pemeriksaan tepat setelah baris 162 (`if (ch[c].state === ST.CHARGING) return send('#ERR ch_charging');`):

```js
    if (setparamFailLeft > 0) {
      setparamFailLeft -= 1;
      return send('#ERR setparam_fail');
    }
```

Perbarui juga komentar `// Pakai:` di baris 9-10 agar menyebut env baru:

```js
// Pakai:  node sim.js  (env: SIM_WS_URL, SIM_DEVICE_KEY, SIM_MODE=ONLINE|OFFLINE,
//                       SIM_POWER_W=1200, SIM_SPEEDUP=1, SIM_TRIAL_AFTER_S,
//                       SIM_SETPARAM_FAIL=0)
```

- [ ] **Step 2: Verifikasi sintaks simulator**

Run: `node --check tools/machine-sim/sim.js`
Expected: tidak ada output (sintaks valid).

- [ ] **Step 3: Commit perubahan simulator**

```bash
git add tools/machine-sim/sim.js
git commit -m "test(sim): fault injection SIM_SETPARAM_FAIL untuk uji retry auto-sync"
```

- [ ] **Step 4: Jalankan skenario integrasi**

Prasyarat: MySQL berjalan dengan skema terkini, backend dijalankan lokal (`cd spklu-backend && npm run dev`), dan simulator terhubung memakai `SIM_DEVICE_KEY` milik salah satu device di tabel `devices`.

Jalankan empat skenario berikut dan catat hasilnya:

| # | Perintah simulator | Aksi | Harapan |
|---|---|---|---|
| 1 | `SIM_SETPARAM_FAIL=0 node tools/machine-sim/sim.js` | Mulai charging dari wizard | Sesi jalan; log sim menampilkan `$SETPARAM` dengan nilai sesuai profil di DB |
| 2 | `SIM_SETPARAM_FAIL=2 node tools/machine-sim/sim.js` | Mulai charging | Sesi tetap jalan setelah ~3 detik; overlay sempat menampilkan tahap "Menulis parameter…" |
| 3 | `SIM_SETPARAM_FAIL=99 node tools/machine-sim/sim.js` | Mulai charging | Sesi batal; pesan "Saldo Anda tidak terpotong"; `channels.status` kembali `READY`; saldo user tidak berubah; tidak ada baris baru di `sessions` |
| 4 | `SIM_SETPARAM_FAIL=0 node tools/machine-sim/sim.js` | Buat 2 profil motor berbeda dengan `fw_slot` sama (mis. keduanya M0, satu `vset_v=60`, satu `vset_v=71`), charging bergantian | Nilai `$SETPARAM` yang diterima sim berubah mengikuti profil yang dipilih di setiap sesi |

Verifikasi skenario 3 lewat SQL:

```sql
SELECT status, current_session_id FROM channels WHERE id = <channelId>;
SELECT balance FROM users WHERE id = <userId>;
SELECT COUNT(*) FROM sessions WHERE user_id = <userId> AND start_time > NOW() - INTERVAL 5 MINUTE;
```

Expected: `status='READY'`, `current_session_id` NULL, saldo sama seperti sebelum percobaan, hitungan sesi `0`.

Skenario 4 adalah pembuktian inti bahwa masalah asli (71V nyangkut padahal admin set 60V) sudah selesai.

- [ ] **Step 5: Verifikasi di hardware nyata**

Di mesin fisik: buat profil motor dengan `vset_v = 60`, mulai charging dari aplikasi, lalu **ukur tegangan output dengan multimeter**. Harapan: ~60 V, bukan nilai lama yang tersimpan di NVS slot tersebut.

Catatan: jangan mengubah konstanta skala arus (×100) apa pun hasilnya — skala saat ini sudah terverifikasi benar.

- [ ] **Step 6: Commit catatan hasil uji**

Tambahkan ringkasan hasil keempat skenario dan hasil ukur multimeter ke bagian bawah file spec `docs/superpowers/specs/2026-08-07-auto-sync-motor-params-design.md` di bawah judul `## Hasil verifikasi`, lalu:

```bash
git add docs/superpowers/specs/2026-08-07-auto-sync-motor-params-design.md
git commit -m "docs: catat hasil verifikasi auto-sync parameter motor"
```
