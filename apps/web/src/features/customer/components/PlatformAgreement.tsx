import { Link } from 'react-router';
import { ShieldCheck } from 'lucide-react';
import { cx } from '@fixora/ui';
import { PLATFORM_NOTE_POINTS } from '../platformNote';

/** Mandatory tick before booking or paying: RapidFix is only a platform; the customer looks after their own belongings. */
export function PlatformAgreement({ agreed, onChange, className, action = 'booking' }: { agreed: boolean; onChange(v: boolean): void; className?: string; action?: 'booking' | 'payment' }) {
  return (
    <section className={cx('rounded-2xl border border-warning/40 bg-warning-soft p-4', className)}>
      <h2 className="flex items-center gap-2 text-[15px] font-semibold text-slate-900">
        <ShieldCheck className="size-5 shrink-0 text-warning" aria-hidden /> Important — please read
      </h2>
      <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-slate-700">
        {PLATFORM_NOTE_POINTS.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      <label className="mt-3 flex cursor-pointer items-start gap-2.5 text-sm font-medium text-slate-900">
        <input type="checkbox" checked={agreed} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-5 shrink-0 accent-fixora-blue" />
        <span>
          I understand and agree. I am responsible for my belongings during the visit, and I accept the{' '}
          <Link to="/terms#belongings" className="text-fixora-blue underline">
            Terms &amp; Conditions
          </Link>
          .
        </span>
      </label>
      {!agreed && <p className="mt-2 text-xs text-slate-600">{action === 'payment' ? 'Tick the box before making the payment.' : 'Tick the box to confirm your booking.'}</p>}
    </section>
  );
}
