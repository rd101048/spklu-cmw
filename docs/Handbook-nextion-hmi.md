# Handbook: Setting HMI Nextion & Cara Upload via USB-to-Serial

Dokumen ini menjelaskan cara menyiapkan project Nextion Editor untuk HMI charger (CMW-Charger) dan cara meng-upload file `.tft` ke layar Nextion menggunakan USB-to-Serial (TTL) converter — tanpa melepas layar dari ESP32.

Referensi wiring & protokol diambil dari firmware [SPKLU_Esp32_Rev8.2.ino](../SPKLU_Esp32_Rev8.2/SPKLU_Esp32_Rev8.2.ino).

---

## 1. Kebutuhan Alat

- Nextion HMI (resistive/capacitive, sesuai model project)
- **Nextion Editor** (software resmi dari nextion.tech) — install di PC/laptop
- USB-to-Serial (TTL) converter: CH340, CP2102, atau FTDI FT232 — pilih yang **3.3V/5V selectable** kalau ada
- Kabel jumper female-female secukupnya
- Sumber daya 5V untuk Nextion (boleh dari converter jika mendukung, atau dari power supply terpisah)

> Catatan: Nextion level logic UART umumnya toleran 3.3V–5V pada pin RX/TX, tapi selalu cek datasheet model layar yang dipakai sebelum menyambung.

---

## 2. Setting Project di Nextion Editor

### 2.1 Buat/Buka Project
1. Buka **Nextion Editor** → File → New.
2. Pilih model display yang sesuai (misal NX4832T035, dst — cocokkan dengan part number fisik layar).
3. Set orientasi (Landscape/Portrait) sesuai casing charger.

### 2.2 Serial Port & Baudrate
Firmware ESP32 pada project ini berkomunikasi dengan Nextion di:

| Parameter | Nilai |
|---|---|
| Baudrate | **115200** |
| UART ESP32 | `Serial2` (hardware UART 2) |
| Pin ESP32 RX | GPIO 16 (terima dari **TX** Nextion) |
| Pin ESP32 TX | GPIO 17 (kirim ke **RX** Nextion) |
| Terminator command | `0xFF 0xFF 0xFF` (default Nextion) |

Di Nextion Editor, pastikan baudrate project (Attribute → `baud` pada halaman, atau default program) **sama**: `115200`. Baudrate yang tidak cocok adalah penyebab paling umum HMI "diam" / tidak merespons.

Aktifkan juga `bkcmd=0` (recommended oleh firmware, lihat komentar di kode) supaya Nextion tidak membalas ACK untuk tiap command — mengurangi trafik balik yang tidak perlu diproses ESP32.

### 2.3 Konvensi Nama Komponen
Firmware mengirim/menerima data berdasarkan **nama komponen** langsung (bukan ID numerik), jadi penamaan di Nextion Editor harus persis sama. Beberapa komponen kunci yang dipakai firmware:

| Komponen | Fungsi |
|---|---|
| `t_msg` | Teks status/pesan umum (dengan warna via `.pco`) |
| `g_sum` | Ringkasan/summary text di halaman monitor |
| `b_m0`, `b_m1`, ... | Tombol pilih motor per channel |
| `t_ch` | Label nomor channel aktif |
| `t_mot` | Nama motor terpilih |
| `t_st` | Status channel (mis. DISABLED/CHARGING) |
| `t_v`, `t_i`, `t_p` | Tampilan Voltage/Current/Power real-time |
| `t_set` | Teks setpoint (`SET x.xxV / x.xxA`) |
| `t_uin` | Tegangan input |
| `t_tmp` | Suhu (TIN/TEX) |
| `t_pr` | Kode proteksi aktif |
| `t_pay`, `t_kwh`, `t_tm` | Info pembayaran, energi (kWh), waktu |
| `t_sch` | Judul halaman setting channel |

Prefix `%s` pada beberapa command (`%smot.txt=`, dst.) berarti ada **beberapa halaman/panel identik** dengan prefix berbeda per channel (mis. `p1`, `p2`, `p3`) — pastikan penamaan komponen di tiap halaman channel mengikuti pola prefix yang sama supaya `snprintf` di firmware cocok.

**Aturan:** jangan mengganti nama komponen yang sudah dipakai firmware tanpa mengubah kode `.ino` juga — command dari ESP32 akan silently diabaikan oleh Nextion jika nama komponen tidak ditemukan (`t_msg` disebutkan eksplisit sebagai contoh perilaku ini di komentar kode).

### 2.4 Halaman (Pages)
Berdasarkan variabel `page` di firmware:
- Page 0 = halaman monitor/utama
- Page 1–3 = halaman channel 1–3
- Page lain = halaman setting

Susun urutan page di Nextion Editor sesuai konvensi ini, karena ESP32 membaca event `sendme` (nomor page aktif) untuk menentukan logika mana yang dijalankan.

### 2.5 Event pada Tombol
Untuk tiap tombol (Touch Release Event), tambahkan `printh` atau `print` command yang mengirim string command sesuai yang diparsing firmware (lihat fungsi parser input Nextion di `.ino`, sekitar baris 341+). Contoh pola umum: kirim teks command lalu Nextion akan diterima ESP32 lewat `SerialNextion.read()`.

