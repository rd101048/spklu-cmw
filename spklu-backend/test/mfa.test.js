import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateOtpCode, hashSecret, verifySecret,
  generateDeviceLookupId, generateDeviceSecret,
  buildDeviceCookieValue, parseDeviceCookieValue, isExpired,
  OTP_EXPIRY_MS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, DEVICE_TRUST_MS,
} from '../src/services/mfa.js';

test('generateOtpCode: selalu 6 digit numerik, zero-padded', () => {
  for (let i = 0; i < 50; i++) {
    const code = generateOtpCode();
    assert.match(code, /^\d{6}$/);
  }
});

test('hashSecret/verifySecret: roundtrip cocok, salah tertolak', async () => {
  const hash = await hashSecret('123456');
  assert.equal(await verifySecret('123456', hash), true);
  assert.equal(await verifySecret('654321', hash), false);
});

test('generateDeviceLookupId/generateDeviceSecret: unik & non-kosong', () => {
  const a = generateDeviceLookupId();
  const b = generateDeviceLookupId();
  assert.notEqual(a, b);
  assert.ok(a.length >= 16);
  const s = generateDeviceSecret();
  assert.ok(s.length >= 32);
});

test('buildDeviceCookieValue/parseDeviceCookieValue: roundtrip', () => {
  const value = buildDeviceCookieValue('lookup123', 'secretABC');
  assert.equal(value, 'lookup123.secretABC');
  assert.deepEqual(parseDeviceCookieValue(value), { lookupId: 'lookup123', secret: 'secretABC' });
});

test('parseDeviceCookieValue: format tidak valid -> null', () => {
  assert.equal(parseDeviceCookieValue(undefined), null);
  assert.equal(parseDeviceCookieValue(''), null);
  assert.equal(parseDeviceCookieValue('tanpa-titik'), null);
  assert.equal(parseDeviceCookieValue('terlalu.banyak.titik'), null);
});

test('isExpired: bandingkan ke waktu sekarang', () => {
  assert.equal(isExpired(new Date(Date.now() - 1000)), true);
  assert.equal(isExpired(new Date(Date.now() + 60_000)), false);
});

test('konstanta waktu sesuai spec', () => {
  assert.equal(OTP_EXPIRY_MS, 5 * 60 * 1000);
  assert.equal(OTP_MAX_ATTEMPTS, 5);
  assert.equal(OTP_RESEND_COOLDOWN_MS, 60 * 1000);
  assert.equal(DEVICE_TRUST_MS, 30 * 24 * 60 * 60 * 1000);
});
