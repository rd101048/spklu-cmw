// Helper export data admin: bentuk URL + unduh. Dipakai halaman Export & tombol di Log Transaksi.
import { api } from './api';

export type ExportDataset = 'transactions' | 'topups' | 'users' | 'stations';
export type ExportFormat = 'csv' | 'xlsx';

const STEM: Record<ExportDataset, string> = {
  transactions: 'log-transaksi',
  topups: 'topup',
  users: 'pengguna',
  stations: 'lokasi-mesin',
};

// Parameter kosong dibuang; nama parameter = nama filter di backend (routes/export.js).
export function exportPath(dataset: ExportDataset, format: ExportFormat, params: Record<string, string> = {}) {
  const qs = new URLSearchParams({ format });
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  return `/admin/export/${dataset}?${qs}`;
}

// Mengembalikan nama file yang terunduh. Melempar ApiError bila gagal.
export function downloadExport(dataset: ExportDataset, format: ExportFormat, params: Record<string, string> = {}) {
  return api.download(exportPath(dataset, format, params), `cmw-${STEM[dataset]}.${format}`);
}
