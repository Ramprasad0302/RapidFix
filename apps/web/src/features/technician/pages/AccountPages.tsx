import { IfscHint } from '../../partner/PartnerProfileForm';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CircleCheck, CircleX, Clock3, FileUp, Landmark, Play, ShieldCheck, Star, Trash2, TrendingUp } from 'lucide-react';
import type { DepositTransactionDto, TechnicianDetailsDto, TechnicianDocumentDto, TechnicianServicesDto } from '@fixora/shared-types';
import { formatINR } from '@fixora/shared-utils';
import { payWithRazorpay } from '../../../lib/razorpay';
import { Alert, Button, TextField, cx } from '@fixora/ui';
import { PageHeader } from '../../../components/PageHeader';
import { CenteredSpinner, EmptyState, ErrorState } from '../../../components/States';
import { PrivateThumb } from '../../../components/PrivateFile';
import { documentUploadApi, technicianApi } from '../../../lib/endpoints';
import { compressImage } from '../../../lib/imageCompress';
import { formatDate } from '../../../lib/format';
import { isNativeApp, nativeCall } from '../../../lib/nativeApp';
import { toast } from '../../../store/toast';
import { MobileShell } from '../../customer/CustomerTabsLayout';
import { Stars } from '../../customer/components/BookingExtras';
import { PartnerProfileForm, toPartnerPayload, type PartnerFormValues } from '../../partner/PartnerProfileForm';

function Shell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <MobileShell>
      <PageHeader title={title} backTo="/technician/profile" />
      <main className="flex flex-col gap-4 px-4 pb-10">{children}</main>
    </MobileShell>
  );
}

// ─── Profile details & service area ──────────────────────────────────────

export function ProfileDetailsPage() {
  const details = useQuery({ queryKey: ['tech', 'details'], queryFn: technicianApi.details });
  return (
    <Shell title="Profile & Service Area">
      {details.isPending && <CenteredSpinner />}
      {details.isError && !details.data && <ErrorState error={details.error} onRetry={() => void details.refetch()} />}
      {details.data && <ProfileForm d={details.data} />}
    </Shell>
  );
}

function ProfileForm({ d }: { d: TechnicianDetailsDto }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const save = useMutation({
    mutationFn: (v: PartnerFormValues) => {
      const { skills: _skills, serviceIds: _serviceIds, ...rest } = toPartnerPayload(v);
      return technicianApi.updateProfile(rest);
    },
    onSuccess: (updated) => {
      qc.setQueryData(['tech', 'details'], updated);
      void qc.invalidateQueries({ queryKey: ['tech', 'profile'] });
      toast('Profile updated');
      navigate('/technician/profile');
    },
  });
  const defaults: PartnerFormValues = {
    name: d.name,
    email: d.email ?? '',
    dateOfBirth: d.dateOfBirth ?? '',
    alternatePhone: d.alternatePhone?.replace(/^\+91/, '') ?? '',
    hasOwnTools: d.hasOwnTools,
    hasVehicle: d.hasVehicle,
    experienceYears: d.experienceYears,
    bio: d.bio ?? '',
    languages: d.languages,
    serviceRadiusKm: d.serviceRadiusKm,
    addressLine: d.addressLine ?? '',
    villageTown: d.villageTown,
    district: d.district,
    state: d.state,
    pincode: d.pincode,
    baseLatitude: d.baseLatitude,
    baseLongitude: d.baseLongitude,
    skills: d.skills.map((s) => s.id),
    serviceIds: [],
  };
  return (
    <>
      {d.verificationStatus !== 'VERIFIED' && (
        <Alert tone="info">
          {d.verificationStatus === 'PENDING'
            ? 'Your account is under verification. Upload your documents so RapidFix can approve you faster.'
            : `Account status: ${d.verificationStatus}.${d.rejectionReason ? ` ${d.rejectionReason}` : ''}`}
        </Alert>
      )}
      <PartnerProfileForm defaults={defaults} submitLabel="Save changes" pending={save.isPending} error={save.error?.message} onSubmit={(v) => save.mutate(v)} />
    </>
  );
}

