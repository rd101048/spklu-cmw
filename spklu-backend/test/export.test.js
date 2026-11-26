import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { sanitizeCell, formatWib, todayWib, toCsv, toXlsxBuffer } from '../src/services/exportFormat.js';
import { buildTransactionsWhere, buildDateRange, isIsoDate } from '../src/services/exportFilters.js';

const cols = [
  { header: 'Nama', key: 'name' },
  { header: 'Energi', key: 'kwh', type: 'number', digits: 3 },
  { header: 'Biaya', key: 'cost', type: 'number', digits: 0 },
  { header: 'Waktu', key: 'at', type: 'datetime' },
];

test('sanitizeCell: awalan formula diberi apostrof, teks biasa & angka tidak berubah', () => {
  for (const bad of ['=1+1', '+62812', '-5', '@SUM(A1)', '\tcmd', '\rcmd']) {
    assert.equal(sanitizeCell(bad), `'${bad}`);
  }
  assert.equal(sanitizeCell('Budi'), 'Budi');
  assert.equal(sanitizeCell('a=b'), 'a=b');
  assert.equal(sanitizeCell(-5), -5);
  assert.equal(sanitizeCell(null), null);
});

test('formatWib: UTC dikonversi ke WIB (+7), nilai kosong/invalid -> string kosong', () => {
  assert.equal(formatWib(new Date('2026-11-25T05:05:09Z')), '2026-11-25 12:05:09');
  assert.equal(formatWib(new Date('2026-11-25T17:30:00Z')), '2026-11-26 00:30:00'); // lewat tengah malam
  assert.equal(formatWib(null), '');
  assert.equal(formatWib('bukan tanggal'), '');
  assert.equal(todayWib(new Date('2026-11-25T18:00:00Z')), '2026-11-26');
});

test('toCsv: BOM, pemisah ;, CRLF, koma desimal, escape kutip/titik koma/baris baru', () => {
  const csv = toCsv(cols, [
    { name: 'Rosie; "Putri"', kwh: 0.647, cost: 1579, at: new Date('2026-11-25T05:05:00Z') },
    { name: 'Multi\nbaris', kwh: null, cost: 0, at: null },
  ]);
  assert.ok(csv.startsWith('﻿'));
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines[0], 'Nama;Energi;Biaya;Waktu');
  assert.equal(lines[1], '"Rosie; ""Putri""";0,647;1579;2026-11-25 12:05:00');
  assert.equal(lines[2], '"Multi\nbaris";;0;');
  assert.equal(lines[3], ''); // baris akhir diakhiri CRLF
});

test('toCsv: nama berawalan = di-neutralkan, angka negatif tetap angka', () => {
  const csv = toCsv(cols, [{ name: '=HYPERLINK("x")', kwh: -1.5, cost: -200, at: null }]);
  const row = csv.split('\r\n')[1];
  assert.ok(row.startsWith(`"'=HYPERLINK(""x"")"`), row);
  assert.ok(row.endsWith(';-1,500;-200;'), row);
});

test('toXlsxBuffer: sheet valid, tipe sel asli, header beku, formula ternetralkan', async () => {
  const buf = await toXlsxBuffer('Uji', cols, [
    { name: '=cmd', kwh: 0.195, cost: 476, at: new Date('2026-11-25T05:05:00Z') },
    { name: 'Budi', kwh: null, cost: 0, at: null },
  ]);
  assert.equal(buf.subarray(0, 2).toString(), 'PK'); // zip/xlsx
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const ws = wb.getWorksheet('Uji');
  assert.equal(ws.rowCount, 3);
  assert.equal(ws.getCell('A1').value, 'Nama');
  assert.equal(ws.getCell('A2').value, "'=cmd");
  assert.equal(ws.getCell('B2').value, 0.195);
  assert.equal(typeof ws.getCell('C2').value, 'number');
  // sel tanggal menampilkan jam WIB (disimpan +7 jam agar Excel tanpa zona waktu tampil benar)
  assert.equal(ws.getCell('D2').value.toISOString(), '2026-11-25T12:05:00.000Z');
  assert.equal(ws.getCell('B3').value, null);
  assert.equal(ws.views[0].state, 'frozen');
});

test('buildTransactionsWhere: tanpa filter = 1=1; semua filter dipasang berurutan, status/billing uppercase', () => {
  assert.deepEqual(buildTransactionsWhere({}), { where: '1=1', params: [] });
  const r = buildTransactionsWhere({
    location: '3', machine: '2', channel: '5', user: '9',
    status: 'completed', billing: 'trial', from: '2026-11-01', to: '2026-11-26',
  });
  assert.deepEqual(r.params, ['3', '2', '5', '9', 'COMPLETED', 'TRIAL', '2026-11-01', '2026-11-26']);
  assert.match(r.where, /c\.station_id = \?.*c\.device_id = \?.*s\.channel_id = \?.*s\.user_id = \?.*s\.status = \?.*s\.billing_type = \?.*s\.start_time >= \?.*s\.start_time < DATE_ADD/);
});

test('buildDateRange & isIsoDate', () => {
  assert.deepEqual(buildDateRange('t.created_at', {}), { sql: '', params: [] });
  const r = buildDateRange('t.created_at', { from: '2026-11-01', to: '2026-11-26' });
  assert.equal(r.sql, ' AND t.created_at >= ? AND t.created_at < DATE_ADD(?, INTERVAL 1 DAY)');
  assert.deepEqual(r.params, ['2026-11-01', '2026-11-26']);
  assert.equal(isIsoDate('2026-11-26'), true);
  for (const bad of ['26-11-2026', '2026-11-26; DROP', '', undefined, ['2026-11-26']]) {
    assert.equal(isIsoDate(bad), false);
  }
});
