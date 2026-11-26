// Tombol "Export" dengan menu kecil CSV / Excel — mengikuti filter yang sedang aktif di halaman.
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, FileSpreadsheet, FileText } from 'lucide-react';
import { Button } from '../../components/ui';
import { useToast } from '../../components/overlay';
import { downloadExport, type ExportDataset, type ExportFormat } from '../../lib/export';

const OPTIONS: { format: ExportFormat; label: string; hint: string; icon: typeof FileText }[] = [
  { format: 'xlsx', label: 'Excel (.xlsx)', hint: 'Kolom rapi, siap dipakai', icon: FileSpreadsheet },
  { format: 'csv', label: 'CSV (.csv)', hint: 'Ringan, untuk diolah lagi', icon: FileText },
];

export default function ExportButton({ dataset, params }: {
  dataset: ExportDataset; params?: Record<string, string>;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Tutup saat klik luar / Escape (pola sama dengan dropdown notifikasi).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = async (format: ExportFormat) => {
    setOpen(false);
    setBusy(true);
    try {
      const name = await downloadExport(dataset, format, params);
      toast('ok', `File ${name} diunduh.`);
    } catch (err) {
      toast('err', err instanceof Error ? err.message : 'Export gagal.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={ref} className="relative">
      <Button
        variant="outline"
        loading={busy}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Download size={16} /> Export <ChevronDown size={14} />
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 z-20 mt-2 w-60 rounded-card border border-line bg-white p-1.5 shadow-raise">
          {OPTIONS.map(({ format, label, hint, icon: Icon }) => (
            <button
              key={format}
              role="menuitem"
              type="button"
              onClick={() => run(format)}
              className="flex w-full cursor-pointer items-center gap-3 rounded-control px-3 py-2.5 text-left transition-colors hover:bg-surface-sunken"
            >
              <Icon size={18} className="shrink-0 text-cmw-600" />
              <span>
                <span className="block text-[13px] font-bold">{label}</span>
                <span className="block text-[11.5px] text-ink-400">{hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
