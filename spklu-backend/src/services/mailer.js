// Pengiriman OTP via email (Gmail SMTP/nodemailer). Di luar production,
// kalau SMTP_* belum di-set (dev lokal), kode dicetak ke console alih-alih
// dikirim — supaya alur MFA tetap bisa dites tanpa akun email sungguhan.
import nodemailer from 'nodemailer';
import { config } from '../config.js';

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  if (!config.smtp.host || !config.smtp.user || !config.smtp.pass) return null;
  transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: { user: config.smtp.user, pass: config.smtp.pass },
    // Tanpa timeout, host SMTP yang "reachable tapi hang" menahan request
    // Express (dan koneksi pool DB-nya) selama menit-menitan (Important I5).
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return transporter;
}

export function buildOtpEmail(code) {
  return {
    subject: 'Kode verifikasi CMW Charge',
    text: `Kode verifikasi Anda: ${code}\n\nBerlaku 5 menit. Jangan bagikan kode ini ke siapa pun.`,
    html: `<p>Kode verifikasi Anda:</p>`
      + `<p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p>`
      + `<p>Berlaku 5 menit. Jangan bagikan kode ini ke siapa pun.</p>`,
  };
}

export async function sendOtpEmail(to, code) {
  const { subject, text, html } = buildOtpEmail(code);
  const t = getTransporter();
  if (!t) {
    if (process.env.NODE_ENV === 'production') {
      const err = new Error('SMTP belum dikonfigurasi — kode OTP tidak bisa dikirim');
      err.status = 503;
      // Important 1: pesan ini ditulis oleh kita sendiri di atas (bukan
      // diteruskan dari nodemailer/driver lain), jadi aman ditampilkan ke
      // klien — beri tanda eksplisit supaya app.js tahu ini boleh di-expose,
      // bukan menyimpulkannya dari status code semata.
      err.expose = true;
      throw err;
    }
    console.warn(`[mailer] SMTP belum di-set (dev) — kode OTP untuk ${to}: ${code}`);
    return;
  }
  try {
    await t.sendMail({ from: config.smtp.from, to, subject, text, html });
  } catch (err) {
    // Error ini datang dari nodemailer (pihak ketiga) — bisa berisi teks
    // spesifik akun/infra (mis. EAUTH "Username and Password not accepted",
    // atau ENOTFOUND nama host SMTP). SENGAJA TIDAK diberi err.expose = true:
    // beda dengan cabang "SMTP belum dikonfigurasi" di atas (pesan kita
    // sendiri), pesan nodemailer tidak aman ditampilkan ke klien — app.js
    // akan memaskingnya jadi pesan generik meski statusnya tetap 503
    // (lihat mfaChallenges.js yg membungkus jadi ApiError 503 by default).
    throw err;
  }
}
