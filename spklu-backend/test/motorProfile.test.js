import { test } from 'node:test';
import assert from 'node:assert/strict';
import { motorFields, assertMotorCoherent } from '../src/services/motorProfile.js';

const VALID = {
  brand: 'Honda', model: 'PCX', category: 'MATIC',
  fw_slot: 0, vset_v: 60, iset_a: 15, ocp_a: 16, otp_c: 65, lvp_v: 85,
};

test('motorFields meneruskan field valid apa adanya', () => {
  const f = motorFields(VALID);
  assert.equal(f.brand, 'Honda');
  assert.equal(f.fw_slot, 0);
  assert.equal(f.vset_v, 60);
  assert.equal(f.lvp_v, 85);
});

test('motorFields mengubah angka berbentuk string menjadi Number', () => {
  const f = motorFields({ ...VALID, vset_v: '60.5', fw_slot: '3' });
  assert.equal(f.vset_v, 60.5);
  assert.equal(f.fw_slot, 3);
});

test('motorFields menolak fw_slot di luar 0..9', () => {
  assert.throws(() => motorFields({ ...VALID, fw_slot: 10 }), /fw_slot/);
  assert.throws(() => motorFields({ ...VALID, fw_slot: -1 }), /fw_slot/);
  assert.throws(() => motorFields({ ...VALID, fw_slot: 1.5 }), /fw_slot/);
});

test('motorFields menolak nilai elektrik di luar rentang firmware', () => {
  assert.throws(() => motorFields({ ...VALID, vset_v: 0 }), /vset_v/);
  assert.throws(() => motorFields({ ...VALID, vset_v: 126 }), /vset_v/);
  assert.throws(() => motorFields({ ...VALID, iset_a: 51 }), /iset_a/);
  assert.throws(() => motorFields({ ...VALID, ocp_a: 53 }), /ocp_a/);
  assert.throws(() => motorFields({ ...VALID, otp_c: 59 }), /otp_c/);
  assert.throws(() => motorFields({ ...VALID, otp_c: 121 }), /otp_c/);
  assert.throws(() => motorFields({ ...VALID, lvp_v: 9 }), /lvp_v/);
  assert.throws(() => motorFields({ ...VALID, lvp_v: 146 }), /lvp_v/);
});

test('motorFields menerima nilai tepat di batas rentang', () => {
  assert.equal(motorFields({ ...VALID, vset_v: 1 }).vset_v, 1);
  assert.equal(motorFields({ ...VALID, vset_v: 125 }).vset_v, 125);
  assert.equal(motorFields({ ...VALID, otp_c: 60 }).otp_c, 60);
  assert.equal(motorFields({ ...VALID, otp_c: 120 }).otp_c, 120);
});

test('motorFields melempar error dengan status 400', () => {
  try {
    motorFields({ ...VALID, vset_v: 999 });
    assert.fail('seharusnya melempar');
  } catch (err) {
    assert.equal(err.status, 400);
  }
});

test('motorFields hanya memproses field yang dikirim (PATCH parsial)', () => {
  const f = motorFields({ brand: 'Yamaha' });
  assert.deepEqual(f, { brand: 'Yamaha' });
});

test('motorFields menormalkan is_active menjadi 1/0', () => {
  assert.equal(motorFields({ is_active: true }).is_active, 1);
  assert.equal(motorFields({ is_active: false }).is_active, 0);
});

test('assertMotorCoherent menolak ocp_a lebih kecil dari iset_a', () => {
  assert.throws(() => assertMotorCoherent({ iset_a: 20, ocp_a: 15 }), /ocp_a/);
});

test('assertMotorCoherent menerima ocp_a sama dengan atau lebih besar dari iset_a', () => {
  assert.doesNotThrow(() => assertMotorCoherent({ iset_a: 15, ocp_a: 15 }));
  assert.doesNotThrow(() => assertMotorCoherent({ iset_a: 15, ocp_a: 16 }));
});

test('assertMotorCoherent melewati pemeriksaan kalau salah satu nilai tidak ada', () => {
  assert.doesNotThrow(() => assertMotorCoherent({ iset_a: 15 }));
  assert.doesNotThrow(() => assertMotorCoherent({ ocp_a: 15 }));
  assert.doesNotThrow(() => assertMotorCoherent({}));
});
