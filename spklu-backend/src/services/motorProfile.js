// Validasi & normalisasi field profil motor (dipakai POST/PATCH /admin/motors).
// Rentang nilai elektrik memakai konstanta yang SAMA dengan buildSetParam(),
// supaya profil yang lolos disimpan dijamin diterima firmware saat auto-sync
// di awal sesi charging (spec 2026-08-07). Dipisah dari router supaya bisa
// diuji tanpa menyeret Express.
import { assertParamRange } from './commands.js';

// Nama kolom DB -> nama parameter firmware di PARAM_RANGE.
const ELECTRIC_FIELDS = {
  vset_v: 'vset', iset_a: 'iset', ocp_a: 'ocp', otp_c: 'otp', lvp_v: 'lvp',
};

const NUMERIC_FIELDS = [
  'max_power_kw', 'batt_cap_kwh', 'fw_slot',
  'vset_v', 'iset_a', 'ocp_a', 'otp_c', 'lvp_v',
];

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export function motorFields(body) {
  const f = {};
  for (const k of ['brand', 'model', 'category']) if (body[k] !== undefined) f[k] = body[k];
  for (const k of NUMERIC_FIELDS) if (body[k] !== undefined) f[k] = Number(body[k]);
  if (body.is_active !== undefined) f.is_active = body.is_active ? 1 : 0;

  if (f.fw_slot !== undefined && !(Number.isInteger(f.fw_slot) && f.fw_slot >= 0 && f.fw_slot <= 9)) {
    throw badRequest('fw_slot harus 0..9 (slot M0..M9 firmware)');
  }

  for (const [col, param] of Object.entries(ELECTRIC_FIELDS)) {
    if (f[col] === undefined) continue;
    try {
      assertParamRange(param, f[col]);
    } catch (err) {
      // Pesan dari commands.js memakai nama parameter firmware; ganti ke nama
      // kolom supaya admin melihat nama field yang sama dengan form-nya.
      throw badRequest(err.message.replace(param, col));
    }
  }
  return f;
}

// Pemeriksaan lintas-field. Dipanggil terpisah karena PATCH parsial perlu
// digabung dulu dengan baris yang sudah ada di DB sebelum diperiksa.
export function assertMotorCoherent(values) {
  const { iset_a: iset, ocp_a: ocp } = values;
  if (iset === undefined || ocp === undefined || iset === null || ocp === null) return;
  if (Number(ocp) < Number(iset)) {
    throw badRequest(`ocp_a (${ocp}) harus >= iset_a (${iset})`);
  }
}
