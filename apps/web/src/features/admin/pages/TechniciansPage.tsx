import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, CircleX, List, Map as MapIcon, ShieldCheck, Star, UsersRound } from 'lucide-react';
import { hasPermission, Permission, SocketEvent, type AdminTechnicianDetailDto, type AdminTechnicianRowDto, type TechnicianVerificationStatus, type UserStatus } from '@fixora/shared-types';
import { formatINR, formatIndianPhone } from '@fixora/shared-utils';
import { Alert, Button, cx } from '@fixora/ui';
import { Avatar } from '../../../components/Avatar';
import { Dialog } from '../../../components/Dialog';
import { FixoraMap, type MapMarker } from '../../../components/map/FixoraMap';
import { ErrorState, Skeleton } from '../../../components/States';
import { Pill, StatusBadge } from '../../../components/StatusBadge';
import { adminModulesApi, franchiseApi } from '../../../lib/endpoints';
import { useAuth } from '../../../store/auth';
import { formatDate, timeAgo } from '../../../lib/format';
import { useSocketEvent } from '../../../lib/socket';
import { toast } from '../../../store/toast';
import { useCategories } from '../../customer/queries';
import { PrivateThumb } from '../../technician/pages/AccountPages';
import { Card } from '../components/Card';
import { DataTable, Facts, Field, FilterSelect, humanize, inputCls, PageTitle, Pager, ReasonDialog, SearchBox, Section, useUrlParams, type Column, useFranchiseColumn } from '../components/kit';
import { Toggle } from '../../../components/Toggle';
import { userStatusPill } from './CustomersPage';

const PAGE_SIZE = 20;
const VERIFICATION: { value: TechnicianVerificationStatus; label: string }[] = [
  { value: 'PENDING', label: 'Pending verification' },
  { value: 'VERIFIED', label: 'Verified' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'SUSPENDED', label: 'Suspended' },
  { value: 'BLOCKED', label: 'Blocked' },
];
const VERIFY_TONE = { PENDING: 'amber', VERIFIED: 'green', REJECTED: 'red', SUSPENDED: 'amber', BLOCKED: 'red' } as const;
const DOC_LABEL: Record<string, string> = { AADHAAR: 'Aadhaar', PAN: 'PAN', DRIVING_LICENSE: 'Driving licence', CERTIFICATE: 'Certificate', PROFILE_PHOTO: 'Photo', OTHER: 'Other' };

const COLUMNS: Column<AdminTechnicianRowDto>[] = [
  {
    header: 'Technician',
    cell: (t) => (
      <span className="flex items-center gap-2.5">
        <Avatar name={t.name ?? t.phone} size={34} online={t.isOnline} />
        <span>
          <span className="block font-medium text-slate-900">{t.name ?? '—'}</span>
          <span className="text-xs text-slate-500">{t.title}</span>
        </span>
      </span>
    ),
  },
  { header: 'Phone', className: 'whitespace-nowrap', cell: (t) => (t.phone ? formatIndianPhone(t.phone) : '—') },
  { header: 'Area', cell: (t) => `${t.villageTown}, ${t.district}` },
  { header: 'Skills', className: 'max-w-[220px]', cell: (t) => <span className="line-clamp-2 text-xs">{t.skills.join(', ') || '—'}</span> },
  {
    header: 'Rating',
    className: 'whitespace-nowrap',
    cell: (t) => (
      <span className="flex items-center gap-1">
        <Star className="size-3.5 fill-amber-400 text-amber-400" aria-hidden /> {t.ratingAvg.toFixed(1)} <span className="text-xs text-slate-400">({t.ratingCount})</span>
      </span>
    ),
  },
  { header: 'Jobs', className: 'text-right whitespace-nowrap', cell: (t) => `${t.completedJobs} done · ${t.activeJobs} active` },
  { header: 'Wallet', className: 'text-right whitespace-nowrap', cell: (t) => <span className={t.walletBalance < 0 ? 'text-danger' : ''}>{formatINR(t.walletBalance)}</span> },
  {
    header: 'Status',
    cell: (t) => (
      <span className="flex flex-col items-start gap-1">
        <Pill tone={VERIFY_TONE[t.verificationStatus]}>{humanize(t.verificationStatus)}</Pill>
        {t.pendingDocuments > 0 && <Pill tone="amber">{t.pendingDocuments} ID proof{t.pendingDocuments > 1 ? 's' : ''} to review</Pill>}
        {t.userStatus !== 'ACTIVE' && userStatusPill(t.userStatus)}
      </span>
    ),
  },
];

