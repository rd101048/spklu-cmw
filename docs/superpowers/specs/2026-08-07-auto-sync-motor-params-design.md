# Auto-Sync Parameter Motor ke NVS Mesin Saat Start Charging

Status: disetujui, siap masuk tahap plan.

Menggantikan Bagian B (B3 & B4) dari
`2026-07-10-motor-selection-authority-design.md`.

## Konteks

Spec `2026-07-10` poin 4 sudah mengidentifikasi masalah ini:

> Parameter elektrik (V-SET, I-SET, OCP, OTP, LVP) untuk tiap slot M0-M9
> **hanya ada di NVS lokal mesin** — kolom serupa di tabel `motor_profiles`
> web murni referensi/dokumentasi. Kalau admin tambah motor baru di web
> dengan `fw_slot` tertentu tapi NVS slot itu belum disesuaikan manual di
> HMI, mesin tetap charge pakai parameter LAMA.

Solusi waktu itu adalah fitur **manual** "Parameter Motor" (superadmin
menulis ke slot lewat `POST /api/admin/channels/:id/params`). Fitur itu
menutup gap-nya, tapi hanya kalau admin ingat menjalankannya — dan tidak
menyelesaikan kasus **satu slot dipakai beberapa profil motor berbeda**.

Masalah nyata yang dilaporkan (2026-08-07): admin membuat profil motor baru
di slot M9 dengan V-SET 60V, tapi saat user charging mesin tetap memakai
71V — nilai lama yang tersimpan di NVS. Ini karena `startSession()` hanya
mengirim `$SELECT,<ch>,9` (pilih slot), dan firmware sengaja tidak menerima
parameter elektrik lewat `$SELECT` (lihat komentar `.ino:2047-2049`).

## Tujuan

Parameter elektrik di NVS mesin **selalu menyesuaikan profil motor yang
dipilih user**, otomatis, setiap kali sesi charging dimulai. Beberapa profil
motor boleh berbagi nomor slot yang sama (mis. tiga motor berbeda sama-sama
`fw_slot = 0`) dengan parameter berbeda-beda, dan mesin akan selalu memakai
parameter milik profil yang benar-benar dipilih.

Database menjadi **sumber kebenaran** parameter elektrik; NVS mesin menjadi
cache yang di-refresh tiap sesi.

## Keputusan desain

| # | Keputusan | Alasan |
|---|---|---|
| 1 | Sync saat **start charging**, bukan saat admin simpan profil | Tidak bergantung mesin sedang online saat admin mengedit; tidak butuh antrean/retry lintas waktu |
| 2 | Gagal → **retry 3x** (jeda 1,5 detik) dengan deadline total 10 detik | Toleran gangguan komunikasi sesaat tanpa membuat user menunggu tak terbatas |
| 3 | **Selalu tulis + verifikasi**, tidak cek-dulu-baru-tulis | Lebih sederhana dan predictable; siklus tulis NVS jauh di bawah batas umur flash |
| 4 | Auto-sync **tidak** dicatat ke `motor_param_audit_log` | Menghindari satu baris audit per sesi charging; riwayat sesi sudah tercatat di `sessions` |
| 5 | Fitur manual "Parameter Motor" **dihapus** | Menjadi mubazir; commissioning fisik tetap bisa lewat halaman Settings/ADJ di layar Nextion |
| 6 | Tabel `motor_param_audit_log` **dipertahankan, berhenti ditulis** | Riwayat penulisan manual lama tetap tersimpan untuk forensik; nol risiko migrasi |
| 7 | Validasi rentang ditambahkan saat admin **simpan profil** | Kesalahan input ketahuan saat menyimpan, bukan saat user gagal charging |

## Bagian 1 — Alur baru `startSession()`

Perubahan terpusat di `spklu-backend/src/services/sessionService.js:18-101`.

Urutan baru:

| # | Langkah | Status |
|---|---|---|
| 1 | Validasi mode/target, ambil channel & profil motor | sudah ada |
| 2 | Klaim channel atomik (`READY` → `CHARGING`) | sudah ada |
| 3 | `$CLEAR` bila firmware masih di state `DONE` | **dipindah ke sini** dari langkah 6 |
| 4 | `$SETPARAM` + retry — tulis parameter profil ke slot `fw_slot` | **BARU** |
| 5 | Reservasi saldo + insert `sessions` (transaksi DB) | sudah ada |
| 6 | `$SELECT` → `$AUTH` → `$START` | sudah ada |

### Kenapa SETPARAM diletakkan antara langkah 2 dan 5

