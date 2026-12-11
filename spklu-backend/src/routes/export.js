// Export data admin ke CSV / XLSX.
//   GET /api/admin/export/:dataset?format=csv|xlsx&<filter>
// Dipasang di app.js dengan authRequired + requireAdmin.
import { Router } from 'express';
import { query } from '../db.js';
import { isDeviceOnline } from '../realtime/deviceHub.js';
import { buildTransactionsWhere, buildDateRange, isIsoDate } from '../services/exportFilters.js';
import { toCsv, toXlsxBuffer, todayWib } from '../services/exportFormat.js';

export const exportRouter = Router();

export const MAX_ROWS = 50000;

const httpError = (status, message) => Object.assign(new Error(message), { status });

const SESSION_STATUS = { COMPLETED: 'Selesai', ACTIVE: 'Berjalan', STOPPED: 'Dihentikan', FAULT: 'Gangguan' };
const TOPUP_STATUS = { PENDING: 'Menunggu', APPROVED: 'Disetujui', REJECTED: 'Ditolak' };
const ADMIN_ACTION = { ADMIN_TOPUP: 'Top-up admin', ADMIN_ADJUST: 'Penyesuaian saldo' };
const ROLE = { USER: 'Pengguna', ADMIN: 'Admin', SUPERADMIN: 'Superadmin' };
const USER_STATUS = { ACTIVE: 'Aktif', SUSPENDED: 'Ditangguhkan' };
const CH_STATUS = { READY: 'Siap', CHARGING: 'Mengisi', OFFLINE: 'Offline', MAINTENANCE: 'Maintenance' };

const label = (map, v) => (v == null ? '' : map[v] ?? String(v));