### 2.6 Simulasi
Gunakan tombol **Debug/Simulate** di Nextion Editor untuk uji tampilan sebelum upload ke hardware — ini menghemat banyak siklus upload-test.

---

## 3. Compile Project

1. Selesai desain, klik **Compile** (ikon compiler) di Nextion Editor.
2. Editor akan menghasilkan file `.tft` di folder project (biasanya sama dengan folder `.HMI`).
3. Perhatikan panel bawah — pastikan tidak ada error/warning kritis (mis. komponen duplikat nama, memori penuh untuk model TFT tertentu).

---

## 4. Wiring USB-to-Serial → Nextion (Mode Upload)

Karena Nextion di project ini permanen terhubung ke ESP32 (Serial2, GPIO16/17), ada dua opsi upload:

### Opsi A — Upload langsung via USB-to-Serial (disarankan untuk update HMI tanpa ganggu firmware ESP32)
1. **Lepas/putuskan sementara** kabel RX/TX Nextion dari ESP32 (GPIO16/17) — hindari bentrok dua master di satu bus UART.
2. Sambungkan USB-to-Serial converter ke Nextion:

   | USB-to-Serial | Nextion |
   |---|---|
   | TX | RX |
   | RX | TX |
   | 5V (atau sesuai spek layar) | 5V |
   | GND | GND |

3. Colokkan converter ke PC lewat USB.
4. Nyalakan daya Nextion (bisa dari converter bila mampu supply arus cukup, atau power supply eksternal + GND common dengan converter).

### Opsi B — Upload lewat ESP32 sebagai passthrough
Jika sulit melepas kabel, ESP32 bisa dijadikan jalur passthrough UART (Serial2 ↔ USB Serial ESP32) selama tidak ada firmware yang aktif menulis ke `SerialNextion` secara bersamaan. Ini lebih rumit dan berisiko tabrakan data — **Opsi A lebih direkomendasikan** untuk update HMI yang aman.

> Penting: Jangan biarkan ESP32 (`SerialNextion`/UART2) dan USB-to-Serial converter sama-sama aktif mengemudikan pin RX/TX Nextion di saat yang sama — bisa merusak level shifter/driver UART di kedua sisi.

---

## 5. Upload File .tft ke Nextion

1. Buka **Nextion Editor** → tombol **Upload** (ikon panah/download di toolbar).
2. Pilih **COM port** yang sesuai dengan USB-to-Serial converter (cek di Device Manager Windows bila ragu).
3. Set baudrate upload — bisa dicoba mulai dari `115200` (auto-baud biasanya didukung Nextion Editor, tapi set manual lebih stabil).
4. Klik **Upload**. Nextion akan otomatis masuk mode upload begitu menerima handshake khusus dari editor saat boot/reset — jadi:
   - Klik Upload di editor terlebih dahulu,
   - lalu **cabut-colok ulang power Nextion** (reset) supaya layar mendeteksi mode upload di awal boot.
5. Progress bar akan muncul di editor dan juga di layar Nextion (biasanya progress bar biru).
6. Tunggu sampai selesai 100% — jangan cabut kabel/power selama proses berlangsung.
7. Setelah selesai, Nextion akan reboot otomatis dan menampilkan halaman awal project baru.

### Troubleshooting Upload
| Gejala | Kemungkinan Penyebab |
|---|---|
| Editor tidak mendeteksi device / gagal handshake | Salah COM port, RX/TX terbalik, atau ESP32 masih terhubung ke bus yang sama |
| Upload berhenti di tengah (%) | Kabel longgar, power drop, atau baudrate tidak stabil — turunkan baudrate upload |
| Layar blank setelah upload | File `.tft` corrupt (compile ulang) atau upload terputus — ulangi upload |
| HMI tidak merespons ESP32 setelah upload | Nama komponen di project baru tidak cocok dengan yang dipakai firmware — cek ulang bagian 2.3 |

---

## 6. Pasang Kembali ke ESP32

1. Matikan daya semua (Nextion & ESP32).
2. Sambungkan kembali sesuai wiring firmware:
   - Nextion **TX** → ESP32 **GPIO16 (RX2)**
   - Nextion **RX** → ESP32 **GPIO17 (TX2)**
   - GND common
3. Nyalakan ulang sistem, cek di Serial Monitor ESP32 (baud sesuai `Serial.begin` di firmware) apakah inisialisasi Nextion berhasil dan halaman monitor tampil normal.
4. Uji fungsi dasar: tampil status channel, tombol start/stop, dan update nilai real-time (V/I/P) untuk memastikan mapping komponen masih sinkron dengan firmware.

---

## 7. Checklist Cepat

- [ ] Baudrate project Nextion = 115200 (sama dengan `NEXTION_BAUD` di firmware)
- [ ] `bkcmd=0` aktif
- [ ] Nama komponen sesuai daftar di bagian 2.3 (tidak diganti sembarangan)
- [ ] Compile tanpa error → hasil `.tft` siap upload
- [ ] RX/TX ESP32 diputus sebelum upload via USB-to-Serial
- [ ] RX ↔ TX disambung silang (bukan RX-RX/TX-TX)
- [ ] Reset Nextion setelah klik Upload di editor untuk memicu mode upload
- [ ] Setelah upload, sambung ulang ke ESP32 dan uji fungsi channel