- Setelah klaim, channel sudah terkunci — tidak ada sesi lain yang bisa
  menyerobot dan menulis parameter berbeda di tengah proses.
- Saldo belum tersentuh. Kalau SETPARAM gagal, cukup panggil `releaseClaim()`
  yang sudah ada lalu lempar error. **Tidak perlu logika refund sama sekali.**
- Firmware masih di state `IDLE`/`SELECT`, sehingga interlock `CHARGING` di
  `.ino:2078` tidak menolak perintah. `$CLEAR` dinaikkan ke langkah 3 supaya
  state `DONE` sisa sesi sebelumnya sudah bersih sebelum SETPARAM dikirim.

### Fungsi baru `syncMotorParams(deviceId, deviceCh, profile)`

Ditempatkan di `sessionService.js`.

1. Bangun perintah lewat `buildSetParam()` yang **sudah ada**
   (`commands.js:76`) — validasi rentang dan aturan `ocp >= iset` otomatis
   ikut terpakai, tanpa duplikasi logika.
2. Kirim via `sendToDevice()`, tunggu balasan `#OK setparam {json}`.
3. Verifikasi: parse `json.new`, bandingkan dengan nilai yang dikirim
   memakai `verifyParamsApplied()` (lihat Bagian 4). Tidak cocok dihitung
   sebagai kegagalan dan masuk hitungan retry.
4. Retry maksimal **3 percobaan total**, jeda **1500 ms**, dengan **deadline
   total 10 detik**. Gagal semua → lempar
   `ApiError(502, 'Gagal menyiapkan parameter charger')`.

### Anggaran waktu

`sendToDevice()` memiliki timeout 5 detik per perintah (`deviceHub.js`),
sehingga 3 percobaan penuh yang semuanya timeout akan memakan ~18 detik —
terlalu lama untuk operasi yang ditunggu user di layar. Karena itu
`syncMotorParams()` memakai **deadline total 10 detik**: sebelum memulai
percobaan berikutnya, cek apakah sisa waktu masih cukup; kalau tidak,
langsung gagal tanpa mencoba lagi. Deadline ini diukur dari saat sebuah
percobaan **mulai** dan tidak menghitung waktu antre di belakang perintah
lain ke device yang sama — `sendToDevice()` mengantre perintah dan
timeout 5 detiknya baru berjalan setelah keluar dari antrean, jadi kalau
beberapa channel di satu mesin memulai sesi bersamaan, total waktu tunggu
nyata (wall-clock) bisa melebihi 10 detik.

Konsekuensinya per skenario:

| Skenario | Perkiraan durasi |
|---|---|
| Sukses percobaan ke-1 | < 1 detik |
| Mesin balas `#ERR` cepat, gagal 3x | ~3 detik |
| Mesin diam (timeout), gagal | ~5 detik (1 percobaan, lalu berhenti) |

Percobaan hanya **dimulai** kalau sisa waktu sampai deadline masih cukup
untuk menampungnya (termasuk jeda `PARAM_SYNC_GAP_MS` sebelum percobaan
berikutnya) — bukan dibiarkan berjalan lalu dipotong di tengah. Pada
skenario timeout beruntun, percobaan pertama menghabiskan 0–5 detik,
lalu `5000 + 1500 + 5000 > 10000` sehingga percobaan ke-2 tidak pernah
dimulai: hasilnya gagal dalam ~5 detik dengan hanya 1 percobaan, bukan 3.

Kegagalan di sini **tidak** melewati jalur `isSessionLiveOnDevice()` yang
dipakai blok `catch` langkah 6. Di titik ini firmware dijamin belum menerima
`$AUTH`/`$START`, jadi mustahil ada listrik yang sudah mengalir —
pembatalan penuh selalu aman.

## Bagian 2 — Validasi input admin & pembersihan fitur manual

### 2a. Validasi rentang saat menyimpan profil motor

`motorFields()` (`admin.js:310`) saat ini hanya memvalidasi `fw_slot`.

- Export `PARAM_RANGE` dan `assertParamRange` dari `commands.js:23-32`, lalu
  panggil dari `motorFields()` — **satu sumber kebenaran**, angka batas tidak
  ditulis ulang.
- Tambahkan validasi aturan `ocp_a >= iset_a` (aturan yang sama sudah dipakai
  `buildSetParam`).
- Batas: `vset 1-125 V`, `iset 0-50 A`, `ocp 0.1-52 A`, `otp 60-120 °C`,
  `lvp 10-145 V`.