// ===== Definisi dataset: { file, sheet, load(q) -> { columns, rows } } =====
const DATASETS = {
  transactions: {
    file: 'log-transaksi',
    sheet: 'Log Transaksi',
    async load(q) {
      const { where, params } = buildTransactionsWhere(q);
      const rows = await query(
        `SELECT s.id, s.status, s.end_reason, s.billing_type, s.consumed_kwh, s.total_cost, s.start_time, s.end_time,
                u.full_name, u.email, st.name AS station_name, d.name AS machine_name,
                c.device_ch, mp.brand, mp.model
         FROM sessions s
         LEFT JOIN users u ON u.id = s.user_id
         JOIN channels c ON c.id = s.channel_id
         LEFT JOIN stations st ON st.id = c.station_id
         LEFT JOIN devices d ON d.id = c.device_id
         LEFT JOIN motor_profiles mp ON mp.id = s.motor_profile_id
         WHERE ${where} ORDER BY s.start_time DESC LIMIT ${MAX_ROWS + 1}`, params);
      return {
        columns: [
          { header: 'ID Sesi', key: 'id', width: 26 },
          { header: 'Pengguna', key: 'full_name', width: 24 },
          { header: 'Email', key: 'email', width: 28 },
          { header: 'Lokasi', key: 'station_name', width: 30 },
          { header: 'Mesin', key: 'machine_name', width: 22 },
          { header: 'CH', key: 'device_ch', type: 'number' },
          { header: 'Motor', key: 'motor', width: 24 },
          { header: 'Energi (kWh)', key: 'consumed_kwh', type: 'number', digits: 3 },
          { header: 'Biaya (Rp)', key: 'cost', type: 'number', digits: 0 },
          { header: 'Tipe', key: 'billing', width: 10 },
          { header: 'Status', key: 'status', width: 14 },
          { header: 'Mulai', key: 'start_time', type: 'datetime', width: 20 },
          { header: 'Selesai', key: 'end_time', type: 'datetime', width: 20 },
          { header: 'Alasan Berhenti', key: 'end_reason', width: 22 },
        ],
        rows: rows.map((r) => {
          const trial = r.billing_type === 'TRIAL';
          return {
            ...r,
            full_name: r.full_name || 'Tanpa user',
            motor: r.brand ? `${r.brand} ${r.model}` : '',
            cost: trial ? 0 : Number(r.total_cost ?? 0), // TRIAL = non-billing
            billing: trial ? 'Trial' : 'Payment',
            status: label(SESSION_STATUS, r.status),
          };
        }),
      };
    },
  },

  topups: {
    file: 'topup',
    sheet: 'Top-Up',
    async load(q) {
      const status = String(q.status || '').toLowerCase();
      if (!['', 'pending', 'approved', 'rejected', 'admin'].includes(status)) {
        throw httpError(400, 'Status top-up tidak valid');
      }
      if (status === 'admin') {
        const range = buildDateRange('tl.created_at', q);
        const rows = await query(
          `SELECT tl.id, tl.created_at, u.full_name, u.email, tl.amount, tl.type, tl.description,
                  a.full_name AS admin_name
           FROM transaction_logs tl
           JOIN users u ON u.id = tl.user_id
           LEFT JOIN users a ON a.id = tl.admin_user_id
           WHERE tl.type IN ('ADMIN_TOPUP','ADMIN_ADJUST')${range.sql}
           ORDER BY tl.id DESC LIMIT ${MAX_ROWS + 1}`, range.params);
        return {
          columns: [
            { header: 'ID', key: 'id', type: 'number' },
            { header: 'Waktu', key: 'created_at', type: 'datetime', width: 20 },
            { header: 'Pengguna', key: 'full_name', width: 24 },
            { header: 'Email', key: 'email', width: 28 },
            { header: 'Jenis', key: 'kind', width: 18 },
            { header: 'Jumlah (Rp)', key: 'amount', type: 'number', digits: 0 },
            { header: 'Keterangan', key: 'description', width: 36 },
            { header: 'Oleh Admin', key: 'admin_name', width: 22 },
          ],
          rows: rows.map((r) => ({ ...r, kind: label(ADMIN_ACTION, r.type) })),
        };
      }
      const range = buildDateRange('t.created_at', q);
      const params = [];
      let where = '1=1';
      if (status) { where += ' AND t.status = ?'; params.push(status.toUpperCase()); }
      const rows = await query(
        `SELECT t.id, t.created_at, t.decided_at, t.amount, t.status, t.reason, u.full_name, u.email
         FROM topup_requests t JOIN users u ON u.id = t.user_id
         WHERE ${where}${range.sql} ORDER BY t.id DESC LIMIT ${MAX_ROWS + 1}`,
        [...params, ...range.params]);
      return {
        columns: [
          { header: 'ID', key: 'id', type: 'number' },
          { header: 'Diminta', key: 'created_at', type: 'datetime', width: 20 },
          { header: 'Pengguna', key: 'full_name', width: 24 },
          { header: 'Email', key: 'email', width: 28 },
          { header: 'Nominal (Rp)', key: 'amount', type: 'number', digits: 0 },
          { header: 'Status', key: 'status_label', width: 14 },
          { header: 'Diputuskan', key: 'decided_at', type: 'datetime', width: 20 },
          { header: 'Alasan', key: 'reason', width: 30 },
        ],
        rows: rows.map((r) => ({ ...r, status_label: label(TOPUP_STATUS, r.status) })),
      };
    },
  },

  users: {
    file: 'pengguna',
    sheet: 'Pengguna',
    async load(q) {
      const like = `%${q.search || ''}%`;
      const rows = await query(
        `SELECT id, full_name, email, phone, username, balance, role, status, created_at
         FROM users WHERE full_name LIKE ? OR email LIKE ?
         ORDER BY id DESC LIMIT ${MAX_ROWS + 1}`, [like, like]);
      return {
        columns: [
          { header: 'ID', key: 'id', type: 'number' },
          { header: 'Nama', key: 'full_name', width: 26 },
          { header: 'Email', key: 'email', width: 30 },
          { header: 'Telepon', key: 'phone', width: 16 },
          { header: 'Username', key: 'username', width: 22 },
          { header: 'Saldo (Rp)', key: 'balance', type: 'number', digits: 0 },
          { header: 'Role', key: 'role_label', width: 12 },
          { header: 'Status', key: 'status_label', width: 14 },
          { header: 'Terdaftar', key: 'created_at', type: 'datetime', width: 20 },
        ],
        rows: rows.map((r) => ({
          ...r, role_label: label(ROLE, r.role), status_label: label(USER_STATUS, r.status),
        })),
      };
    },
  },

  // Satu baris per channel; lokasi tanpa channel tetap muncul (kolom channel kosong).
  stations: {
    file: 'lokasi-mesin',
    sheet: 'Lokasi & Mesin',
    async load() {
      const rows = await query(
        `SELECT st.id AS station_id, st.name AS station_name, st.city, st.address, st.status AS station_status,
                d.id AS device_id, d.name AS machine_name, d.mode, d.fw_info, d.last_seen_at,
                c.id AS channel_id, c.device_ch, c.status AS channel_status
         FROM stations st
         LEFT JOIN channels c ON c.station_id = st.id
         LEFT JOIN devices d ON d.id = c.device_id
         ORDER BY st.name, d.name, c.device_ch LIMIT ${MAX_ROWS + 1}`);
      return {
        columns: [
          { header: 'Lokasi', key: 'station_name', width: 30 },
          { header: 'Kota', key: 'city', width: 16 },
          { header: 'Alamat', key: 'address', width: 36 },
          { header: 'Status Lokasi', key: 'station_status', width: 14 },
          { header: 'Mesin', key: 'machine_name', width: 22 },
          { header: 'Mode Mesin', key: 'mode', width: 12 },
          { header: 'Koneksi', key: 'conn', width: 10 },
          { header: 'Firmware', key: 'fw_info', width: 18 },
          { header: 'Terakhir Terlihat', key: 'last_seen_at', type: 'datetime', width: 20 },
          { header: 'CH', key: 'device_ch', type: 'number' },
          { header: 'Status Channel', key: 'ch_status', width: 16 },
        ],
        rows: rows.map((r) => ({
          ...r,
          conn: r.device_id == null ? '' : (isDeviceOnline(r.device_id) ? 'Online' : 'Offline'),
          ch_status: label(CH_STATUS, r.channel_status),
        })),
      };
    },
  },
};

