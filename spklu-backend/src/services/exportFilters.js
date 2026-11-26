// Pembangun klausa WHERE bersama — dipakai listing admin DAN export, supaya
// isi file selalu sama dengan yang terlihat di tabel (tidak bisa berbeda).

// Log Transaksi (sessions s JOIN channels c). Perilaku identik dengan blok
// filter lama di GET /admin/transactions.
export function buildTransactionsWhere(q) {
  const { location, machine, channel, user, status, billing, from, to } = q;
  const params = [];
  let where = '1=1';
  if (location) { where += ' AND c.station_id = ?'; params.push(location); }
  if (machine)  { where += ' AND c.device_id = ?'; params.push(machine); }
  if (channel)  { where += ' AND s.channel_id = ?'; params.push(channel); }
  if (user)     { where += ' AND s.user_id = ?'; params.push(user); }
  if (status)   { where += ' AND s.status = ?'; params.push(String(status).toUpperCase()); }
  if (billing)  { where += ' AND s.billing_type = ?'; params.push(String(billing).toUpperCase()); }
  if (from)     { where += ' AND s.start_time >= ?'; params.push(from); }
  if (to)       { where += ' AND s.start_time < DATE_ADD(?, INTERVAL 1 DAY)'; params.push(to); }
  return { where, params };
}

// Filter rentang tanggal generik pada kolom `col` (nama kolom dari kode, bukan input).
export function buildDateRange(col, q) {
  const parts = [];
  const params = [];
  if (q.from) { parts.push(`${col} >= ?`); params.push(q.from); }
  if (q.to)   { parts.push(`${col} < DATE_ADD(?, INTERVAL 1 DAY)`); params.push(q.to); }
  return { sql: parts.map((p) => ` AND ${p}`).join(''), params };
}

export const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