// ─── Bank / UPI for payouts ──────────────────────────────────────────────

export function PayoutDetailsPage() {
  const qc = useQueryClient();
  const details = useQuery({ queryKey: ['tech', 'payout-details'], queryFn: technicianApi.payoutDetails });
  const [upi, setUpi] = useState<string | null>(null);
  const [holder, setHolder] = useState<string | null>(null);
  const [ifsc, setIfsc] = useState<string | null>(null);
  const [account, setAccount] = useState('');
  const [confirm, setConfirm] = useState('');

  const save = useMutation({
    mutationFn: () =>
      technicianApi.savePayoutDetails({
        payoutUpiId: (upi ?? details.data?.payoutUpiId ?? '').trim(),
        bankAccountHolder: (holder ?? details.data?.bankAccountHolder ?? '').trim(),
        bankIfsc: (ifsc ?? details.data?.bankIfsc ?? '').trim().toUpperCase(),
        ...(account && { bankAccountNumber: account }),
      }),
    onSuccess: (d) => {
      qc.setQueryData(['tech', 'payout-details'], d);
      setAccount('');
      setConfirm('');
      toast('Payout details saved');
    },
  });

  const d = details.data;
  const mismatch = account.length > 0 && confirm.length > 0 && account !== confirm;
  return (
    <Shell title="Bank & UPI Details">
      {details.isPending && <CenteredSpinner />}
      {details.isError && !details.data && <ErrorState error={details.error} onRetry={() => void details.refetch()} />}
      {d && (
        <>
          <p className="flex items-start gap-2 rounded-xl bg-fixora-blue-soft px-3.5 py-3 text-sm text-slate-700">
            <ShieldCheck className="mt-0.5 size-4.5 shrink-0 text-fixora-blue" aria-hidden />
            Payouts are sent here. Your account number is encrypted and only the last 4 digits are ever shown.
          </p>
          <TextField label="UPI ID" placeholder="name@okbank" value={upi ?? d.payoutUpiId ?? ''} onChange={(e) => setUpi(e.target.value)} autoComplete="off" />
          <h3 className="mt-2 flex items-center gap-2 text-lg font-semibold text-slate-900">
            <Landmark className="size-5 text-fixora-blue" aria-hidden /> Bank account
          </h3>
          {d.bankAccountLast4 && (
            <p className="rounded-xl bg-slate-50 px-3.5 py-2.5 text-sm text-slate-700">
              Saved account ending <b>•••• {d.bankAccountLast4}</b>
              {d.bankIfsc && ` · ${d.bankIfsc}`}
            </p>
          )}
          <TextField label="Account holder name" value={holder ?? d.bankAccountHolder ?? ''} onChange={(e) => setHolder(e.target.value)} autoComplete="name" />
          <div>
            <TextField label="IFSC" value={ifsc ?? d.bankIfsc ?? ''} onChange={(e) => setIfsc(e.target.value.toUpperCase().slice(0, 11))} autoComplete="off" placeholder="SBIN0001234" />
            <IfscHint ifsc={ifsc ?? d.bankIfsc ?? ''} />
          </div>
          <TextField
            label={d.bankAccountLast4 ? 'New account number (leave empty to keep)' : 'Account number'}
            inputMode="numeric"
            value={account}
            onChange={(e) => setAccount(e.target.value.replace(/\D/g, '').slice(0, 18))}
            autoComplete="off"
          />
          {account && (
            <TextField
              label="Re-enter account number"
              inputMode="numeric"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value.replace(/\D/g, '').slice(0, 18))}
              error={mismatch ? 'Account numbers do not match' : undefined}
              autoComplete="off"
            />
          )}
          {save.isError && <Alert>{save.error.message}</Alert>}
          <Button size="lg" fullWidth disabled={!!account && account !== confirm} loading={save.isPending} onClick={() => save.mutate()}>
            Save details
          </Button>
        </>
      )}
    </Shell>
  );
}

