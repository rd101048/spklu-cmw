import { useEffect, useState, type ReactNode } from 'react';
import { Download, FileSpreadsheet, FileText, MapPin, ScrollText, Users, WalletCards } from 'lucide-react';
import { api } from '../../lib/api';
import { downloadExport, type ExportDataset, type ExportFormat } from '../../lib/export';
import { Button, Card } from '../../components/ui';
import { useToast } from '../../components/overlay';
import { PageHeader } from './shared';
import type { Paged } from '../../lib/types';

interface StationOpt { id: number; name: string }

const DATASETS: { key: ExportDataset; title: string; desc: string; icon: ReactNode }[] = [
  { key: 'transactions', title: 'Log Transaksi', desc: 'Sesi charging: pengguna, lokasi, energi, biaya, status', icon: <ScrollText size={20} /> },
  { key: 'topups', title: 'Top-Up', desc: 'Permintaan top-up dan aksi saldo oleh admin', icon: <WalletCards size={20} /> },
  { key: 'users', title: 'Pengguna', desc: 'Daftar akun, saldo, role, dan status', icon: <Users size={20} /> },
  { key: 'stations', title: 'Lokasi & Mesin', desc: 'Lokasi SPKLU, mesin, dan status tiap channel', icon: <MapPin size={20} /> },
];

const FORMATS: { key: ExportFormat; title: string; desc: string; icon: ReactNode }[] = [
  { key: 'xlsx', title: 'Excel (.xlsx)', desc: 'Kolom rapi, angka & tanggal bertipe asli', icon: <FileSpreadsheet size={18} /> },
  { key: 'csv', title: 'CSV (.csv)', desc: 'Ringan; dibuka di Excel / Google Sheets', icon: <FileText size={18} /> },
];

const sel = 'rounded-control border border-line bg-white px-3 py-2.5 text-[12.5px] font-semibold outline-none focus:border-cmw-500';

export default function Export() {
  const toast = useToast();
  const [dataset, setDataset] = useState<ExportDataset>('transactions');
  const [format, setFormat] = useState<ExportFormat>('xlsx');
  const [f, setF] = useState<Record<string, string>>({});
  const [stations, setStations] = useState<StationOpt[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<Paged<StationOpt>>('/admin/locations?limit=100').then((r) => setStations(r.data)).catch(() => {});
  }, []);

  const pick = (d: ExportDataset) => { setDataset(d); setF({}); };
  const set = (k: string, v: string) => setF((prev) => ({ ...prev, [k]: v }));
  const hasDates = dataset === 'transactions' || dataset === 'topups';

  const run = async () => {
    if (f.from && f.to && f.from > f.to) {
      toast('err', 'Tanggal awal tidak boleh setelah tanggal akhir.');
      return;
    }
    setBusy(true);
    try {
      const name = await downloadExport(dataset, format, f);
      toast('ok', `File ${name} diunduh.`);
    } catch (err) {
      toast('err', err instanceof Error ? err.message : 'Export gagal.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Export Data"
        sub="Unduh data sebagai file Excel atau CSV — waktu dalam WIB"
        icon={<Download size={20} />}
      />

      <p className="mb-2.5 text-[11px] font-bold uppercase tracking-wider text-ink-400">1. Pilih data</p>
      <div className="mb-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {DATASETS.map((d) => {
          const on = d.key === dataset;
          return (
            <button
              key={d.key}
              type="button"
              aria-pressed={on}
              onClick={() => pick(d.key)}
              className={`flex cursor-pointer items-start gap-3 rounded-card border-2 bg-white p-4 text-left shadow-card transition-all duration-200 ${on ? 'border-cmw-600' : 'border-transparent hover:border-cmw-100'}`}
            >
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${on ? 'bg-cmw-600 text-white' : 'bg-surface-sunken text-ink-600'}`}>
                {d.icon}
              </span>
              <span>
                <span className="block text-[14px] font-extrabold">{d.title}</span>
                <span className="mt-0.5 block text-[12px] leading-snug text-ink-400">{d.desc}</span>
              </span>
            </button>
          );
        })}
      </div>

      <Card className="!translate-y-0 hover:!translate-y-0">
        <p className="mb-3 text-[11px] font-bold uppercase tracking-wider text-ink-400">2. Filter (opsional)</p>
        <div className="mb-6 flex flex-wrap gap-2.5">
          {dataset === 'transactions' && (
            <>
              <select aria-label="Filter lokasi" className={sel} value={f.location || ''} onChange={(e) => set('location', e.target.value)}>
                <option value="">Semua lokasi</option>
                {stations.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <select aria-label="Filter status" className={sel} value={f.status || ''} onChange={(e) => set('status', e.target.value)}>
                <option value="">Semua status</option>
                <option value="completed">Selesai</option>
                <option value="active">Berjalan</option>
                <option value="stopped">Dihentikan</option>
                <option value="fault">Gangguan</option>
              </select>
              <select aria-label="Filter billing" className={sel} value={f.billing || ''} onChange={(e) => set('billing', e.target.value)}>
                <option value="">Payment + Trial</option>
                <option value="payment">Payment saja</option>
                <option value="trial">Trial saja</option>
              </select>
            </>
          )}
          {dataset === 'topups' && (
            <select aria-label="Filter status top-up" className={sel} value={f.status || ''} onChange={(e) => set('status', e.target.value)}>
              <option value="">Semua permintaan</option>
              <option value="pending">Menunggu</option>
              <option value="approved">Disetujui</option>
              <option value="rejected">Ditolak</option>
              <option value="admin">Aksi saldo admin</option>
            </select>
          )}
          {dataset === 'users' && (
            <input
              aria-label="Cari nama atau email"
              placeholder="Cari nama / email…"
              className={`${sel} w-64`}
              value={f.search || ''}
              onChange={(e) => set('search', e.target.value)}
            />
          )}
          {hasDates && (
            <>
              <input aria-label="Dari tanggal" type="date" className={sel} value={f.from || ''} onChange={(e) => set('from', e.target.value)} />
              <input aria-label="Sampai tanggal" type="date" className={sel} value={f.to || ''} onChange={(e) => set('to', e.target.value)} />
            </>
          )}
          {dataset === 'stations' && (
            <p className="py-2 text-[13px] text-ink-400">Seluruh lokasi, mesin, dan channel akan disertakan.</p>
          )}
        </div>

        <p className="mb-3 text-[11px] font-bold uppercase tracking-wider text-ink-400">3. Format file</p>
        <div className="mb-6 grid gap-3 sm:grid-cols-2">
          {FORMATS.map((o) => {
            const on = o.key === format;
            return (
              <button
                key={o.key}
                type="button"
                aria-pressed={on}
                onClick={() => setFormat(o.key)}
                className={`flex cursor-pointer items-center gap-3 rounded-control border-2 px-4 py-3 text-left transition-colors ${on ? 'border-cmw-600 bg-cmw-100/40' : 'border-line hover:border-cmw-100'}`}
              >
                <span className={on ? 'text-cmw-600' : 'text-ink-400'}>{o.icon}</span>
                <span>
                  <span className="block text-[13px] font-bold">{o.title}</span>
                  <span className="block text-[11.5px] text-ink-400">{o.desc}</span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-ink-400">Maksimal 50.000 baris per file. Persempit rentang tanggal bila lebih.</p>
          <Button loading={busy} onClick={run}>
            <Download size={16} /> Unduh
          </Button>
        </div>
      </Card>
    </div>
  );
}