Nilai yang lolos disimpan ke database dijamin akan diterima firmware, jadi
tidak mungkin ada profil "beracun" yang baru ketahuan gagal saat user
menekan tombol charging.

### 2b. Penghapusan fitur "Parameter Motor" manual

Dihapus:

- `GET /admin/channels/:id/params/:slot` (`admin.js:206`)
- `POST /admin/channels/:id/params` (`admin.js:230`)
- `spklu-frontend/src/pages/admin/MotorParamsModal.tsx` (hapus file)
- Tombol pemanggilnya di `Channels.tsx:81`
- `buildGetParam()` di `commands.js:70` beserta testnya (menjadi kode mati)

Efek samping positif: bug "tidak ada try/catch" di `MotorParamsModal.save()`
hilang dengan sendirinya karena kodenya sudah tidak ada.

Kemampuan yang hilang: tidak ada. Commissioning mesin baru tetap bisa lewat
halaman Settings/ADJ di layar Nextion langsung di lokasi mesin.

### 2c. Tabel `motor_param_audit_log`

Tabel dipertahankan apa adanya beserta seluruh baris historisnya, tetapi
tidak lagi memiliki penulis setelah 2b. Tidak ada migrasi DB.

Catatan: tabel ini memang tidak pernah dibaca endpoint mana pun sejak awal —
hanya ditulis, lalu diperiksa manual lewat query SQL bila ada investigasi.

## Bagian 3 — UX frontend saat proses berlangsung

Backend tetap satu panggilan (`POST /sessions/start`), sehingga frontend
tidak mengetahui tahap yang sedang berjalan. Label tahapan digerakkan
**timer lokal** yang mengikuti urutan nyata di backend — indikatif, bukan
realtime.

### Overlay proses

Menggantikan spinner kecil di tombol (`Wizard.tsx:437`) yang terlalu lemah
untuk operasi yang bisa berlangsung sampai 10 detik (deadline di Bagian 1).

- Pakai ulang komponen `Modal` yang sudah ada (`components/overlay.tsx`)
  dalam mode tidak-bisa-ditutup — pola yang sama dipakai `AuthPage` untuk
  layar wajib setup MFA.
- Animasi memakai `PulseWave` dari `components/motion.tsx` (sudah ada, tidak
  menambah komponen baru).

Label bertahap:

| Detik | Label |
|---|---|
| 0 – 1,5 | Menghubungkan ke charger… |
| 1,5 – 4 | Menulis parameter motor ke mesin… |
| 4 – 6,5 | Memverifikasi parameter… |
| > 6,5 | Mencoba ulang, mohon tunggu… |

Label terakhir sengaja tidak mengklaim "hampir selesai" — melewati 6,5 detik
berarti memang sedang masuk siklus retry. Overlay dijamin berakhir paling
lama ~10 detik karena deadline di Bagian 1.

Tombol "Mulai Charging" di-disable selama proses memakai state `starting`
yang sudah ada (`Wizard.tsx:47`), mencegah double-submit.

### Penanganan gagal

Saat backend membalas 502 `Gagal menyiapkan parameter charger`:

- Overlay ditutup, user **tetap di langkah konfirmasi (step 5)** — pilihan
  charger/motor/nominal tidak hilang.
- Banner error yang sudah ada (`Wizard.tsx:140`) menampilkan: *"Charger gagal
  disiapkan. Saldo Anda tidak terpotong. Silakan coba lagi atau pilih charger
  lain."*
- Penegasan saldo tidak terpotong penting agar user tidak menghubungi CS —
  dan secara teknis memang benar karena reservasi saldo belum pernah terjadi.

### Aksesibilitas

Overlay diberi `role="status"` dan `aria-live="polite"` supaya perubahan
label tahapan dibacakan screen reader.

## Bagian 4 — Testing

### Yang tidak berubah

**Firmware ESP32 tidak diubah dan tidak perlu di-flash ulang.** Perintah
`$SETPARAM` beserta write + verify + NVS sudah lengkap di `.ino:2077-2081`.
Simulator `tools/machine-sim/sim.js:158-172` sudah membalas format
`#OK setparam {"old":…,"new":…}` yang dibutuhkan. Semua perubahan murni di
backend dan frontend — mesin yang sudah terpasang di lapangan tidak disentuh.

**Skala register arus (×100) tidak diubah.** Nilai saat ini sudah
terverifikasi benar pada hardware yang dipakai; jangan diotak-atik.

### Unit test (masuk `npm test`, tanpa DB)