export function TechniciansPage() {
  const columns = useFranchiseColumn(COLUMNS, 'Area');
  const { get, set, page } = useUrlParams();
  const q = get('q');
  const verification = get('verification') as TechnicianVerificationStatus | undefined;
  const online = get('online');
  const view = get('view') === 'map' ? 'map' : 'list';
  const openId = get('id');

  const list = useQuery({
    queryKey: ['admin', 'technicians', { q, verification, online, page }],
    queryFn: () => adminModulesApi.technicians({ q, verification, online: online ? online === 'true' : undefined, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
    enabled: view === 'list',
  });

  return (
    <div className="mx-auto max-w-[1440px]">
      <PageTitle
        icon={UsersRound}
        title="Technicians"
        subtitle="Approve documents, verify, suspend or block partners. See who's online right now."
        actions={
          <div className="flex rounded-xl bg-slate-100 p-1" role="tablist" aria-label="View">
            {(
              [
                ['list', 'List', List],
                ['map', 'Live map', MapIcon],
              ] as const
            ).map(([v, label, Icon]) => (
              <button
                key={v}
                role="tab"
                aria-selected={view === v}
                onClick={() => set({ view: v === 'list' ? undefined : v })}
                className={cx('flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium', view === v ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600')}
              >
                <Icon className="size-4" /> {label}
              </button>
            ))}
          </div>
        }
      />
      <DepositSwitch />
      {view === 'map' ? (
        <LiveMap onOpen={(id) => set({ id, view: 'map' })} />
      ) : (
        <Card className="mt-6">
          <div className="flex flex-wrap gap-3">
            <SearchBox value={q} onSearch={(v) => set({ q: v })} placeholder="Search by name or phone" />
            <FilterSelect label="All verification states" value={verification} options={VERIFICATION} onChange={(v) => set({ verification: v })} />
            <FilterSelect
              label="Online & offline"
              value={online as 'true' | 'false' | undefined}
              options={[
                { value: 'true', label: 'Online now' },
                { value: 'false', label: 'Offline' },
              ]}
              onChange={(v) => set({ online: v })}
            />
          </div>
          <DataTable
            columns={columns}
            rows={list.data?.items}
            rowKey={(t) => t.id}
            onRowClick={(t) => set({ id: t.id, page: String(page) })}
            loading={list.isPending}
            fetching={list.isFetching}
            error={list.error}
            onRetry={() => void list.refetch()}
            empty="No technicians found"
            minWidth={1080}
          />
          {list.data && <Pager page={page} total={list.data.total} pageSize={PAGE_SIZE} onPage={(p) => set({ page: String(p) })} noun="technicians" />}
        </Card>
      )}
      <Dialog variant="drawer" open={!!openId} onClose={() => set({ id: undefined, ...(view === 'map' ? { view: 'map' } : { page: String(page) }) })} title="Technician">
        {openId && <TechnicianDrawer id={openId} />}
      </Dialog>
    </div>
  );
}

/** Online technicians, moved live by location pings over Socket.IO. */
function LiveMap({ onOpen }: { onOpen(id: string): void }) {
  const live = useQuery({ queryKey: ['admin', 'technicians', 'live'], queryFn: adminModulesApi.liveTechnicians, refetchInterval: 60_000 });
  const [moves, setMoves] = useState<Record<string, { lat: number; lng: number }>>({});
  useSocketEvent(SocketEvent.TECHNICIAN_LOCATION_UPDATED, (p) => {
    if (typeof p.technicianId === 'string' && typeof p.lat === 'number' && typeof p.lng === 'number') {
      setMoves((m) => ({ ...m, [p.technicianId as string]: { lat: p.lat as number, lng: p.lng as number } }));
    }
  });

  const techs = useMemo(
    () =>
      (live.data ?? [])
        .filter((t) => t.lastLatitude != null && t.lastLongitude != null)
        .map((t) => ({ ...t, lat: moves[t.id]?.lat ?? t.lastLatitude!, lng: moves[t.id]?.lng ?? t.lastLongitude! })),
    [live.data, moves],
  );
  const markers: MapMarker[] = useMemo(() => techs.map((t) => ({ lat: t.lat, lng: t.lng, kind: 'tech', title: `${t.name ?? 'Technician'} · ${t.title}` })), [techs]);
  const center = useMemo(
    () => (techs.length ? { lat: techs.reduce((s, t) => s + t.lat, 0) / techs.length, lng: techs.reduce((s, t) => s + t.lng, 0) / techs.length } : { lat: 16.5, lng: 81.5 }),
    [techs],
  );

  if (live.isError && !live.data) return <ErrorState error={live.error} onRetry={() => void live.refetch()} />;
  return (
    <div className="mt-6 grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card className="overflow-hidden p-0">
        {live.isPending ? <Skeleton className="h-[560px]" /> : <FixoraMap center={center} zoom={10} markers={markers} fit label="Live technician map" className="h-[560px] w-full" />}
      </Card>
      <Card title={`Online now (${techs.length})`} className="max-h-[560px] overflow-y-auto">
        {techs.length === 0 && !live.isPending && <p className="text-sm text-slate-500">No technician is sharing their location right now.</p>}
        <ul className="flex flex-col gap-1">
          {techs.map((t) => (
            <li key={t.id}>
              <button onClick={() => onOpen(t.id)} className="flex w-full items-center gap-2.5 rounded-xl p-2 text-left hover:bg-slate-50">
                <Avatar name={t.name} size={34} online />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-900">{t.name}</span>
                  <span className="block truncate text-xs text-slate-500">
                    {t.activeJobs} active · {t.lastLocationAt ? timeAgo(t.lastLocationAt) : 'no ping yet'}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function TechnicianDrawer({ id }: { id: string }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ['admin', 'technician', id], queryFn: () => adminModulesApi.technician(id) });
  const [verifyTo, setVerifyTo] = useState<TechnicianVerificationStatus | null>(null);
  const [statusTo, setStatusTo] = useState<UserStatus | null>(null);
  const [editSkills, setEditSkills] = useState(false);
  const [rejectDoc, setRejectDoc] = useState<string | null>(null);
  const [full, setFull] = useState<{ aadhaar: string | null; bankAccount: string | null } | null>(null);
  const aadhaar = full?.aadhaar ?? null;
  const reveal = useMutation({
    mutationFn: () => adminModulesApi.revealTechnicianAadhaar(id),
    onSuccess: (r) => setFull(r),
    onError: (e) => toast(e.message, 'error'),
  });

  const refresh = (d?: AdminTechnicianDetailDto) => {
    if (d) qc.setQueryData(['admin', 'technician', id], d);
    void qc.invalidateQueries({ queryKey: ['admin', 'technicians'] });
  };
  const verify = useMutation({
    mutationFn: (reason: string) => adminModulesApi.setVerification(id, verifyTo!, reason),
    onSuccess: (d) => {
      refresh(d);
      toast(`Marked ${humanize(verifyTo!).toLowerCase()}`);
      setVerifyTo(null);
    },
  });
  const status = useMutation({
    mutationFn: (reason: string) => adminModulesApi.setUserStatus(detail.data!.userId, statusTo!, reason),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin'] });
      toast(`Account ${humanize(statusTo!).toLowerCase()}`);
      setStatusTo(null);
    },
  });
  const reviewDoc = useMutation({
    mutationFn: ({ docId, ok, reason }: { docId: string; ok: boolean; reason?: string }) =>
      adminModulesApi.reviewDocument(docId, ok ? 'APPROVED' : 'REJECTED', ok ? undefined : reason?.trim() || 'Please upload a clearer copy'),
    onSuccess: (_d, v) => {
      void qc.invalidateQueries({ queryKey: ['admin', 'technician', id] });
      void qc.invalidateQueries({ queryKey: ['admin', 'technicians'] });
      setRejectDoc(null);
      toast(v.ok ? 'Document approved — the partner is notified' : 'Sent back to the partner to upload again');
    },
    onError: (e) => toast(e.message, 'error'),
  });

  if (detail.isPending) return <Skeleton className="h-96" />;
  if (detail.isError && !detail.data) return <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />;
  const t = detail.data;
  const pendingDocs = t.documents.filter((d) => d.status === 'PENDING').length;

  return (
    <div>
      <div className="flex items-center gap-3">
        <Avatar name={t.name ?? t.phone} size={56} online={t.isOnline} />
        <div className="min-w-0 flex-1">
          <p className="text-xl font-bold text-slate-900">{t.name}</p>
          <p className="text-sm text-slate-500">
            {t.title} · {t.phone ? formatIndianPhone(t.phone) : ''}
          </p>
        </div>
        <span className="flex flex-col items-end gap-1">
          <Pill tone={VERIFY_TONE[t.verificationStatus]}>{humanize(t.verificationStatus)}</Pill>
          {userStatusPill(t.userStatus)}
        </span>
      </div>
      {t.rejectionReason && t.verificationStatus !== 'VERIFIED' && <Alert tone="info" className="mt-3">{t.rejectionReason}</Alert>}

      <div className="mt-4 flex flex-wrap gap-2">
        {t.verificationStatus !== 'VERIFIED' && (
          <Button size="sm" leftIcon={<CircleCheck className="size-4" />} onClick={() => setVerifyTo('VERIFIED')}>
            Verify
          </Button>
        )}
        {t.verificationStatus === 'PENDING' && (
          <Button size="sm" variant="outline" onClick={() => setVerifyTo('REJECTED')}>
            Reject
          </Button>
        )}
        {t.userStatus === 'ACTIVE' ? (
          <>
            <Button size="sm" variant="outline" onClick={() => setStatusTo('SUSPENDED')}>
              Suspend
            </Button>
            <Button size="sm" variant="outline" className="border-danger text-danger hover:bg-danger-soft" onClick={() => setStatusTo('BLOCKED')}>
              Block
            </Button>
          </>
        ) : (
          <Button size="sm" onClick={() => setStatusTo('ACTIVE')}>
            Reactivate account
          </Button>
        )}
      </div>

      <Section title="Profile & service area">
        <Facts
          items={[
            ['Email', t.email ?? '—'],
            ['Date of birth', t.dateOfBirth ? formatDate(t.dateOfBirth) : '—'],
            ['Alternate contact', t.alternatePhone ?? '—'],
            ['Experience', `${t.experienceYears} years`],
            ['Own tools', t.hasOwnTools ? 'Yes' : 'No'],
            ['Own vehicle', t.hasVehicle ? 'Yes' : 'No'],
            ['About', t.bio || '—'],
            ['Languages', t.languages.join(', ') || '—'],
            ['Radius', `${t.serviceRadiusKm} km`],
            ['Base', [t.addressLine, t.villageTown, t.district, t.state, t.pincode].filter(Boolean).join(', ')],
            ['Online', t.isOnline ? `Yes · ${t.lastLocationAt ? timeAgo(t.lastLocationAt) : ''}` : 'No'],
            ['Rating', `${t.ratingAvg.toFixed(1)} (${t.ratingCount})`],
            ['Joined', formatDate(t.createdAt)],
          ]}
        />
      </Section>

      <FranchiseSection t={t} onChanged={refresh} />

      <Section
        title="Skills"
        action={
          <button onClick={() => setEditSkills(true)} className="text-sm font-medium text-fixora-blue">
            Edit
          </button>
        }
      >
        <div className="flex flex-wrap gap-2">
          {t.skills.map((s) => (
            <span key={s} className="rounded-lg bg-fixora-blue-soft px-2.5 py-1 text-sm font-medium text-fixora-blue">
              {s}
            </span>
          ))}
        </div>
      </Section>

      <Section title={`ID proofs & documents${pendingDocs ? ` · ${pendingDocs} to review` : ''}`}>
        <dl className="mb-3 grid grid-cols-1 gap-2 rounded-xl bg-slate-50 p-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-slate-500">Aadhaar number (given at sign-up)</dt>
            <dd className="flex flex-wrap items-center gap-2 font-semibold tracking-wide text-slate-900">
              {aadhaar ?? (t.kyc.aadhaarLast4 ? `XXXX XXXX ${t.kyc.aadhaarLast4}` : '—')}
              {(t.kyc.aadhaarLast4 || t.payout.bankAccountLast4) && !full && (
                <button onClick={() => reveal.mutate()} disabled={reveal.isPending} className="text-xs font-medium tracking-normal text-fixora-blue">
                  {reveal.isPending ? 'Loading…' : 'Show full numbers'}
                </button>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">PAN</dt>
            <dd className="font-semibold tracking-wide text-slate-900">{t.kyc.panNumber ?? '—'}</dd>
          </div>
          <p className="text-xs text-slate-500 sm:col-span-2">Match these numbers and the name with the card photos below before verifying. Viewing the full Aadhaar and bank account numbers is recorded in the audit log.</p>
        </dl>
        {t.documents.length === 0 && <p className="text-sm text-slate-500">No ID proofs uploaded yet. The partner can upload them in the app under Profile → My Documents.</p>}
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {t.documents.map((d) => (
            <li key={d.id} className="flex items-center gap-3 rounded-xl border border-slate-100 p-2.5">
              <PrivateThumb path={d.fileUrl} label={`${DOC_LABEL[d.type] ?? d.type} — ${t.name ?? 'technician'}`} className="size-20" />
              <div className="min-w-0 flex-1 text-sm">
                <p className="font-medium text-slate-900">{DOC_LABEL[d.type] ?? d.type}</p>
                <Pill tone={d.status === 'APPROVED' ? 'green' : d.status === 'PENDING' ? 'amber' : 'red'}>{humanize(d.status)}</Pill>
                {d.remarks && <p className="text-xs text-slate-500">{d.remarks}</p>}
                <p className="text-xs text-slate-400">{formatDate(d.createdAt)} · tap to open</p>
              </div>
              {d.status === 'PENDING' && (
                <span className="flex flex-col gap-1">
                  <button aria-label="Approve document" onClick={() => reviewDoc.mutate({ docId: d.id, ok: true })} className="flex size-9 items-center justify-center rounded-full text-success hover:bg-success-soft">
                    <CircleCheck className="size-5" />
                  </button>
                  <button aria-label="Reject document" onClick={() => setRejectDoc(d.id)} className="flex size-9 items-center justify-center rounded-full text-danger hover:bg-danger-soft">
                    <CircleX className="size-5" />
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <DepositSection technicianId={t.id} />

      <Section title="Earnings & payout">
        <Facts
          items={[
            ['This month', formatINR(t.earnings.month)],
            ['All time', formatINR(t.earnings.total)],
            ['Paid out', formatINR(t.earnings.totalPaidOut)],
            ['Wallet balance', <span key="b" className={t.earnings.balance < 0 ? 'text-danger' : ''}>{formatINR(t.earnings.balance)}</span>],
            ['UPI ID', t.payout.upiId ?? 'Not given'],
            ['Account holder', t.payout.bankAccountHolder ?? '—'],
            [
              'Bank account',
              t.payout.bankAccountLast4 ? (
                <span key="acc" className="inline-flex flex-wrap items-center justify-end gap-2">
                  <span className="font-semibold tracking-wide">{full?.bankAccount ?? `•••• ${t.payout.bankAccountLast4}`}</span>
                  {!full && (
                    <button onClick={() => reveal.mutate()} disabled={reveal.isPending} className="text-xs font-medium text-fixora-blue">
                      {reveal.isPending ? 'Loading…' : 'Show full'}
                    </button>
                  )}
                </span>
              ) : (
                '—'
              ),
            ],
            ['IFSC', t.payout.bankIfsc ?? '—'],
          ]}
        />
      </Section>

      <Section title={`Recent bookings (${t.bookings.length})`}>
        <ul className="divide-y divide-slate-100 text-sm">
          {t.bookings.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-3 py-2">
              <Link to={`/admin/bookings?id=${b.id}`} className="min-w-0">
                <span className="block font-medium text-fixora-blue">{b.code}</span>
                <span className="text-xs text-slate-500">
                  {b.service} · {formatDate(b.scheduledFor)}
                </span>
              </Link>
              <StatusBadge status={b.status} audience="staff" />
            </li>
          ))}
        </ul>
      </Section>

      {t.reviews.length > 0 && (
        <Section title="Reviews">
          <ul className="flex flex-col gap-2 text-sm">
            {t.reviews.map((r) => (
              <li key={r.id} className="rounded-xl bg-slate-50 p-3">
                <b>{r.rating}★</b> {r.customer} · {formatDate(r.createdAt)}
                {r.comment && <p className="text-slate-600">“{r.comment}”</p>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <ReasonDialog
        open={!!rejectDoc}
        title="Send this document back?"
        body="The partner is asked to upload it again with your reason."
        label="Reason (e.g. photo is blurred, name doesn’t match)"
        confirmLabel="Reject document"
        danger
        pending={reviewDoc.isPending}
        error={reviewDoc.error?.message}
        onConfirm={(r) => rejectDoc && reviewDoc.mutate({ docId: rejectDoc, ok: false, reason: r })}
        onClose={() => setRejectDoc(null)}
      />
      <ReasonDialog
        open={!!verifyTo}
        title={verifyTo === 'VERIFIED' ? `Verify ${t.name}?` : `Reject ${t.name}?`}
        body={
          verifyTo === 'VERIFIED'
            ? t.documents.some((d) => d.status === 'APPROVED' && (d.type === 'AADHAAR' || d.type === 'PAN'))
              ? 'They can go online and receive job requests straight away.'
              : 'No Aadhaar or PAN proof has been approved yet. Check their ID proofs first — once verified they can go online and receive job requests straight away.'
            : 'They will see this reason in the partner app.'
        }
        label={verifyTo === 'VERIFIED' ? 'Note (e.g. documents checked)' : 'Reason'}
        confirmLabel={verifyTo === 'VERIFIED' ? 'Verify' : 'Reject'}
        danger={verifyTo !== 'VERIFIED'}
        pending={verify.isPending}
        error={verify.error?.message}
        onConfirm={(r) => verify.mutate(r)}
        onClose={() => setVerifyTo(null)}
      />
      <ReasonDialog
        open={!!statusTo}
        title={statusTo === 'ACTIVE' ? 'Reactivate account?' : `${humanize(statusTo ?? 'SUSPENDED')} this technician?`}
        body={statusTo === 'ACTIVE' ? 'They can sign in again.' : 'They are taken offline and signed out everywhere.'}
        confirmLabel={statusTo === 'ACTIVE' ? 'Reactivate' : humanize(statusTo ?? '')}
        danger={statusTo !== 'ACTIVE'}
        pending={status.isPending}
        error={status.error?.message}
        onConfirm={(r) => status.mutate(r)}
        onClose={() => setStatusTo(null)}
      />
      <SkillsDialog t={t} open={editSkills} onClose={() => setEditSkills(false)} onSaved={(d) => refresh(d)} />
    </div>
  );
}

function SkillsDialog({ t, open, onClose, onSaved }: { t: AdminTechnicianDetailDto; open: boolean; onClose(): void; onSaved(d: AdminTechnicianDetailDto): void }) {
  const categories = useCategories();
  const [picked, setPicked] = useState<string[] | null>(null);
  const selected = picked ?? t.skillIds;
  const save = useMutation({
    mutationFn: () => adminModulesApi.setSkills(t.id, selected),
    onSuccess: (d) => {
      onSaved(d);
      toast('Skills updated');
      setPicked(null);
      onClose();
    },
  });
  return (
    <Dialog
      variant="center"
      open={open}
      onClose={() => {
        setPicked(null);
        onClose();
      }}
      title="Skills"
      footer={
        <div className="flex justify-end">
          <Button disabled={!selected.length} loading={save.isPending} onClick={() => save.mutate()}>
            Save skills
          </Button>
        </div>
      }
    >
      <div className="flex flex-wrap gap-2">
        {categories.data?.map((c) => {
          const on = selected.includes(c.id);
          return (
            <button
              key={c.id}
              aria-pressed={on}
              onClick={() => setPicked(on ? selected.filter((x) => x !== c.id) : [...selected, c.id])}
              className={cx('rounded-lg border px-3 py-2 text-sm font-medium', on ? 'border-fixora-blue bg-fixora-blue-soft text-fixora-blue' : 'border-slate-200 text-slate-700')}
            >
              {c.name}
            </button>
          );
        })}
      </div>
      {save.isError && <Alert className="mt-3">{save.error.message}</Alert>}
    </Dialog>
  );
}

/** Which franchise the technician works under. Head office can move them; franchise managers see it read-only. */
function FranchiseSection({ t, onChanged }: { t: AdminTechnicianDetailDto; onChanged(): void }) {
  const role = useAuth((s) => s.user?.role);
  const canMove = !!role && hasPermission(role, Permission.FRANCHISES_MANAGE);
  const franchises = useQuery({ queryKey: ['admin', 'franchises'], queryFn: franchiseApi.list, enabled: canMove });
  const qc = useQueryClient();
  const move = useMutation({
    mutationFn: (franchiseId: string | null) => franchiseApi.setTechnicianFranchise(t.id, franchiseId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'technician', t.id] });
      onChanged();
      toast('Technician moved');
    },
    onError: (e) => toast((e as Error).message, 'error'),
  });
  if (!canMove) return t.franchise ? <Section title="Franchise"><p className="text-sm text-slate-700">{t.franchise}</p></Section> : null;
  return (
    <Section title="Franchise">
      <select
        value={t.franchiseId ?? ''}
        disabled={move.isPending || franchises.isPending}
        onChange={(e) => move.mutate(e.target.value || null)}
        aria-label="Franchise"
        className="h-10 w-full max-w-sm rounded-xl border border-slate-300 bg-white px-3 text-sm"
      >
        <option value="">RapidFix head office (no franchise)</option>
        {franchises.data?.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-slate-500">A franchise technician gets that franchise's bookings, and its manager can verify and manage them.</p>
    </Section>
  );
}

/** Security deposit on/off for all technicians (super admin / settings staff switch it). */
function DepositSwitch() {
  const qc = useQueryClient();
  const role = useAuth((s) => s.user?.role);
  const canChange = !!role && hasPermission(role, Permission.SETTINGS_MANAGE);
  const cfg = useQuery({ queryKey: ['admin', 'deposit'], queryFn: adminModulesApi.depositConfig });
  const [amount, setAmount] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const save = useMutation({
    mutationFn: adminModulesApi.setDepositConfig,
    onSuccess: (d) => {
      qc.setQueryData(['admin', 'deposit'], d);
      void qc.invalidateQueries({ queryKey: ['admin', 'technicians'] });
      setAmount(null);
      setConfirm(false);
      toast(d.enabled ? `Security deposit is ON — ${formatINR(d.amountRupees * 100)} per technician` : 'Security deposit is OFF');
    },
    onError: (e) => toast((e as Error).message, 'error'),
  });
  if (!cfg.data) return null;
  const c = cfg.data;
  const rupees = amount ?? String(c.amountRupees);
  const validAmount = /^\d+$/.test(rupees) && Number(rupees) >= 100 && Number(rupees) <= 100_000;
  return (
    <Card className="mt-6">
      <div className="flex flex-wrap items-center gap-4">
        <ShieldCheck className={cx('size-8 shrink-0', c.enabled ? 'text-success' : 'text-slate-400')} aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-slate-900">
            Security deposit · <span className={c.enabled ? 'text-success' : 'text-slate-500'}>{c.enabled ? 'ON' : 'OFF'}</span>
          </p>
          <p className="text-sm text-slate-600">
            When on, every technician must pay {formatINR(c.amountRupees * 100)} to go online — new partners during sign-up, existing ones before their next job. Missed warranty repairs are paid
            from it.
          </p>
        </div>
        {canChange && (
          <div className="flex items-end gap-3">
            <Field label="Amount (₹)" className="w-28">
              <input inputMode="numeric" value={rupees} onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} className={inputCls} />
            </Field>
            {amount !== null && amount !== String(c.amountRupees) && (
              <Button variant="outline" disabled={!validAmount} loading={save.isPending} onClick={() => save.mutate({ amountRupees: Number(rupees) })}>
                Save
              </Button>
            )}
            <div className="pb-2.5">
              <Toggle label={c.enabled ? 'Turn security deposit off' : 'Turn security deposit on'} checked={c.enabled} disabled={save.isPending} onChange={(v) => (v ? setConfirm(true) : save.mutate({ enabled: false }))} />
            </div>
          </div>
        )}
      </div>
      <Dialog
        variant="center"
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Turn on the security deposit?"
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button disabled={!validAmount} loading={save.isPending} onClick={() => save.mutate({ enabled: true, amountRupees: Number(rupees) })}>
              Turn on
            </Button>
          </div>
        }
      >
        <p className="text-[15px] text-slate-600">
          Technicians who haven't paid {validAmount ? formatINR(Number(rupees) * 100) : 'the deposit'} go offline now and get a notification to pay it in the app. They can work again as soon as they pay.
        </p>
      </Dialog>
    </Card>
  );
}

/** One technician's deposit: balance, history, and cash received / refunded at the office. */
function DepositSection({ technicianId }: { technicianId: string }) {
  const qc = useQueryClient();
  const isSuper = useAuth((s) => s.user?.role) === 'SUPER_ADMIN';
  const dep = useQuery({ queryKey: ['admin', 'technician', technicianId, 'deposit'], queryFn: () => adminModulesApi.technicianDeposit(technicianId) });
  const [entry, setEntry] = useState<'PAYMENT' | 'REFUND' | 'DEDUCTION' | null>(null);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: () => adminModulesApi.technicianDepositEntry(technicianId, { type: entry!, amount: Number(amount) * 100, note: note.trim() }),
    onSuccess: (d) => {
      qc.setQueryData(['admin', 'technician', technicianId, 'deposit'], d);
      void qc.invalidateQueries({ queryKey: ['admin', 'technician', technicianId] });
      toast(entry === 'REFUND' ? 'Refund recorded' : entry === 'DEDUCTION' ? 'Deducted — the technician is notified' : 'Deposit recorded');
      setEntry(null);
      setAmount('');
      setNote('');
    },
  });
  const d = dep.data;
  if (!d) return null;
  const valid = /^\d+$/.test(amount) && Number(amount) >= 1 && note.trim().length >= 2 && (entry === 'PAYMENT' || Number(amount) * 100 <= d.balance);
  return (
    <Section title="Security deposit">
      <Facts
        items={[
          ['Held', formatINR(d.balance)],
          ['Required', d.enabled ? formatINR(d.required) : 'Off'],
          ['Still due', <span key="due" className={d.due > 0 ? 'font-semibold text-danger' : ''}>{formatINR(d.due)}</span>],
        ]}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => { setEntry('PAYMENT'); setAmount(d.due > 0 ? String(d.due / 100) : ''); }}>
          Record cash received
        </Button>
        {d.balance > 0 && (
          <Button size="sm" variant="outline" onClick={() => { setEntry('REFUND'); setAmount(String(d.balance / 100)); }}>
            Refund deposit
          </Button>
        )}
        {isSuper && d.balance > 0 && (
          <Button size="sm" variant="outline" className="border-danger text-danger hover:bg-danger-soft" onClick={() => { setEntry('DEDUCTION'); setAmount(''); }}>
            Deduct amount
          </Button>
        )}
      </div>
      {d.transactions.length > 0 && (
        <ul className="mt-3 divide-y divide-slate-100 text-sm">
          {d.transactions.map((t) => (
            <li key={t.id} className="flex items-start justify-between gap-3 py-2">
              <span className="min-w-0">
                <span className="block text-slate-800">{t.description}</span>
                <span className="text-xs text-slate-500">{formatDate(t.createdAt)} · balance {formatINR(t.balanceAfter)}</span>
              </span>
              <span className={cx('shrink-0 font-semibold', t.amount < 0 ? 'text-danger' : 'text-success')}>
                {t.amount < 0 ? '−' : '+'}
                {formatINR(Math.abs(t.amount))}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Dialog
        variant="center"
        open={entry !== null}
        onClose={() => setEntry(null)}
        title={entry === 'REFUND' ? 'Refund security deposit' : entry === 'DEDUCTION' ? 'Deduct from security deposit' : 'Record deposit received'}
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setEntry(null)}>
              Cancel
            </Button>
            <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <Field label="Amount (₹)">
            <input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} className={inputCls} />
          </Field>
          <Field
            label={entry === 'DEDUCTION' ? 'Reason (the technician sees this)' : 'Note'}
            hint={entry === 'REFUND' ? 'e.g. Left RapidFix — returned by bank transfer' : entry === 'DEDUCTION' ? 'e.g. Warranty repair RF-1042 not attended' : 'e.g. Cash at Tanuku office, receipt 104'}
          >
            <input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} className={inputCls} />
          </Field>
          {entry !== 'PAYMENT' && (
            <p className="text-sm text-slate-600">
              Up to {formatINR(d.balance)} is held. The technician is notified, sees it in the app, and goes offline if their deposit falls below the required amount until they top it up.
            </p>
          )}
          {save.isError && <Alert>{save.error.message}</Alert>}
        </div>
      </Dialog>
    </Section>
  );
}