exportRouter.get('/:dataset', async (req, res, next) => {
  try {
    const def = Object.hasOwn(DATASETS, req.params.dataset) ? DATASETS[req.params.dataset] : null;
    if (!def) throw httpError(400, 'Dataset export tidak dikenal');

    const format = String(req.query.format || 'csv').toLowerCase();
    if (format !== 'csv' && format !== 'xlsx') throw httpError(400, 'Format harus csv atau xlsx');

    // Query ganda (?x=1&x=2) tidak dipakai oleh filter mana pun — tolak agar
    // driver DB tidak menerima array di tempat nilai tunggal.
    for (const v of Object.values(req.query)) {
      if (typeof v !== 'string') throw httpError(400, 'Parameter tidak valid');
    }
    for (const k of ['from', 'to']) {
      if (req.query[k] && !isIsoDate(req.query[k])) throw httpError(400, `Tanggal "${k}" harus berformat YYYY-MM-DD`);
    }

    const { columns, rows } = await def.load(req.query);
    if (rows.length > MAX_ROWS) {
      throw httpError(413, `Data melebihi ${MAX_ROWS.toLocaleString('id-ID')} baris. Persempit filter atau rentang tanggal.`);
    }

    const filename = `cmw-${def.file}_${todayWib()}.${format}`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (format === 'csv') {
      res.type('text/csv; charset=utf-8').send(toCsv(columns, rows));
    } else {
      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .send(await toXlsxBuffer(def.sheet, columns, rows));
    }
  } catch (err) { next(err); }
});
