import { useState, type FormEvent } from 'react';
import { LogOut } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { api, ApiError } from '../../lib/api';
import { Button, Card, Field } from '../../components/ui';
import { Modal, ConfirmDialog } from '../../components/overlay';

export default function Profile() {
  const { user, logout, refresh } = useAuth();
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busyProfile, setBusyProfile] = useState(false);
  const [busyPass, setBusyPass] = useState(false);
  const [logoutConfirm, setLogoutConfirm] = useState(false);
  // challengeId adalah string opaque "<id>.<secret>" — jangan pernah dilog atau dirender.
  const [mfaChallengeId, setMfaChallengeId] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [disablePw, setDisablePw] = useState('');
  const [disableOpen, setDisableOpen] = useState(false);
  const [mfaBusy, setMfaBusy] = useState(false);

  const initials = (user?.fullName || '?')
    .split(' ').slice(0, 2).map((w) => w[0]).join('').toUpperCase();

  // Salah satu modal MFA sedang terbuka: pesan `msg` dirender di dalam modal
  // (lihat di bawah) supaya tidak tersembunyi di balik overlay blur, dan TIDAK
  // dobel-render di paragraf level halaman.
  const mfaModalOpen = mfaChallengeId !== null || disableOpen;
  const msgBanner = msg && (
    <p className={`rounded-control px-4 py-3 text-[13px] font-semibold ${msg.kind === 'ok' ? 'bg-energy-50 text-energy-700' : 'bg-danger-50 text-danger-700'}`} role="alert">
      {msg.text}
    </p>
  );

  const saveProfile = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setMsg(null); setBusyProfile(true);
    const f = new FormData(e.currentTarget);
    try {
      await api.patch('/user/me', { name: f.get('name'), phone: f.get('phone') });
      await refresh();
      setMsg({ kind: 'ok', text: 'Profil tersimpan.' });
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan' });
    } finally { setBusyProfile(false); }
  };

  const changePassword = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setMsg(null); setBusyPass(true);
    const f = new FormData(e.currentTarget);
    try {
      await api.post('/user/me/password', { old: f.get('old'), new: f.get('new') });
      (e.target as HTMLFormElement).reset();
      setMsg({ kind: 'ok', text: 'Password diubah.' });
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Gagal mengubah password' });
    } finally { setBusyPass(false); }
  };

  // Reset seluruh state tantangan OTP — dipakai saat modal ditutup manual
  // agar tantangan setengah-jalan tidak menyangkut ke percobaan berikutnya.
  const closeEnableMfa = () => { setMfaChallengeId(null); setOtpCode(''); };
  const closeDisableMfa = () => { setDisableOpen(false); setDisablePw(''); };

  const startEnableMfa = async () => {
    setMsg(null); setMfaBusy(true);
    try {
      const r = await api.post<{ challengeId: string }>('/user/me/mfa/enable');
      setMfaChallengeId(r.challengeId);
    } catch (err) {
      // 409 = MFA sudah aktif di akun ini (mis. tab lain baru saja mengaktifkannya).
      // Sinkronkan kartu ke kenyataan server alih-alih membiarkannya basi.
      if (err instanceof ApiError && err.status === 409) await refresh();
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Gagal memulai aktivasi verifikasi 2 langkah' });
    } finally { setMfaBusy(false); }
  };

  const confirmEnableMfa = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!mfaChallengeId) return;
    setMsg(null); setMfaBusy(true);
    try {
      await api.post('/user/me/mfa/verify-enable', { challengeId: mfaChallengeId, code: otpCode });
      closeEnableMfa();
      await refresh();
      setMsg({ kind: 'ok', text: 'Verifikasi 2 langkah aktif.' });
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Kode verifikasi salah atau sudah kedaluwarsa' });
    } finally { setMfaBusy(false); }
  };

  const confirmDisableMfa = async () => {
    setMsg(null); setMfaBusy(true);
    try {
      await api.post('/user/me/mfa/disable', { password: disablePw });
      closeDisableMfa();
      await refresh();
      setMsg({ kind: 'ok', text: 'Verifikasi 2 langkah dinonaktifkan.' });
    } catch (err) {
      // 403 = password salah — modal tetap terbuka agar user bisa coba lagi.
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Password salah' });
    } finally { setMfaBusy(false); }
  };

  return (
    <div className="flex flex-col gap-5">
      <button
        onClick={() => setLogoutConfirm(true)}
        className="rise-in flex cursor-pointer items-center gap-4 rounded-card text-left transition-opacity hover:opacity-80"
      >
        <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-grad-deep font-display text-xl font-extrabold text-white shadow-glow">
          {initials}
        </div>
        <div>
          <h1 className="font-display text-lg font-extrabold">{user?.fullName}</h1>
          <p className="text-sm text-ink-400">{user?.email}</p>
        </div>
      </button>

      {!mfaModalOpen && msgBanner}

      <Card className="rise-in" style={{ animationDelay: '60ms' }}>
        <h2 className="mb-4 font-display text-[15px] font-bold">Data akun</h2>
        <form onSubmit={saveProfile} className="flex flex-col gap-4">
          <Field label="Nama lengkap" name="name" defaultValue={user?.fullName} required />
          <Field label="No. HP" name="phone" type="tel" defaultValue={user?.phone ?? ''} />
          <Button type="submit" loading={busyProfile}>Simpan perubahan</Button>
        </form>
      </Card>

      <Card className="rise-in" style={{ animationDelay: '120ms' }}>
        <h2 className="mb-4 font-display text-[15px] font-bold">Ubah password</h2>
        <form onSubmit={changePassword} className="flex flex-col gap-4">
          <Field label="Password lama" name="old" type="password" required autoComplete="current-password" />
          <Field label="Password baru" name="new" type="password" required minLength={8} autoComplete="new-password" hint="Minimal 8 karakter." />
          <Button type="submit" variant="outline" loading={busyPass}>Ubah password</Button>
        </form>
      </Card>

      <Card className="rise-in" style={{ animationDelay: '150ms' }}>
        <h2 className="mb-1 font-display text-[15px] font-bold">Verifikasi 2 langkah</h2>
        <p className="mb-4 text-sm text-ink-400">
          {user?.mfaEnabled
            ? 'Aktif — setiap login dari perangkat baru akan diminta kode dari email Anda.'
            : 'Belum aktif — aktifkan untuk lapisan keamanan tambahan saat login.'}
        </p>
        {user?.mfaEnabled ? (
          <Button variant="danger" onClick={() => setDisableOpen(true)}>Nonaktifkan</Button>
        ) : (
          <Button onClick={startEnableMfa} loading={mfaBusy}>Aktifkan verifikasi 2 langkah</Button>
        )}
      </Card>

      <Button variant="danger" onClick={() => setLogoutConfirm(true)} className="rise-in" style={{ animationDelay: '180ms' }}>
        <LogOut size={16} /> Keluar
      </Button>

      <ConfirmDialog
        open={logoutConfirm}
        onClose={() => setLogoutConfirm(false)}
        onConfirm={logout}
        title="Keluar dari akun?"
        body="Anda perlu login kembali untuk mengakses akun CMW Charge."
        confirmLabel="Ya, keluar"
        danger
      />

      <Modal open={mfaChallengeId !== null} onClose={closeEnableMfa} title="Masukkan kode verifikasi">
        <p className="mb-4 text-sm text-ink-600">Kode 6 digit sudah dikirim ke <b>{user?.email}</b>.</p>
        {mfaChallengeId !== null && msgBanner && <div className="mb-4">{msgBanner}</div>}
        <form onSubmit={confirmEnableMfa} className="flex flex-col gap-4">
          <Field
            label="Kode OTP" name="otp" required inputMode="numeric" minLength={6} maxLength={6}
            value={otpCode} onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          <Button type="submit" loading={mfaBusy} disabled={otpCode.length !== 6}>Verifikasi & aktifkan</Button>
        </form>
      </Modal>

      <Modal open={disableOpen} onClose={closeDisableMfa} title="Nonaktifkan verifikasi 2 langkah">
        <p className="mb-4 text-sm text-ink-600">Masukkan password akun Anda untuk konfirmasi.</p>
        {disableOpen && msgBanner && <div className="mb-4">{msgBanner}</div>}
        <form onSubmit={(e) => { e.preventDefault(); confirmDisableMfa(); }} className="flex flex-col gap-4">
          <Field
            label="Password" name="pw" type="password" required autoComplete="current-password"
            value={disablePw} onChange={(e) => setDisablePw(e.target.value)}
          />
          <Button type="submit" variant="danger" loading={mfaBusy} disabled={!disablePw}>
            Nonaktifkan
          </Button>
        </form>
      </Modal>
    </div>
  );
}
