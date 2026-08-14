# Handbook: Menambahkan Mesin Baru (SPKLU Charger)

Panduan lengkap menambahkan **mesin fisik baru** (ESP32 + XY12550S + Raspberry Pi gateway) ke sistem SPKLU — mencakup pendaftaran di web app (dashboard admin) dan setup hardware/software Raspberry Pi-nya.

## 0. Arsitektur Singkat

```
ESP32 (XY12550S, N channel)  <--UART 115200-->  Raspberry Pi (gateway.py)  <--WebSocket-->  Backend
```

- Satu **mesin** = satu Raspberry Pi + satu ESP32, terhubung UART.
- Jumlah **channel** per mesin fleksibel (1–3, dibatasi `maxChannelsPerMachine` di [`spklu-backend/src/config.js`](../spklu-backend/src/config.js)) — tidak perlu ubah kode apa pun untuk menambah mesin baru dengan channel berbeda dari mesin lain.
- `gateway.py` di Pi adalah **penerjemah murni** (UART ⇄ WebSocket), tanpa logika bisnis — semua keputusan charging ada di firmware ESP32 dan backend.
- Backend ([`deviceHub.js`](../spklu-backend/src/realtime/deviceHub.js)) sudah mendukung banyak mesin sekaligus, masing-masing diautentikasi pakai `device_key` unik miliknya sendiri.

---

## 1. Software — Daftarkan Mesin di Dashboard Admin

### 1.1 Generate `device_key`

`device_key` adalah token rahasia yang menghubungkan Pi ↔ backend — **bukan** nama mesin. Jangan pakai string yang mudah ditebak. Generate token acak, misalnya lewat terminal:

```bash
openssl rand -hex 24
```

Simpan hasilnya di tempat aman (password manager) — dipakai lagi di langkah 2.4.

### 1.2 Tambah Lokasi (kalau mesin ditempatkan di lokasi baru)

Dashboard Admin → **Lokasi** → *Tambah lokasi* → isi nama, alamat, kota, lat/lng, dll.

### 1.3 Tambah Mesin

Dashboard Admin → **Mesin** → *Tambah mesin*:

| Field | Isi |
|---|---|
| Nama mesin | Nama display, mis. `CMW Charger #02 (XY12550S)` |
| Lokasi penempatan | Pilih lokasi dari langkah 1.2 |
| Device key | Token dari langkah 1.1 |
| Jumlah channel | 1–3 sesuai jumlah konektor fisik yang dipasang di mesin ini |

Klik **Tambah** — backend otomatis membuat baris di tabel `devices` beserta N baris `channels` (device_ch 1..N) untuk mesin ini ([`admin.js`](../spklu-backend/src/routes/admin.js) `POST /admin/machines`).

Mesin akan tampil **Offline** sampai Raspberry Pi-nya berhasil connect (langkah 2–3).

---

## 2. Hardware — Setup Raspberry Pi

### 2.1 Pilih microSD Card yang Benar

**Wajib** microSD dengan rating **A1 atau A2** (Application Performance Class), bukan cuma "Class 10". Card tanpa rating A1/A2 (banyak dijual sebagai card kamera/action-cam generik) sering gagal/korup saat proses resize partisi otomatis di first-boot, dan menyebabkan gejala aneh (mis. WiFi gagal connect terus meski config benar). Rekomendasi: SanDisk Extreme, Samsung Pro Endurance/EVO Plus A2, 16–32GB sudah cukup.

### 2.2 Flash OS dengan Raspberry Pi Imager

