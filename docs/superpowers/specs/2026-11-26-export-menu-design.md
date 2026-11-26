# Menu Export (Admin) — Design

Tanggal: 2026-11-26

## Tujuan
Admin dapat mengunduh data dari web CMW OS Command Center sebagai file CSV atau Excel (.xlsx), lewat:
1. Item sidebar baru **Export** (halaman `/admin/export`).
2. Tombol **Export** di header halaman **Log Transaksi**, mengikuti filter yang sedang aktif.

## Dataset
| Key            | Isi                                                                 | Filter                          |
|----------------|---------------------------------------------------------------------|---------------------------------|
| `transactions` | Sesi charging: ID sesi, pengguna, lokasi, mesin, CH, motor, kWh, biaya, tipe (Payment/Trial), status, waktu | lokasi, status, billing, dari, sampai |
| `topups`       | Permintaan top-up user + aksi saldo admin (ADMIN_TOPUP/ADMIN_ADJUST) | status (semua/pending/approved/rejected/admin), dari, sampai |
| `users`        | ID, nama, email, telepon, username, saldo, role, status, tanggal daftar | search                          |
| `stations`     | Lokasi, mesin, channel beserta statusnya                            | tanpa filter                    |

Kolom `users` tidak memuat `password`, data MFA, atau token apa pun.

## Backend
- File baru `spklu-backend/src/routes/export.js`, dipasang di `/admin/export` dengan `authRequired` + `requireAdmin`.
- Endpoint: `GET /admin/export/:dataset?format=csv|xlsx&<filter>`. Dataset atau format tidak dikenal menghasilkan HTTP 400.
- Filter `WHERE` Log Transaksi diekstrak dari `admin.js` ke fungsi bersama (`buildTransactionsWhere`), dipakai oleh listing dan export agar tidak berbeda.
- Batas 50.000 baris per export. Jika hasil melebihi batas, balas HTTP 413 dengan pesan agar admin mempersempit filter/rentang tanggal.
- **CSV**: UTF-8 dengan BOM, pemisah `;`, CRLF, kutip ganda di-escape. Content-Type `text/csv; charset=utf-8`.
- **XLSX**: library `exceljs` (dependency baru di backend); header tebal, lebar kolom otomatis, kolom angka bertipe number, tanggal bertipe date.
- Header `Content-Disposition: attachment; filename="cmw-<dataset>_<YYYY-MM-DD>.<ext>"`.
- Waktu ditampilkan dalam WIB (Asia/Jakarta).
- Sel teks yang diawali `=`, `+`, `-`, `@` diberi awalan `'` (mencegah formula injection) — berlaku di CSV dan XLSX.
- Sesi TRIAL: kolom Tipe = "Trial", Biaya = 0.

## Frontend
- `lib/api.ts`: tambah `api.download(path, fallbackName)` — `fetch` dengan header Bearer, ambil blob, picu unduhan; error (401/400/413) diteruskan sebagai `ApiError` agar tampil lewat toast.
- Halaman baru `pages/admin/Export.tsx`: pilih dataset (kartu), filter sesuai dataset, pilih format (CSV/Excel), tombol Unduh dengan status loading.
- `App.tsx`: route `export`. `AdminLayout.tsx`: item NAV "Export" (ikon `Download`) setelah "Log Transaksi".
- `Logs.tsx`: tombol Export (dropdown CSV/Excel) di `PageHeader action`, mengirim filter `f` yang aktif.
- Gaya memakai komponen yang ada (`PageHeader`, `Button`, `useToast`, palet `cmw`).

## Pengujian
- Unit test (`node --test`): penulis CSV (BOM, escape, pemisah), sanitasi formula injection, `buildTransactionsWhere`.
- Verifikasi manual: `tsc -b` + build frontend, backend lokal, unduh tiap dataset dalam kedua format.

## Di luar cakupan
Export terjadwal, pengiriman lewat email, dan audit log export.
