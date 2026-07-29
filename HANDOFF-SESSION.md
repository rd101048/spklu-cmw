# Handoff — Migrasi VPS SPKLU (lanjutkan di session baru)

## Status ringkas
Migrasi dari VPS lama ke server baru sedang berjalan. Percobaan pertama ke server lokal kantor
(`svr-ev`, jaringan CMW-EV) **dibatalkan** karena tim IT menolak IP itu dipublish ke publik
(alasan: risiko keamanan data). Keputusan terbaru user: **sewa VPS baru** (bukan svr-ev, bukan VPS lama).
OS yang direkomendasikan dan sudah dikonfirmasi: **Ubuntu 24.04 LTS (ubuntu-24.04-x86_64)**.

Belum ada IP/kredensial VPS baru — menunggu user selesai provisioning.

## Kredensial & info penting yang harus diingat

### VPS lama (production saat ini)
- IP: `202.74.75.231`
- Backend sudah di-bind ke `127.0.0.1` (hasil remediasi keamanan sebelumnya — lihat commit `39a0149`)
- `.env` backend production sudah pernah dibaca lengkap untuk keperluan migrasi (JWT_SECRET, DB_PASSWORD, dst — ada di riwayat migrasi, akan perlu dibaca ulang dari server lama kalau session baru butuh).

### JWT_SECRET (dipakai ulang agar sesi user lama tetap valid)
```
4gGR5BvG8QGlTVHUdkfbBfLt6dojpyN1ko0ErwiyKnlibYMvbwXcLOchmS0l0L3b
```

### Server lokal `svr-ev` (percobaan yang DITINGGALKAN, bukan dihapus)
- IP lokal (LAN CMW-EV, tidak reachable dari luar): `192.168.101.230`
- Username: `ev`
- Password: `cmw@2026`
- Password DB (`spklu` user MySQL) yang dibuat saat setup: `KAN0RlIAWL6BSARDkz7n7KyU`
- Status: DB sudah direstore (7 users, 17 sessions — cocok dengan VPS lama), backend jalan via PM2
  (`DB ok (spklu_db)`), Nginx sudah dikonfigurasi & `nginx -t` lolos, frontend sudah di-build.
  **Belum publik** — router publik sempat dicoba (`103.10.59.173`) tapi dibatalkan karena veto IT.
- Server ini TIDAK didekomisioning — masih ada di tempat, tidak ada instruksi user untuk menghapusnya.
  Tidak perlu disentuh lagi kecuali user minta.

### Backup DB yang sudah diambil dari VPS lama (Bagian B MIGRATE-VPS.md — sudah selesai)
- File dump: `spklu-migrate-2026-07-17.sql`
- Berisi data user & sessions dari VPS lama per tanggal itu — masih valid untuk dipakai merestore
  ke VPS baru, TAPI harus di-refresh (dump ulang) kalau ada transaksi baru sejak tanggal itu
  (lihat Bagian E cutover di MIGRATE-VPS.md — perlu dump ulang final sebelum cutover).

## File panduan migrasi (sudah ada di repo, ikuti persis)
- `MIGRATE-VPS.md` (root repo) — panduan lengkap Bagian A–G. Bagian B (backup VPS lama) sudah selesai.
  Bagian C (setup server baru) perlu dijalankan ulang dari awal untuk VPS baru (bukan svr-ev lagi).
- `DEPLOY.md` (root repo) — referensi install dasar (apt, NodeSource, mysql_secure_installation, PM2, Nginx, UFW).
- **Catatan penting yang beda dari isi MIGRATE-VPS.md/DEPLOY.md**: file PM2 config yang benar adalah
  `spklu-backend/ecosystem.config.cjs` (ekstensi `.cjs`, BUKAN `.js` seperti tertulis di kedua dokumen itu).
  Jalankan `pm2 start ecosystem.config.cjs --env production`.

## Konfigurasi lain yang perlu disesuaikan untuk VPS baru
- `spklu-backend/deploy/db-setup.sql` — ganti placeholder `GANTI_PASSWORD_KUAT` dengan password DB baru.
- `deploy/nginx/spklu.conf` — ganti placeholder `GANTI_DENGAN_DOMAIN_ANDA` dengan IP/domain server baru.
- `spklu-frontend/.env.production` — set `VITE_API_URL=http://<IP-VPS-BARU>/api`.
- Raspberry Pi gateway — `SPKLU_WS_URL` perlu diupdate ke alamat VPS baru saat cutover (Bagian E).

## Langkah selanjutnya (belum dikerjakan)
1. Tunggu user selesai provisioning VPS baru dengan OS `ubuntu-24.04-x86_64`.
2. Minta IP + kredensial SSH (root/password atau key) VPS baru.
3. Eksekusi ulang **Bagian C** MIGRATE-VPS.md dari awal ke VPS baru ini (bukan svr-ev):
   install paket dasar → MySQL → restore `spklu-migrate-2026-07-17.sql` → setup `.env` (JWT_SECRET
   sama seperti di atas, DB_PASSWORD baru) → `npm ci` → `pm2 start ecosystem.config.cjs --env production`
   → build frontend → deploy Nginx.
4. Verifikasi (Bagian D): cek `pm2 status`, test akses dari luar jaringan (bukan cuma laptop di WiFi yang sama).
5. Bagian E (cutover): dump ulang data terbaru dari VPS lama → restore ke VPS baru → update DNS/IP
   yang dipakai frontend & Raspberry Pi → matikan trafik ke VPS lama.
6. Bagian F/G: siapkan rollback plan, lalu dekomisioning VPS lama setelah yakin VPS baru stabil.

## Konteks project lain yang relevan (independen dari migrasi ini)
- Ada plan lama di `C:\Users\TECH ASIA\.claude\plans\bright-beaming-diffie.md` soal trial end-to-end
  ESP32⇄Raspberry Pi⇄backend di localhost (Tahap 1 dari rencana besar: integrasi → UI/UX → deploy).
  Ini kemungkinan sudah selesai/lama, cek status commit sebelum melanjutkan jika relevan.
- Beberapa bug sudah diperbaiki & di-deploy ke VPS lama sebelum sesi migrasi ini dimulai:
  top-up admin tidak muncul di riwayat user, register() tidak reset koneksi WS, pemulihan sesi
  charging salah restore target. Lihat git log untuk detail commit.