// ─── KYC documents (private) ─────────────────────────────────────────────

const DOC_TYPES: { value: TechnicianDocumentDto['type']; label: string }[] = [
  { value: 'AADHAAR', label: 'Aadhaar card' },
  { value: 'PAN', label: 'PAN card' },
  { value: 'DRIVING_LICENSE', label: 'Driving licence' },
  { value: 'CERTIFICATE', label: 'Skill certificate' },
  { value: 'PROFILE_PHOTO', label: 'Profile photo' },
  { value: 'OTHER', label: 'Other' },
];
const DOC_STATUS = {
  PENDING: { icon: Clock3, label: 'Under review', cls: 'bg-warning-soft text-warning' },
  APPROVED: { icon: CircleCheck, label: 'Approved', cls: 'bg-success-soft text-success' },
  REJECTED: { icon: CircleX, label: 'Rejected', cls: 'bg-danger-soft text-danger' },
} as const;

export function DocumentsPage() {
  const qc = useQueryClient();
  const docs = useQuery({ queryKey: ['tech', 'documents'], queryFn: technicianApi.documents });
  const [type, setType] = useState<TechnicianDocumentDto['type']>('AADHAAR');
  const fileRef = useRef<HTMLInputElement>(null);

  const upload = useMutation({
    mutationFn: async (f: File) => technicianApi.addDocument(type, (await documentUploadApi.upload(await compressImage(f))).path),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['tech', 'documents'] });
      toast('Document uploaded for review');
    },
    onError: (e) => toast(e.message, 'error'),
  });
  const remove = useMutation({
    mutationFn: technicianApi.deleteDocument,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['tech', 'documents'] }),
    onError: (e) => toast(e.message, 'error'),
  });

  return (
    <Shell title="My Documents">
      <p className="text-sm text-slate-600">Upload clear photos or PDFs. Documents are private — only you and the RapidFix verification team can see them.</p>
      <KycNumbers />
      <div className="flex gap-2">
        <select
          value={type}
          onChange={(e) => setType(e.target.value as TechnicianDocumentDto['type'])}
          aria-label="Document type"
          className="h-12 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 text-[15px] outline-none focus:border-fixora-blue"
        >
          {DOC_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
        <input
          ref={fileRef}
          type="file"
          accept="image/*,application/pdf"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) upload.mutate(f);
          }}
        />
        <Button size="lg" loading={upload.isPending} onClick={() => fileRef.current?.click()} leftIcon={<FileUp className="size-5" />}>
          Upload
        </Button>
      </div>
      {docs.isPending && <CenteredSpinner />}
      {docs.isError && !docs.data && <ErrorState error={docs.error} onRetry={() => void docs.refetch()} />}
      {docs.data?.length === 0 && <EmptyState title="No documents yet" body="Start with your Aadhaar card and a skill certificate." />}
      <ul className="flex flex-col gap-2.5">
        {docs.data?.map((d) => {
          const st = DOC_STATUS[d.status];
          return (
            <li key={d.id} className="flex items-center gap-3 rounded-2xl border border-slate-100 p-3 shadow-card">
              <PrivateThumb path={d.fileUrl} label={DOC_TYPES.find((t) => t.value === d.type)?.label} />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-slate-900">{DOC_TYPES.find((t) => t.value === d.type)?.label}</p>
                <span className={cx('mt-0.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold', st.cls)}>
                  <st.icon className="size-3" /> {st.label}
                </span>
                {d.remarks && <p className="mt-0.5 text-xs text-slate-500">{d.remarks}</p>}
                <p className="text-xs text-slate-400">{formatDate(d.createdAt)}</p>
              </div>
              {d.status !== 'APPROVED' && (
                <button onClick={() => remove.mutate(d.id)} aria-label="Delete document" className="flex size-10 items-center justify-center rounded-full text-slate-400 hover:bg-danger-soft hover:text-danger">
                  <Trash2 className="size-4.5" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </Shell>
  );
}

/** The ID numbers given at sign-up, so the technician can check them against the cards they upload. */
function KycNumbers() {
  const details = useQuery({ queryKey: ['tech', 'details'], queryFn: technicianApi.details });
  const k = details.data?.kyc;
  if (!k || (!k.aadhaarLast4 && !k.panNumber)) return null;
  return (
    <dl className="grid grid-cols-2 gap-2 rounded-2xl bg-slate-50 p-3.5 text-sm">
      <div>
        <dt className="text-slate-500">Aadhaar number</dt>
        <dd className="font-semibold tracking-wide text-slate-900">{k.aadhaarLast4 ? `XXXX XXXX ${k.aadhaarLast4}` : '—'}</dd>
      </div>
      <div>
        <dt className="text-slate-500">PAN</dt>
        <dd className="font-semibold tracking-wide text-slate-900">{k.panNumber ?? '—'}</dd>
      </div>
    </dl>
  );
}

/** Kept here too: admin pages import it from this module. */
export { PrivateThumb };

// ─── Reviews & performance ───────────────────────────────────────────────

export function ReviewsPage() {
  const reviews = useQuery({ queryKey: ['tech', 'reviews'], queryFn: technicianApi.reviews });
  return (
    <Shell title="My Reviews">
      {reviews.isPending && <CenteredSpinner />}
      {reviews.isError && !reviews.data && <ErrorState error={reviews.error} onRetry={() => void reviews.refetch()} />}
      {reviews.data?.length === 0 && <EmptyState art={<Star className="size-10 text-slate-300" />} title="No reviews yet" body="Customers can rate you after each paid job." />}
      <ul className="flex flex-col gap-3">
        {reviews.data?.map((r) => (
          <li key={r.id} className="rounded-2xl border border-slate-100 p-3.5 shadow-card">
            <div className="flex items-center justify-between gap-2">
              <Stars value={r.rating} />
              <span className="text-xs text-slate-400">{formatDate(r.createdAt)}</span>
            </div>
            {r.comment && <p className="mt-2 text-[15px] text-slate-800">“{r.comment}”</p>}
            <p className="mt-1.5 text-xs text-slate-500">
              {r.customerName} · {r.service}
              {r.bookingCode && ` · ${r.bookingCode}`}
            </p>
          </li>
        ))}
      </ul>
    </Shell>
  );
}

export function PerformancePage() {
  const perf = useQuery({ queryKey: ['tech', 'performance'], queryFn: technicianApi.performance });
  const p = perf.data;
  const maxCount = Math.max(1, ...(p?.ratingBreakdown.map((b) => b.count) ?? [1]));
  return (
    <Shell title="Performance">
      {perf.isPending && <CenteredSpinner />}
      {perf.isError && !perf.data && <ErrorState error={perf.error} onRetry={() => void perf.refetch()} />}
      {p && (
        <>
          <section className="grid grid-cols-2 gap-2.5">
            <Tile label="Acceptance rate" value={p.acceptanceRate == null ? '—' : `${p.acceptanceRate}%`} hint={`${p.offersAccepted} of ${p.offersReceived} requests`} />
            <Tile label="Rating" value={p.ratingCount ? p.ratingAvg.toFixed(1) : '—'} hint={`${p.ratingCount} reviews`} />
            <Tile label="Jobs completed" value={String(p.jobsCompleted)} />
            <Tile label="Jobs you cancelled" value={String(p.jobsCancelled)} tone={p.jobsCancelled > 0 ? 'warn' : undefined} />
          </section>
          <section className="rounded-2xl border border-slate-100 p-4 shadow-card">
            <h3 className="font-semibold text-slate-900">Rating breakdown</h3>
            <ul className="mt-3 flex flex-col gap-2">
              {[5, 4, 3, 2, 1].map((stars) => {
                const count = p.ratingBreakdown.find((b) => b.stars === stars)?.count ?? 0;
                return (
                  <li key={stars} className="flex items-center gap-2.5 text-sm">
                    <span className="flex w-8 items-center gap-0.5 text-slate-700">
                      {stars} <Star className="size-3.5 fill-amber-400 text-amber-400" aria-hidden />
                    </span>
                    <span className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100">
                      <span className="block h-full rounded-full bg-amber-400" style={{ width: `${(count / maxCount) * 100}%` }} />
                    </span>
                    <span className="w-8 text-right text-slate-500">{count}</span>
                  </li>
                );
              })}
            </ul>
          </section>
          <p className="flex items-start gap-2 rounded-xl bg-fixora-blue-soft px-3.5 py-3 text-sm text-slate-700">
            <TrendingUp className="mt-0.5 size-4.5 shrink-0 text-fixora-blue" aria-hidden />
            Accepting requests quickly and keeping a high rating puts you first in line for new jobs nearby.
          </p>
        </>
      )}
    </Shell>
  );
}

function Tile({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'warn' }) {
  return (
    <div className="rounded-2xl bg-slate-50 p-3.5">
      <p className="text-xs text-slate-500">{label}</p>
      <p className={cx('mt-1 text-2xl font-bold', tone === 'warn' ? 'text-warning' : 'text-slate-900')}>{value}</p>
      {hint && <p className="text-[11px] text-slate-500">{hint}</p>}
    </div>
  );
}

interface ToneList {
  selected: string;
  tones: { id: string; name: string }[];
}

/** Android app: choose the job-request ringtone (built-in pack); it rings in the app and when the app is closed. */
export function AlertSoundPage() {
  const qc = useQueryClient();
  const tones = useQuery({ queryKey: ['tech', 'alert-tones'], queryFn: () => nativeCall<ToneList>('alertTones'), enabled: isNativeApp() });
  const choose = useMutation({
    mutationFn: (id: string) => nativeCall<ToneList>('setAlertTone', id),
    onSuccess: (d) => {
      qc.setQueryData(['tech', 'alert-tones'], d);
      toast('Job alert sound saved');
    },
  });
  useEffect(() => () => void nativeCall('stopTone'), []);

  return (
    <Shell title="Job Alert Sound">
      {!isNativeApp() ? (
        <EmptyState title="Available in the RapidFix app" body="Install the RapidFix app (Play Store or App Store) to choose your job alert ringtone." />
      ) : !tones.data ? (
        <CenteredSpinner />
      ) : (
        <>
          <p className="text-sm text-slate-600">Plays for every new job request — in the app and when it&apos;s closed. Tap ▶ to listen.</p>
          <ul className="mt-3 flex flex-col gap-2" role="radiogroup" aria-label="Job alert sound">
            {tones.data.tones.map((t) => {
              const on = tones.data!.selected === t.id;
              return (
                <li key={t.id} className={cx('flex items-center gap-3 rounded-2xl border p-3', on ? 'border-fixora-blue bg-fixora-blue-soft' : 'border-slate-200')}>
                  <button
                    onClick={() => void nativeCall('previewTone', t.id)}
                    aria-label={`Play ${t.name}`}
                    className="flex size-10 shrink-0 items-center justify-center rounded-full bg-white text-fixora-blue shadow-card"
                  >
                    <Play className="size-4 fill-current" />
                  </button>
                  <button role="radio" aria-checked={on} onClick={() => choose.mutate(t.id)} className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left">
                    <span className={cx('font-medium', on ? 'text-fixora-blue' : 'text-slate-900')}>{t.name}</span>
                    {on && <CircleCheck className="size-5 shrink-0 text-fixora-blue" aria-label="Selected" />}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Shell>
  );
}

/**
 * "Services I do": within each type of work, tick only what you do (e.g. Appliance Repair →
 * TV and washing machine). Job requests come only for ticked services; the category's
 * Technician Visit always comes to everyone in it.
 */
export function ServicesPage() {
  const qc = useQueryClient();
  const data = useQuery({ queryKey: ['tech', 'services'], queryFn: technicianApi.services });
  // Unsaved ticks; until the first change, what the server has.
  const [edits, setEdits] = useState<Set<string> | null>(null);
  const picked = edits ?? (data.data ? new Set(data.data.categories.flatMap((c) => c.services.filter((s) => s.selected).map((s) => s.id))) : null);
  const save = useMutation({
    mutationFn: () => technicianApi.setServices([...(picked ?? [])]),
    onSuccess: (d: TechnicianServicesDto) => {
      qc.setQueryData(['tech', 'services'], d);
      setEdits(null);
      toast('Your services are saved');
    },
    onError: (e) => toast(e.message, 'error'),
  });

  const toggle = (services: { id: string }[], id: string) => {
    const next = new Set(picked);
    if (next.has(id)) {
      if (services.filter((s) => next.has(s.id)).length === 1) return toast('Keep at least one service in each type of work', 'error');
      next.delete(id);
    } else next.add(id);
    setEdits(next);
  };

  return (
    <Shell title="Services I Do">
      {data.isPending || !picked ? (
        <CenteredSpinner />
      ) : data.isError ? (
        <ErrorState error={data.error} onRetry={() => void data.refetch()} />
      ) : (
        <>
          <p className="text-sm text-slate-600">You get job requests only for the services you tick. Technician visits in your types of work always come to you.</p>
          <div className="mt-4 flex flex-col gap-4">
            {data.data.categories.map((c) => (
              <section key={c.id} className="rounded-2xl border border-slate-200 p-4">
                <h2 className="font-semibold text-slate-900">{c.name}</h2>
                <ul className="mt-2.5 flex flex-wrap gap-2">
                  {c.services.map((s) => {
                    const on = picked.has(s.id);
                    return (
                      <li key={s.id}>
                        <button
                          type="button"
                          aria-pressed={on}
                          onClick={() => toggle(c.services, s.id)}
                          className={cx(
                            'flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition',
                            on ? 'border-fixora-blue bg-fixora-blue-soft text-fixora-blue' : 'border-slate-200 text-slate-500 hover:border-slate-300',
                          )}
                        >
                          {on && <Check className="size-3.5" strokeWidth={3} />}
                          {s.name}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
          <Button className="mt-5 w-full" size="lg" loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
          <p className="mt-3 text-center text-xs text-slate-500">To add a new type of work, contact RapidFix support.</p>
        </>
      )}
    </Shell>
  );
}

// ─── Security deposit ────────────────────────────────────────────────────

const DEPOSIT_TXN_LABEL: Record<DepositTransactionDto['type'], string> = { PAYMENT: 'Paid', DEDUCTION: 'Deducted', REFUND: 'Returned', ADJUSTMENT: 'Adjustment' };

/** Refundable security deposit: pay it (Razorpay) to go online; see deductions for missed warranty repairs. */
export function DepositPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  // During sign-up: continue to documents after paying.
  const next = new URLSearchParams(window.location.search).get('next')?.startsWith('/technician/') ? new URLSearchParams(window.location.search).get('next')! : '/technician';
  // Always fresh: head office may have received, returned or deducted money since the last visit.
  const status = useQuery({ queryKey: ['tech', 'deposit'], queryFn: technicianApi.deposit, refetchOnMount: 'always' });
  const pay = useMutation({
    mutationFn: async () => {
      const order = await technicianApi.depositOrder();
      try {
        return await technicianApi.depositVerify(await payWithRazorpay(order));
      } catch (e) {
        // Closed the sheet after paying, or the app lost the answer: ask Razorpay directly.
        const s = await technicianApi.depositSync(order.orderId).catch(() => null);
        if (s && s.due === 0) return s;
        throw e;
      }
    },
    onSuccess: (s) => {
      qc.setQueryData(['tech', 'deposit'], s);
      void qc.invalidateQueries({ queryKey: ['tech'] });
      toast(s.due === 0 ? 'Deposit paid — you can go online now' : 'Payment received');
      if (s.due === 0) navigate(next, { replace: true });
    },
  });
  const s = status.data;
  const deducted = s ? -s.transactions.filter((t) => t.type === 'DEDUCTION').reduce((sum, t) => sum + t.amount, 0) : 0;
  return (
    <MobileShell>
      <PageHeader title={next === '/technician' ? 'Security Deposit' : 'Step 2 · Security Deposit'} backTo="/technician" />
      <main className="flex flex-col gap-4 px-4 pb-10">
        {status.isPending && <CenteredSpinner />}
        {status.isError && !s && <ErrorState error={status.error} onRetry={() => void status.refetch()} />}
        {s && (
          <>
            <section className="rounded-2xl bg-fixora-blue p-4 text-white">
              <p className="text-sm opacity-90">Deposit held by RapidFix</p>
              <p className="mt-1 text-3xl font-bold">{formatINR(s.balance)}</p>
              {s.enabled && <p className="mt-1 text-sm opacity-90">Required: {formatINR(s.required)}</p>}
              {deducted > 0 && <p className="mt-1 text-sm opacity-90">Deducted so far: {formatINR(deducted)}</p>}
            </section>
            <p className="flex items-start gap-2 rounded-xl bg-fixora-blue-soft px-3.5 py-3 text-sm text-slate-700">
              <ShieldCheck className="mt-0.5 size-4.5 shrink-0 text-fixora-blue" aria-hidden />
              <span>
                The deposit is refundable. Every job has a 10-day warranty: if the customer's problem comes back, the repair comes to you first. If you don't finish it within 24
                hours, another technician does it and is paid from your deposit.
              </span>
            </p>
            {s.due > 0 ? (
              <>
                <Alert tone="info">Pay {formatINR(s.due)} to go online and get jobs.</Alert>
                {s.onlinePayments ? (
                  <Button size="lg" fullWidth loading={pay.isPending} onClick={() => pay.mutate()}>
                    Pay {formatINR(s.due)} now
                  </Button>
                ) : (
                  <Alert>Online payment isn't available right now. Please pay at the RapidFix office.</Alert>
                )}
                {pay.isError && <Alert>{pay.error.message}</Alert>}
              </>
            ) : (
              s.enabled && (
                <p className="flex items-center gap-2 rounded-xl bg-success-soft px-3.5 py-3 text-sm font-medium text-success">
                  <CircleCheck className="size-4.5 shrink-0" aria-hidden /> Your deposit is fully paid.
                </p>
              )
            )}
            {s.transactions.length > 0 && (
              <section>
                <h2 className="mb-2 text-lg font-semibold text-slate-900">History</h2>
                <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-100">
                  {s.transactions.map((t) => (
                    <li key={t.id} className="flex items-start justify-between gap-3 px-3.5 py-3 text-sm">
                      <span className="min-w-0">
                        <span className="block font-medium text-slate-900">{DEPOSIT_TXN_LABEL[t.type]}</span>
                        <span className="block text-slate-500">{t.description}</span>
                        <span className="block text-xs text-slate-400">{formatDate(t.createdAt)}</span>
                      </span>
                      <span className={cx('shrink-0 font-semibold', t.amount < 0 ? 'text-danger' : 'text-success')}>
                        {t.amount < 0 ? '−' : '+'}
                        {formatINR(Math.abs(t.amount))}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </main>
    </MobileShell>
  );
}
