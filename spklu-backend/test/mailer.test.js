import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOtpEmail } from '../src/services/mailer.js';

test('buildOtpEmail: subjek & isi memuat kode, tidak ada placeholder tersisa', () => {
  const { subject, text, html } = buildOtpEmail('482913');
  assert.equal(subject, 'Kode verifikasi CMW Charge');
  assert.match(text, /482913/);
  assert.match(text, /5 menit/);
  assert.match(html, /482913/);
  assert.doesNotMatch(text, /\$\{|undefined/);
});