Mengikuti pola `commands.test.js` / `billing.test.js`. Dua potong logika
dipisahkan menjadi fungsi murni agar dapat diuji:

1. **`motorFields()` dipindah** dari `admin.js` ke modul sendiri
   (`src/services/motorProfile.js`) supaya bisa di-import tanpa menyeret
   seluruh Express router.
   Kasus uji: nilai di dalam/luar rentang, `ocp < iset` ditolak, `fw_slot` di
   luar 0-9 ditolak, field opsional tidak wajib saat PATCH.

2. **`verifyParamsApplied(sent, confirmed)`** — fungsi murni pembanding hasil
   verifikasi. Toleransi 0,01 untuk float; `otp` dibandingkan sebagai
   integer.
   Kasus uji: cocok persis, beda di luar toleransi, beda dalam toleransi,
   field hilang/`null` dari balasan mesin.

Ini sekaligus menaikkan test coverage `sessionService` yang saat ini nol,
walau baru menutup bagian verifikasinya, bukan orkestrasi penuhnya.

### Integration test (manual, memakai simulator)

Mengikuti pola `tools/trial-e2e.mjs` yang sudah ada.

Simulator ditambahi **fault injection**: env `SIM_SETPARAM_FAIL=<n>` membuat
sim membalas `#ERR setparam_fail` untuk `n` permintaan pertama, supaya jalur
retry benar-benar teruji, bukan hanya jalur sukses.

| Skenario | Harapan |
|---|---|
| Sukses percobaan ke-1 | Sesi jalan, params slot di sim sama dengan nilai DB |
| Gagal 2x lalu sukses | Sesi tetap jalan (retry bekerja), total ~3 detik |
| Gagal 3x | Sesi batal, `channels.status` kembali `READY`, saldo user tidak berubah, tidak ada baris di `sessions` |
| Dua motor beda parameter di slot sama (M0) | Charging bergantian → params sim ikut berubah tiap sesi |

Skenario terakhir adalah pembuktian inti bahwa masalah asli (71V nyangkut
padahal admin set 60V) sudah selesai.

### Audit profil lama sebelum deploy

Validasi rentang (Bagian 2a) hanya berlaku di jalur *tulis* admin.
Profil-profil yang sudah ada di database sebelum fitur ini di-deploy tidak
pernah divalidasi terhadap rentang firmware, dan skema tabel `motor_profiles`
tidak memaksakan constraint rentang apa pun. Jika ada baris lama yang di
luar rentang, `syncMotorParams()` akan gagal terus-menerus untuk **setiap**
sesi yang memakai profil tersebut sampai seorang admin mengeditnya.

Sebelum deploy, jalankan query read-only berikut terhadap database produksi
(ini hanya pengecekan, bukan migrasi — tidak melanggar aturan "tanpa
perubahan skema" pada branch ini):

```sql
SELECT id, brand, model, fw_slot, vset_v, iset_a, ocp_a, otp_c, lvp_v
FROM motor_profiles
WHERE vset_v NOT BETWEEN 1 AND 125 OR iset_a NOT BETWEEN 0 AND 50
   OR ocp_a NOT BETWEEN 0.1 AND 52 OR otp_c NOT BETWEEN 60 AND 120
   OR lvp_v NOT BETWEEN 10 AND 145 OR ocp_a < iset_a
   OR fw_slot NOT BETWEEN 0 AND 9
   OR vset_v IS NULL OR iset_a IS NULL OR ocp_a IS NULL
   OR otp_c IS NULL OR lvp_v IS NULL OR fw_slot IS NULL;
```

Pemeriksaan `IS NULL` wajib ada dan tidak boleh dihapus: di SQL,
`NULL NOT BETWEEN 1 AND 125` menghasilkan NULL (bukan TRUE), sehingga baris
ber-NULL akan lolos diam-diam dari klausa `BETWEEN`. Padahal
`assertParamRange()` mengonversinya lewat `Number(null)` yang bernilai `0` —
di bawah batas bawah `vset` — jadi baris seperti itu tetap menggagalkan
setiap sesi. Tanpa cek NULL, audit ini melaporkan "bersih" untuk persis
kasus yang seharusnya ia tangkap.

Baris apa pun yang dikembalikan query ini harus diperbaiki lewat admin UI
sebelum deploy, supaya tidak ada motor yang tiba-tiba gagal charging.

### Verifikasi hardware nyata

Satu sesi uji di mesin fisik sebelum dianggap beres: buat profil 60V di
admin → charging → ukur tegangan output dengan multimeter untuk memastikan
mesin benar-benar mengikuti nilai dari database.