1. Download & buka [Raspberry Pi Imager](https://www.raspberrypi.com/software/).
2. Pilih OS: **Raspberry Pi OS Lite (64-bit)**.
3. Pilih storage: microSD target.
4. Klik ikon **gear (Advanced options)** sebelum flash, isi:
   - **Hostname**: unik per mesin, mis. `spklu-cmw-02`
   - **Enable SSH**: aktifkan, pakai password
   - **Username/password**: mis. `pi` + password kuat
   - **Configure wireless LAN**: SSID + password WiFi lokasi mesin ini, **WiFi country: `ID`**
   - **Locale**: timezone `Asia/Jakarta`
5. Klik **Save**, lalu **Write**. Tunggu sampai selesai, jangan cabut SD card sebelum proses selesai & ter-eject dengan aman.

> Catatan teknis: Imager generasi terbaru menyimpan config ini sebagai file cloud-init (`user-data`, `meta-data`, `network-config`) di partisi `bootfs`. Password WiFi disimpan sebagai **PSK hash 64-hex**, bukan plaintext — ini normal.

### 2.3 Boot Pertama & Cari IP Pi

1. Pasang microSD ke Pi, nyalakan.
2. **Tunggu 5–10 menit** pada boot pertama — Pi otomatis resize partisi root + install paket dari `user-data` sebelum WiFi & SSH sepenuhnya siap.
3. Cari Pi di jaringan lewat mDNS dari laptop (kalau di jaringan yang sama):
   ```bash
   ping <hostname>.local
   # contoh: ping spklu-cmw-02.local
   ```
4. SSH masuk:
   ```bash
   ssh pi@<hostname>.local
   ```

### 2.4 Aktifkan UART untuk komunikasi ke ESP32

```bash
sudo raspi-config nonint do_serial_hw 0   # aktifkan hardware UART
sudo raspi-config nonint do_serial_cons 1 # matikan login shell di serial (wajib, biar port bebas dipakai gateway)
sudo reboot
```

**Wajib reboot** — perubahan ini baru berlaku setelah restart. Setelah Pi nyala lagi, cek:

```bash
ls -l /dev/serial0
# harus muncul: /dev/serial0 -> ttyS0 (atau ttyAMA0)
```

### 2.5 Install Dependency

Skip `pip`/`apt install python3-pip` kalau tidak perlu — dua dependency [`gateway/requirements.txt`](../gateway/requirements.txt) (`pyserial`, `websockets`) tersedia langsung sebagai paket Debian, lebih cepat dan tidak tergantung repo `archive.raspberrypi.com`:

```bash
sudo apt update
sudo apt install -y python3-serial python3-websockets
```

### 2.6 Deploy `gateway.py` ke Pi

Dari laptop (jaringan yang sama dengan Pi):

```bash
ssh pi@<hostname>.local "mkdir -p ~/spklu/gateway"
scp gateway/gateway.py pi@<hostname>.local:~/spklu/gateway/gateway.py
```

### 2.7 Konfigurasi Environment

Di SSH Pi, buat file env (`SPKLU_DEVICE_KEY` **harus** sama persis dengan yang diisi di dashboard langkah 1.3):

```bash
sudo tee /etc/spklu-gateway.env > /dev/null <<'EOF'
SPKLU_WS_URL=ws://<domain-atau-ip-backend>/api/ws/device
SPKLU_DEVICE_KEY=<device_key-dari-langkah-1.1>
SPKLU_SERIAL=/dev/serial0
EOF
```

> Kalau backend sudah punya domain + TLS, pakai `wss://domain-anda/api/ws/device`. Kalau masih IP VPS + Nginx proxy port 80 (belum ada domain), pakai `ws://IP_VPS/api/ws/device`.

### 2.8 Jalankan sebagai systemd Service

```bash
sudo tee /etc/systemd/system/spklu-gateway.service > /dev/null <<'EOF'
[Unit]
Description=SPKLU Gateway
After=network-online.target

[Service]
EnvironmentFile=/etc/spklu-gateway.env
ExecStart=/usr/bin/python3 /home/pi/spklu/gateway/gateway.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now spklu-gateway
journalctl -u spklu-gateway -f
```

Kalau berhasil, log akan menampilkan:
```
[gateway] terhubung, deviceId=<id>
```

Ini artinya Pi sudah berhasil autentikasi ke backend pakai `device_key`-nya. Cek juga di dashboard admin → Mesin, status harus berubah jadi **Online**.

---

## 3. Hardware — Sambungkan ESP32 ke Raspberry Pi

Wiring UART (lihat juga [`gateway/README.md`](../gateway/README.md)):

| ESP32 | Raspberry Pi |
|---|---|
| GPIO4 (RX gateway) atau sesuai definisi firmware | TX (`/dev/serial0`) |
| GPIO5 (TX gateway) atau sesuai definisi firmware | RX (`/dev/serial0`) |
| GND | GND (bersama, wajib disambung) |

Baud rate: **115200**.

> **Catatan**: pin UART0 (komunikasi ke Pi/backend) berbeda dari UART Modbus RS485 (ke modul XY12550S, RX=26/TX=27) dan UART2 Nextion HMI (RX=16/TX=17) di firmware ESP32 — jangan tertukar. Lihat [`HANDBOOK-UPLOAD-ESP32.md`](HANDBOOK-UPLOAD-ESP32.md) untuk detail firmware.

Setelah tersambung, cek log gateway lagi:

```bash
journalctl -u spklu-gateway -f
```

Baris `#STATE ...` mulai muncul → firmware berhasil mengirim telemetry lewat Pi ke backend. Channel di dashboard admin akan berubah status dari OFFLINE → READY.

---

## 4. Verifikasi Akhir

- [ ] Dashboard Admin → Mesin: status **Online**, jumlah channel sesuai
- [ ] Dashboard Admin → Channel: semua channel mesin ini **READY** (bukan OFFLINE)
- [ ] `journalctl -u spklu-gateway -f` di Pi menunjukkan `#STATE` mengalir terus tanpa disconnect
- [ ] Coba mulai sesi charging dummy dari HMI/dashboard, pastikan status ter-update real-time

---

## 5. Troubleshooting

| Gejala | Kemungkinan Penyebab | Solusi |
|---|---|---|
| Pi tidak muncul di daftar device router sama sekali | SD card kualitas rendah (bukan A1/A2), korup saat resize first-boot | Ganti microSD ber-rating A1/A2, flash ulang |
| WiFi gagal connect meski SSID/password benar | Router pakai band-steering SSID gabungan 2.4+5GHz, atau WiFi country code salah | Pastikan `regulatory-domain`/country = `ID` di Imager; tes isolasi pakai hotspot HP dengan SSID/password identik |
| `Temporary failure resolving '<host>'` saat `apt update`/`install` | DNS resolver jaringan (terutama hotspot HP) tidak stabil | Install dependency lewat `apt install python3-serial python3-websockets` (repo Debian, biasanya lebih stabil); atau set DNS manual ke `8.8.8.8`/`1.1.1.1` |
| `SerialException: could not open port /dev/serial0` | UART belum diaktifkan, atau belum reboot setelah `raspi-config` | Jalankan ulang langkah 2.4, **wajib `sudo reboot`** |
| `Host key verification failed` saat SSH/scp dari laptop | Pi di-reflash → SSH host key baru, `known_hosts` laptop masih simpan key lama | `ssh-keygen -R <hostname-atau-ip>` di laptop, lalu SSH ulang |
| Gateway service `active (running)` tapi tidak pernah `terhubung` | `device_key` di `/etc/spklu-gateway.env` tidak cocok dengan yang di dashboard, atau `SPKLU_WS_URL` salah | Cocokkan device_key persis; test endpoint manual: `curl -v http://<ip-backend>/healthz` |
| Channel tetap OFFLINE walau Pi Online | ESP32 belum dikabel ke Pi, atau UART firmware idle | Cek wiring UART0, cek `journalctl -u spklu-gateway -f` ada baris `#STATE` atau tidak |
