# Handbook: Upload Program ke ESP32 (SPKLU Charger) via Arduino IDE

Panduan ini khusus untuk firmware [`SPKLU_Esp32_Rev8.2.ino`](../SPKLU_Esp32_Rev8.2/SPKLU_Esp32_Rev8.2.ino) — board ESP32, HMI Nextion di UART2, dan Modbus RS485 (XY12550S) di UART custom.

## 1. Persiapan Software

1. **Install Arduino IDE** (versi 2.x direkomendasikan) dari [arduino.cc/en/software](https://www.arduino.cc/en/software).
2. **Tambahkan Board Manager URL untuk ESP32**
   - Buka `File > Preferences` (Windows: `Ctrl+,`)
   - Pada kolom **Additional Boards Manager URLs**, tambahkan:
     ```
     https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json
     ```
   - Klik OK.
3. **Install package ESP32**
   - Buka `Tools > Board > Boards Manager`
   - Cari `esp32` (by Espressif Systems), klik **Install** (gunakan versi stabil terbaru, mis. 2.0.x atau 3.x sesuai kompatibilitas library proyek).
4. **Install driver USB-to-Serial** (jika board belum terdeteksi di Device Manager):
   - Chip **CP2102** → driver Silicon Labs CP210x
   - Chip **CH340/CH341** → driver CH340
   - Cek jenis chip di board ESP32 Anda (biasanya tertulis di modul USB-nya), lalu unduh driver yang sesuai dan install.

## 2. Install Library yang Dibutuhkan

Firmware ini memerlukan library berikut (`Sketch > Include Library > Manage Libraries`, lalu cari dan install):

| Library | Fungsi |
|---|---|
| `ModbusMaster` (by Doc Walker) | Komunikasi Modbus RTU ke charger XY12550S via RS485 |
| `Preferences` | Sudah bawaan core ESP32 (NVS storage), tidak perlu install manual |

Library lain (`Arduino.h`, `esp_task_wdt.h`, `esp_system.h`) sudah termasuk dalam **ESP32 core**, tidak perlu instalasi terpisah.

> Buka file [`spklu_types.h`](../SPKLU_Esp32_Rev8.2/spklu_types.h) untuk memastikan tidak ada dependency tambahan sebelum compile.

## 3. Membuka Project

1. Buka Arduino IDE.
2. `File > Open...` lalu arahkan ke:
   ```
   SPKLU_Esp32_Rev8.2/SPKLU_Esp32_Rev8.2.ino
   ```
3. Pastikan file `spklu_types.h` berada di folder yang sama (Arduino IDE otomatis membuka sebagai tab kedua).

## 4. Pengaturan Board (Tools Menu)

| Setting | Nilai |
|---|---|
| Board | `ESP32 Dev Module` (sesuaikan jika board Anda varian lain, mis. ESP32-WROOM-32) |
| Upload Speed | `921600` (turunkan ke `115200` jika sering gagal upload) |
| CPU Frequency | `240MHz (WiFi/BT)` |
| Flash Frequency | `80MHz` |
| Flash Mode | `QIO` |
| Flash Size | `4MB (32Mb)` (sesuaikan dengan spesifikasi modul) |
| Partition Scheme | `Default 4MB with spiffs` |
| Core Debug Level | `None` (ubah ke `Info`/`Debug` saat troubleshooting) |
| Port | Pilih COM port ESP32 (lihat langkah 5) |

## 5. Menyambungkan Board & Memilih Port

1. Hubungkan ESP32 ke laptop/PC via kabel USB (gunakan kabel data, bukan kabel charge-only).
2. Buka `Tools > Port`, pilih port yang muncul (mis. `COM5` di Windows).
3. Jika port tidak muncul:
   - Pastikan driver USB-to-Serial sudah terinstall (lihat langkah 1.4).
   - Coba kabel USB atau port USB lain.
   - Cek Device Manager (Windows) apakah ada perangkat dengan tanda seru kuning.

## 6. Kompilasi (Verify)

1. Klik ikon centang (**Verify/Compile**) di pojok kiri atas, atau `Ctrl+R`.
2. Tunggu proses compile selesai. Jika ada error:
   - **"library not found"** → install library yang hilang lewat Library Manager.
   - **"multiple libraries found"** → pastikan hanya ada satu versi library `ModbusMaster` terinstall.

## 7. Upload Firmware

1. Klik ikon panah (**Upload**), atau `Ctrl+U`.
2. Arduino IDE akan compile ulang lalu mengirim firmware ke board.
3. **Jika muncul `Connecting........_____....._____`** (board tidak masuk mode bootloader):
   - Sebagian besar board ESP32 dev-kit punya auto-reset, coba upload ulang.
   - Jika tetap gagal: tahan tombol **BOOT/FLASH** di board, klik Upload di IDE, saat muncul teks "Connecting..." lepaskan tombol BOOT.
   - Board dengan tombol **EN/RST** — pastikan tidak ada modul lain (mis. Nextion, RS485) yang menahan pin TX/RX bootloader saat upload; jika perlu, cabut sementara koneksi UART2 (Nextion) dan RS485 saat upload pertama kali.
4. Tunggu hingga muncul `Hard resetting via RTS pin...` — tanda upload sukses.

## 8. Verifikasi Setelah Upload

1. Buka `Tools > Serial Monitor` (`Ctrl+Shift+M`), set baud rate ke **115200** (baud default `Serial.begin()` firmware ini — cek di bagian `setup()` jika berbeda).
2. Pastikan ESP32 reboot dan mencetak log status (watchdog, mode OFFLINE/ONLINE, dsb.).
3. Cek HMI Nextion menyala dan menampilkan halaman utama.
4. Jika menggunakan mode backend (`ENABLE_BACKEND = true`), pastikan komunikasi UART0 dengan gateway/server berjalan normal.

## 9. Catatan Khusus Proyek Ini

- **Jangan sambungkan Serial Monitor bersamaan dengan gateway backend** di port yang sama — UART0 dipakai untuk komunikasi backend saat `ENABLE_BACKEND = true`, bisa bentrok dengan Serial Monitor.
- **Pin UART Nextion**: RX=16, TX=17 (Serial2) — jangan gunakan pin ini untuk keperluan lain.
- **Pin UART Modbus RS485**: RX=26, TX=27, baud 56000 — sesuai konfigurasi XY12550S.
- **PIN panel default**: `1234` (tersimpan di NVS via `Preferences`, bisa berubah setelah pengaturan pertama).
- Setelah re-flash firmware, watchdog (`esp_task_wdt`) akan aktif — jika board reboot terus-menerus, cek log alasan reset (`esp_reset_reason()`) via Serial Monitor.

## 10. Troubleshooting Cepat

| Masalah | Solusi |
|---|---|
| Port COM tidak muncul | Install/reinstall driver CP210x atau CH340 |
| `A fatal error occurred: Failed to connect to ESP32` | Tahan tombol BOOT saat upload, turunkan Upload Speed ke 115200 |
| Compile error `ModbusMaster.h: No such file` | Install library ModbusMaster via Library Manager |
| Board reboot terus-menerus setelah upload | Cek Serial Monitor untuk reset reason, kemungkinan watchdog timeout di `loop()` |
| HMI Nextion tidak merespons setelah upload | Cek kabel RX/TX Serial2 (pin 16/17) tidak tertukar, cek baud rate 115200 |
