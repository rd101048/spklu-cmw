// Pemformat file export (CSV / XLSX) — modul murni, tanpa akses DB, agar mudah dites.
//
// Definisi kolom: { header, key, type?, digits?, width? }
//   type: 'text' (default) | 'number' | 'datetime'
//   digits: jumlah desimal untuk type 'number' (default 0)
import ExcelJS from 'exceljs';

const WIB_OFFSET_MS = 7 * 3600 * 1000;
const wibFmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23',
});

// Date -> "2026-11-25 12:05:00" (WIB). Nilai kosong/invalid -> ''.
export function formatWib(value) {
  if (value == null || value === '') return '';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? '' : wibFmt.format(d);
}

// Tanggal hari ini (WIB) "YYYY-MM-DD" untuk nama file.
export function todayWib(now = new Date()) {
  return formatWib(now).slice(0, 10);
}

// Cegah formula injection: sel teks yang diawali = + - @ (atau TAB/CR) dianggap
// formula oleh Excel/LibreOffice. Nama pengguna berasal dari input publik,
// jadi diberi awalan apostrof. Angka & tanggal tidak lewat sini.
export function sanitizeCell(value) {
  if (typeof value !== 'string') return value;
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function csvEscape(s) {
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvValue(col, raw) {
  if (raw == null || raw === '') return '';
  if (col.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return '';
    // Excel lokal Indonesia: pemisah desimal koma (pemisah kolom sudah ';').
    return n.toFixed(col.digits ?? 0).replace('.', ',');
  }
  if (col.type === 'datetime') return formatWib(raw);
  return sanitizeCell(String(raw));
}

// CSV: UTF-8 + BOM, pemisah ';', baris CRLF.
export function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvEscape(c.header)).join(';')];
  for (const row of rows) {
    lines.push(columns.map((c) => csvEscape(csvValue(c, row[c.key]))).join(';'));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// XLSX: header tebal + beku, lebar kolom otomatis, angka/tanggal bertipe asli.
export async function toXlsxBuffer(sheetName, columns, rows) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CMW OS Command Center';
  wb.created = new Date();
  const ws = wb.addWorksheet(sheetName.slice(0, 31), { views: [{ state: 'frozen', ySplit: 1 }] });

  ws.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width ?? Math.max(12, c.header.length + 4),
    style: c.type === 'number'
      ? { numFmt: (c.digits ?? 0) > 0 ? `#,##0.${'0'.repeat(c.digits)}` : '#,##0' }
      : c.type === 'datetime' ? { numFmt: 'yyyy-mm-dd hh:mm:ss' } : {},
  }));

  for (const row of rows) {
    const out = {};
    for (const c of columns) {
      const raw = row[c.key];
      if (raw == null || raw === '') { out[c.key] = null; continue; }
      if (c.type === 'number') {
        const n = Number(raw);
        out[c.key] = Number.isFinite(n) ? n : null;
      } else if (c.type === 'datetime') {
        const d = raw instanceof Date ? raw : new Date(raw);
        // Excel tidak punya zona waktu: geser +7 jam agar sel menampilkan jam WIB.
        out[c.key] = Number.isNaN(d.getTime()) ? null : new Date(d.getTime() + WIB_OFFSET_MS);
      } else {
        out[c.key] = sanitizeCell(String(raw));
      }
    }
    ws.addRow(out);
  }

  const header = ws.getRow(1);
  header.font = { bold: true };
  header.alignment = { vertical: 'middle' };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0FE' } };
    cell.border = { bottom: { style: 'thin' } };
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  return Buffer.from(await wb.xlsx.writeBuffer());
}
