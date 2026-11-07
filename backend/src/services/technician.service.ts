import {
  BookingStatus as B,
  SocketEvent,
  type TechnicianRequestDto,
  TECHNICIAN_TAB_STATUSES,
  type AddressSnapshot,
  type BookingStatus,
  type TechnicianDashboardDto,
  type TechnicianEarningsDto,
  type TechnicianJobAction,
  type TechnicianJobDetailDto,
  type TechnicianJobDto,
  type TechnicianProfileSummary,
  type TechnicianTab,
} from '@fixora/shared-types';
import { prisma } from '../config/prisma';
import type { Prisma } from '../generated/prisma/client';
import { haversineKm } from '@fixora/shared-utils';
import { AppError } from '../utils/AppError';

/** Average town riding speed used for ETAs. */
const TOWN_SPEED_KMPH = 20;
import { locality } from '../utils/locality';
import { ONLINE_CHARGE, razorpayConfigured, settleIfPrepaid } from './payment.service';
import { amountDueOf, technicianTitle, toChargeDto, toPaymentInfo } from './booking.service';
import { SPARE_EDITABLE, toSpareDto } from './spareParts.service';
import { dispatchBooking } from './assignment.service';
import { transitionBooking } from './bookingState';
import { estimateTechnicianEarning } from './commission.service';
import { emitToUser } from './realtime.service';
import { logger } from '../config/logger';
import { env } from '../config/env';
import { buildTimeline } from './bookingTimeline';
import { randomInt } from 'node:crypto';
import { assertDepositPaid, depositDue } from './deposit.service';
import { settleWarranty } from './warranty.service';
import { isOwnUploadPath } from './storage.service';
import type { BookingWarrantyDto } from '@fixora/shared-types';

const IST_OFFSET_MS = 330 * 60_000;

/** Midnight IST for the day containing `d`, `addDays` days later. */
export function istDayStart(d = new Date(), addDays = 0): Date {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + addDays) - IST_OFFSET_MS);
}
export function istMonthStart(d = new Date(), addMonths = 0): Date {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + addMonths, 1) - IST_OFFSET_MS);
}

const jobInclude = {
  service: { include: { category: true } },
  customer: { include: { user: { select: { name: true, phone: true } } } },
  statusHistory: { select: { toStatus: true, createdAt: true } },
  additionalCharges: { orderBy: { requestedAt: 'asc' } },
  spareParts: { orderBy: { createdAt: 'asc' } },
  payment: { include: { transactions: { where: ONLINE_CHARGE, select: { amount: true } } } },
  warrantyOf: { select: { id: true, code: true } },
} as const satisfies Prisma.BookingInclude;
type JobRow = Prisma.BookingGetPayload<{ include: typeof jobInclude }>;

const CANCELLED: BookingStatus[] = [...TECHNICIAN_TAB_STATUSES.cancelled];
const COMPLETED: BookingStatus[] = [...TECHNICIAN_TAB_STATUSES.completed];
const CUSTOMER_PHONE_VISIBLE: BookingStatus[] = [
  B.TECHNICIAN_ACCEPTED,
  ...TECHNICIAN_TAB_STATUSES.inProgress,
  B.SERVICE_COMPLETED,
  B.PAYMENT_PENDING,
];

function toJob(b: JobRow): TechnicianJobDto {
  return {
    id: b.id,
    code: b.code ?? '',
    status: b.status,
    service: {
      id: b.service.id,
      name: b.service.name,
      slug: b.service.slug,
      imageUrl: b.service.imageUrl,
      iconKey: b.service.category.iconKey,
    },
    customerName: b.customer.user.name ?? 'Customer',
    scheduleType: b.scheduleType,
    scheduledFor: b.scheduledFor.toISOString(),
    timeSlot: b.timeSlot,
    locality: locality(b.addressSnapshot as unknown as AddressSnapshot),
    totalAmount: b.totalAmount,
  };
}

function actionsFor(status: BookingStatus, verified: boolean): TechnicianJobAction[] {
  if (!verified) return [];
  switch (status) {
    case B.TECHNICIAN_ASSIGNED:
      return ['ACCEPT', 'REJECT'];
    case B.TECHNICIAN_ACCEPTED:
      return ['EN_ROUTE'];
    case B.TECHNICIAN_EN_ROUTE:
      return ['ARRIVED'];
    case B.TECHNICIAN_ARRIVED:
      return ['START'];
    case B.SERVICE_STARTED:
    case B.ADDITIONAL_CHARGE_APPROVED:
      return ['COMPLETE'];
    default:
      return [];
  }
}

export async function technicianOf(userId: string) {
  const tech = await prisma.technician.findUnique({
    where: { userId },
    include: { user: { select: { name: true, phone: true, avatarUrl: true } }, skills: { include: { category: true }, orderBy: { category: { sortOrder: 'asc' } } } },
  });
  if (!tech) throw AppError.forbidden('Technician profile not found', 'TECHNICIAN_PROFILE_MISSING');
  return tech;
}
type Tech = Awaited<ReturnType<typeof technicianOf>>;

export function toProfileSummary(t: Tech, due = 0): TechnicianProfileSummary {
  return {
    id: t.id,
    name: t.user.name ?? 'Partner',
    phone: t.user.phone,
    avatarUrl: t.user.avatarUrl,
    title: technicianTitle(t.skills),
    isOnline: t.isOnline,
    verificationStatus: t.verificationStatus,
    ratingAvg: Math.round(t.ratingAvg * 10) / 10,
    ratingCount: t.ratingCount,
    experienceYears: t.experienceYears,
    skills: t.skills.map((s) => ({ id: s.category.id, name: s.category.name, slug: s.category.slug, iconKey: s.category.iconKey })),
    depositDue: due,
    depositBalance: t.depositBalance,
  };
}

/** Profile card with the security deposit still due. */
export async function profileSummary(t: Tech) {
  return toProfileSummary(t, await depositDue(t));
}

export function warrantyOfDto(b: { warrantyOf: { id: string; code: string | null } | null; warrantyDeadline: Date | null; warrantyReassigned: boolean }): BookingWarrantyDto | null {
  if (!b.warrantyOf) return null;
  return { originalBookingId: b.warrantyOf.id, originalCode: b.warrantyOf.code ?? '', deadline: b.warrantyDeadline?.toISOString() ?? null, reassigned: b.warrantyReassigned };
}

export const photoList = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);

export async function dashboard(userId: string): Promise<TechnicianDashboardDto> {
  const tech = await technicianOf(userId);
  const from = istDayStart();
  const to = istDayStart(new Date(), 1);
  const today = await prisma.booking.findMany({
    where: { technicianId: tech.id, scheduledFor: { gte: from, lt: to }, status: { notIn: CANCELLED } },
    include: jobInclude,
    orderBy: { scheduledFor: 'asc' },
  });
  const earned = await prisma.booking.aggregate({
    where: { technicianId: tech.id, status: B.PAYMENT_COMPLETED, completedAt: { gte: from, lt: to } },
    _sum: { technicianEarning: true },
  });
  return {
    profile: await profileSummary(tech),
    today: {
      jobs: today.length,
      completed: today.filter((b) => COMPLETED.includes(b.status)).length,
      earnings: earned._sum.technicianEarning ?? 0,
    },
    schedule: today.map(toJob),
  };
}

export async function listJobs(userId: string, tab: TechnicianTab | 'all') {
  const tech = await technicianOf(userId);
  const where: Prisma.BookingWhereInput = {
    technicianId: tech.id,
    ...(tab !== 'all' && { status: { in: [...TECHNICIAN_TAB_STATUSES[tab]] } }),
  };
  const history = tab === 'completed' || tab === 'cancelled';
  // Today onwards (soonest first), then the past (most recent first).
  const today = istDayStart();
  const [ahead, past] = await Promise.all([
    history ? Promise.resolve([]) : prisma.booking.findMany({ where: { ...where, scheduledFor: { gte: today } }, include: jobInclude, orderBy: { scheduledFor: 'asc' }, take: 100 }),
    prisma.booking.findMany({ where: { ...where, ...(!history && { scheduledFor: { lt: today } }) }, include: jobInclude, orderBy: { scheduledFor: 'desc' }, take: 100 }),
  ]);
  const rows = [...ahead, ...past].slice(0, 100);
  const grouped = await prisma.booking.groupBy({ by: ['status'], where: { technicianId: tech.id }, _count: { _all: true } });
  const count = (statuses: readonly BookingStatus[]) =>
    grouped.filter((g) => statuses.includes(g.status)).reduce((n, g) => n + g._count._all, 0);
  return {
    items: rows.map(toJob),
    counts: {
      upcoming: count(TECHNICIAN_TAB_STATUSES.upcoming),
      inProgress: count(TECHNICIAN_TAB_STATUSES.inProgress),
      completed: count(TECHNICIAN_TAB_STATUSES.completed),
      cancelled: count(TECHNICIAN_TAB_STATUSES.cancelled),
    },
  };
}

/** A technician only ever sees jobs assigned to them. */
async function findOwnedJob(techId: string, id: string) {
  const job = await prisma.booking.findFirst({ where: { id, technicianId: techId }, include: jobInclude });
  if (!job) throw AppError.notFound('Job not found', 'JOB_NOT_FOUND');
  return job;
}

export async function getJob(userId: string, id: string): Promise<TechnicianJobDetailDto> {
  const tech = await technicianOf(userId);
  const b = await findOwnedJob(tech.id, id);
  return {
    ...toJob(b),
    customerPhone: CUSTOMER_PHONE_VISIBLE.includes(b.status) ? b.customer.user.phone : null,
    address: b.addressSnapshot as unknown as AddressSnapshot,
    latitude: b.latitude,
    longitude: b.longitude,
    description: b.description,
    photos: Array.isArray(b.photos) ? (b.photos as string[]) : [],
    technicianNotes: b.technicianNotes,
    timeline: buildTimeline('technician', b.status, b.statusHistory, b.createdAt),
    actions: actionsFor(b.status, tech.verificationStatus === 'VERIFIED'),
    price: {
      serviceCharge: b.serviceCharge,
      visitCharge: b.visitCharge,
      additionalCharges: b.additionalChargesTotal,
      spareParts: b.sparePartsTotal,
      discount: b.discountAmount,
      tax: b.taxAmount,
      total: b.totalAmount,
    },
    additionalChargeItems: b.additionalCharges.map(toChargeDto),
    sparePartItems: b.spareParts.map(toSpareDto),
    payment: toPaymentInfo(b.payment),
    canRequestAdditionalCharge: b.status === B.SERVICE_STARTED || b.status === B.ADDITIONAL_CHARGE_APPROVED,
    canEditSpareParts: SPARE_EDITABLE.includes(b.status),
    canCollectPayment: b.status === B.PAYMENT_PENDING,
    amountDue: amountDueOf(b),
    onlinePaymentAvailable: razorpayConfigured(),
    startCodeSent: b.status === B.TECHNICIAN_ARRIVED && !!b.startCode,
    completionPhotos: photoList(b.completionPhotos),
    // The original technician sees the deadline; whoever took it over just sees it's a free repair.
    warranty: warrantyOfDto({ ...b, warrantyDeadline: b.warrantyReassigned ? null : b.warrantyDeadline }),
  };
}

/** How many wrong start codes are allowed before a new one must be sent. */
const START_CODE_TRIES = 5;
/** Codes that can be sent per job. */
const START_CODE_SENDS = 5;

/**
 * At the door, the technician taps Start: the customer gets a 4-digit code
 * (notification + live on their booking screen) that the technician must enter.
 */
export async function requestStartCode(userId: string, id: string) {
  const tech = await technicianOf(userId);
  const job = await findOwnedJob(tech.id, id);
  if (job.status !== B.TECHNICIAN_ARRIVED) throw AppError.conflict('Mark yourself arrived first.', 'INVALID_TRANSITION');
  // A handful of codes per job: stops guessing by sending code after code (and spamming the customer).
  const sent = await prisma.notification.count({ where: { userId: job.customer.userId, type: 'START_CODE', data: { path: '$.bookingId', equals: job.id } } });
  if (sent >= START_CODE_SENDS) throw new AppError(429, 'START_CODE_LIMIT', 'Too many codes sent for this job. Please call RapidFix support.');
  const code = String(randomInt(0, 10_000)).padStart(4, '0');
  await prisma.$transaction(async (tx) => {
    await tx.booking.update({ where: { id: job.id }, data: { startCode: code, startCodeAttempts: 0 } });
    await tx.notification.create({
      data: {
        userId: job.customer.userId,
        type: 'START_CODE',
        title: `Your start code: ${code}`,
        body: `Share ${code} with ${tech.user.name ?? 'your technician'} only when they're at your place, to start your ${job.service.name}.`,
        data: { bookingId: job.id },
      },
    });
  });
  emitToUser(job.customer.userId, SocketEvent.BOOKING_UPDATED, { bookingId: job.id });
  if (env.NODE_ENV !== 'test') {
    void import('../jobs/notification.worker')
      .then(({ deliverPendingNotifications }) => deliverPendingNotifications())
      .catch((err) => logger.warn({ err }, 'start code push failed'));
  }
  return getJob(userId, id);
}

async function checkStartCode(job: { id: string; startCode: string | null; startCodeAttempts: number }, code: string | undefined) {
  if (!job.startCode) throw AppError.badRequest('Send the start code to the customer first.', 'START_CODE_REQUIRED');
  if (!code || !/^\d{4}$/.test(code)) throw AppError.badRequest('Enter the 4-digit code from the customer.', 'START_CODE_REQUIRED');
  if (code === job.startCode) return;
  const tries = job.startCodeAttempts + 1;
  if (tries >= START_CODE_TRIES) {
    await prisma.booking.update({ where: { id: job.id }, data: { startCode: null, startCodeAttempts: 0 } });
    throw AppError.badRequest('Too many wrong codes. Send a new code to the customer.', 'START_CODE_LOCKED');
  }
  await prisma.booking.update({ where: { id: job.id }, data: { startCodeAttempts: tries } });
  throw AppError.badRequest(`Wrong code. ${START_CODE_TRIES - tries} tries left.`, 'START_CODE_WRONG');
}

const ACTION_TARGET: Record<TechnicianJobAction, BookingStatus> = {
  ACCEPT: B.TECHNICIAN_ACCEPTED,
  REJECT: B.SEARCHING,
  EN_ROUTE: B.TECHNICIAN_EN_ROUTE,
  ARRIVED: B.TECHNICIAN_ARRIVED,
  START: B.SERVICE_STARTED,
  COMPLETE: B.SERVICE_COMPLETED,
};

const CUSTOMER_NOTICE: Partial<Record<TechnicianJobAction, (tech: string, service: string) => { type: string; title: string; body: string }>> = {
  ACCEPT: (t, s) => ({ type: 'TECHNICIAN_ACCEPTED', title: 'Technician assigned', body: `${t} accepted your ${s} booking.` }),
  EN_ROUTE: (t) => ({ type: 'TECHNICIAN_EN_ROUTE', title: 'Technician on the way', body: `${t} is heading to your location.` }),
  ARRIVED: (t) => ({ type: 'TECHNICIAN_ARRIVED', title: 'Technician arrived', body: `${t} has arrived at your address. Please keep your valuables safe and stay present — you are responsible for your belongings.` }),
  START: (_t, s) => ({ type: 'SERVICE_STARTED', title: 'Service started', body: `Work on your ${s} has started.` }),
  COMPLETE: (_t, s) => ({ type: 'SERVICE_COMPLETED', title: 'Service completed', body: `Your ${s} is complete.` }),
};

export interface ActionExtras {
  /** START: the 4-digit code the customer received. */
  code?: string;
  /** COMPLETE: photos of the finished work (1–5 uploads). */
  photos?: string[];
}

export async function performAction(userId: string, id: string, action: TechnicianJobAction, reason?: string, position?: { lat: number; lng: number }, extras: ActionExtras = {}) {
  const tech = await technicianOf(userId);
  if (tech.verificationStatus !== 'VERIFIED') {
    throw AppError.forbidden('Only verified partners can take jobs.', 'TECHNICIAN_NOT_VERIFIED');
  }
  const job = await findOwnedJob(tech.id, id);
  if (!actionsFor(job.status, true).includes(action)) {
    throw AppError.conflict('This action is not available for the job right now.', 'INVALID_TRANSITION');
  }
  const now = new Date();
  if (action === 'START') await checkStartCode(job, extras.code);
  const photos = (extras.photos ?? []).filter((p) => typeof p === 'string');
  if (action === 'COMPLETE') {
    if (photos.length < 1) throw AppError.badRequest('Add at least one photo of the finished work.', 'COMPLETION_PHOTO_REQUIRED');
    if (photos.length > 5 || !photos.every(isOwnUploadPath)) throw AppError.badRequest('Invalid photo', 'INVALID_PHOTO');
  }

  // Starting the trip: record where the technician is right now, so the customer's live map and
  // the "on the way" notification have a real position and ETA from the first second.
  let trip: { lat: number; lng: number; distanceKm: number | null; etaMinutes: number | null } | null = null;
  if (action === 'EN_ROUTE') {
    const fresh = position ?? (tech.lastLatitude != null && tech.lastLongitude != null && tech.lastLocationAt && now.getTime() - tech.lastLocationAt.getTime() < 15 * 60_000 ? { lat: tech.lastLatitude, lng: tech.lastLongitude } : null);
    if (fresh) {
      const distanceKm = job.latitude != null && job.longitude != null ? Math.round(haversineKm(fresh.lat, fresh.lng, job.latitude, job.longitude) * 10) / 10 : null;
      trip = { ...fresh, distanceKm, etaMinutes: distanceKm != null ? Math.max(2, Math.ceil((distanceKm / TOWN_SPEED_KMPH) * 60)) : null };
      if (position) await prisma.technician.update({ where: { id: tech.id }, data: { lastLatitude: position.lat, lastLongitude: position.lng, lastLocationAt: now } });
    }
  }

  if (action === 'ACCEPT' || action === 'REJECT') {
    const offerRow = await prisma.bookingAssignment.findFirst({
      where: { bookingId: job.id, technicianId: tech.id, status: 'OFFERED' },
      orderBy: { offeredAt: 'desc' },
    });
    if (offerRow && offerRow.expiresAt <= now) {
      throw AppError.conflict('This request has expired and was offered to another professional.', 'OFFER_EXPIRED');
    }
  }

  await prisma.$transaction(async (tx) => {
    const target = ACTION_TARGET[action];
    const data: Prisma.BookingUpdateManyMutationInput =
      action === 'ACCEPT'
        ? { acceptedAt: now }
        : action === 'START'
          ? { startedAt: now, startCode: null, startCodeAttempts: 0 }
          : action === 'COMPLETE'
            ? { completedAt: now, completionPhotos: photos }
            : {};
    const state = await transitionBooking(tx, job, target, { actorId: userId, note: reason, data });

    if (action === 'REJECT') {
      // Back to the pool; the assignment engine (Phase 6) re-offers it.
      await tx.booking.update({
        where: { id: job.id },
        // Declining your own warranty repair hands it to someone else, paid from your deposit.
        data: { technicianId: null, assignedAt: null, ...(job.warrantyOfId && !job.warrantyReassigned && { warrantyReassigned: true }) },
      });
      await tx.bookingAssignment.updateMany({
        where: { bookingId: job.id, technicianId: tech.id, status: 'OFFERED' },
        data: { status: 'REJECTED', respondedAt: now, rejectReason: reason ?? null },
      });
    }
    if (action === 'ACCEPT') {
      await tx.bookingAssignment.updateMany({
        where: { bookingId: job.id, technicianId: tech.id, status: 'OFFERED' },
        data: { status: 'ACCEPTED', respondedAt: now },
      });
      await tx.technician.update({ where: { id: tech.id }, data: { activeJobCount: { increment: 1 } } });
    }
    if (action === 'COMPLETE') {
      // Payment collection (cash/UPI/Razorpay) is Phase 8; the job now awaits payment.
      await transitionBooking(tx, state, B.PAYMENT_PENDING, { actorId: userId });
      await tx.technician.update({
        where: { id: tech.id },
        data: { completedJobs: { increment: 1 }, activeJobCount: { decrement: tech.activeJobCount > 0 ? 1 : 0 } },
      });
    }

    const notice = CUSTOMER_NOTICE[action]?.(tech.user.name ?? 'Your technician', job.service.name);
    if (notice && action === 'ACCEPT') {
      // The customer's first look at who is coming: name, trade, rating and how to reach them.
      const rating = tech.ratingCount > 0 ? ` · ★ ${(Math.round(tech.ratingAvg * 10) / 10).toFixed(1)}` : '';
      const phone = tech.user.phone ? ` · ${tech.user.phone.replace(/^\+91/, '+91 ')}` : '';
      notice.title = `${tech.user.name ?? 'Your technician'} is assigned`;
      notice.body = `${technicianTitle(tech.skills)}${rating}${phone} accepted your ${job.service.name} booking. Tap to see their details, call or chat.`;
    }
    if (notice && action === 'EN_ROUTE') {
      notice.body = `${tech.user.name ?? 'Your technician'} is on the way${trip?.etaMinutes ? ` — arriving in about ${trip.etaMinutes} min` : ''}. Tap to track live.`;
    }
    if (notice) {
      await tx.notification.create({ data: { userId: job.customer.userId, ...notice, data: { bookingId: job.id } } });
    }
    if (action === 'ACCEPT') {
      // The technician gets the confirmed job on their phone too (a reminder with the time).
      const when = job.scheduledFor.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      await tx.notification.create({
        data: { userId, type: 'JOB_CONFIRMED', title: 'Job confirmed', body: `${job.service.name}${job.code ? ` · ${job.code}` : ''} · ${when}. Head there on time.`, data: { bookingId: job.id } },
      });
    }
  });

  // Paid online in advance? The job settles itself the moment it's completed.
  if (action === 'COMPLETE') await settleIfPrepaid(job.id, userId).catch((err) => logger.error({ err, bookingId: job.id }, 'prepaid settlement failed'));
  // Warranty repair: free for the customer; pay a replacement technician from the original one's deposit.
  if (action === 'COMPLETE' && job.warrantyOfId) await settleWarranty(job.id).catch((err) => logger.error({ err, bookingId: job.id }, 'warranty settlement failed'));

  const event = CUSTOMER_EVENT[action];
  if (event) emitToUser(job.customer.userId, event, { bookingId: job.id, ...(action === 'EN_ROUTE' && trip && { lat: trip.lat, lng: trip.lng, distanceKm: trip.distanceKm, etaMinutes: trip.etaMinutes }) });
  if (action === 'REJECT') {
    // Straight to the next best technician.
    await dispatchBooking(job.id).catch((err) => logger.error({ err, bookingId: job.id }, 'redispatch after reject failed'));
    return null;
  }
  return getJob(userId, id);
}

const CUSTOMER_EVENT: Partial<Record<TechnicianJobAction, SocketEvent>> = {
  ACCEPT: SocketEvent.BOOKING_ACCEPTED,
  EN_ROUTE: SocketEvent.TECHNICIAN_LOCATION_UPDATED,
  ARRIVED: SocketEvent.TECHNICIAN_ARRIVED,
  START: SocketEvent.SERVICE_STARTED,
  COMPLETE: SocketEvent.SERVICE_COMPLETED,
};

/** Live offers waiting for this technician's answer (the "NEW SERVICE REQUEST" card). */
export async function pendingRequests(userId: string): Promise<TechnicianRequestDto[]> {
  const tech = await technicianOf(userId);
  const offers = await prisma.bookingAssignment.findMany({
    where: { technicianId: tech.id, status: 'OFFERED', expiresAt: { gt: new Date() }, booking: { status: B.TECHNICIAN_ASSIGNED, technicianId: tech.id } },
    include: { booking: { include: { service: { include: { category: true } } } } },
    orderBy: { expiresAt: 'asc' },
  });
  return Promise.all(
    offers.map(async (o) => {
      const b = o.booking;
      const snap = b.addressSnapshot as unknown as AddressSnapshot;
      return {
        assignmentId: o.id,
        bookingId: b.id,
        code: b.code ?? '',
        service: { name: b.service.name, slug: b.service.slug, iconKey: b.service.category.iconKey, imageUrl: b.service.imageUrl },
        locality: locality(snap),
        area: [snap.area, snap.villageTown].filter(Boolean).join(', '),
        distanceKm: o.distanceKm,
        scheduleType: b.scheduleType,
        scheduledFor: b.scheduledFor.toISOString(),
        timeSlot: b.timeSlot,
        description: b.description,
        estimatedEarning: await estimateTechnicianEarning({ ...b, categoryId: b.service.categoryId, technicianId: tech.id }),
        offeredAt: o.offeredAt.toISOString(),
        expiresAt: o.expiresAt.toISOString(),
        isManual: o.isManual,
        isWarranty: !!b.warrantyOfId,
      };
    }),
  );
}

export async function saveNotes(userId: string, id: string, notes: string) {
  const tech = await technicianOf(userId);
  await findOwnedJob(tech.id, id);
  await prisma.booking.update({ where: { id }, data: { technicianNotes: notes || null } });
  return getJob(userId, id);
}

export async function setOnline(userId: string, online: boolean, coords?: { lat: number; lng: number }) {
  const tech = await technicianOf(userId);
  if (online && tech.verificationStatus !== 'VERIFIED') {
    throw AppError.forbidden('You can go online once your profile is verified.', 'TECHNICIAN_NOT_VERIFIED');
  }
  if (online) await assertDepositPaid(tech);
  await prisma.technician.update({
    where: { id: tech.id },
    data: {
      isOnline: online,
      ...(coords && { lastLatitude: coords.lat, lastLongitude: coords.lng, lastLocationAt: new Date() }),
    },
  });
  return profileSummary(await technicianOf(userId));
}

export async function earnings(userId: string, month?: string): Promise<TechnicianEarningsDto> {
  const tech = await technicianOf(userId);
  const now = new Date();
  let monthStart = istMonthStart(now);
  if (month) {
    const [y, m] = month.split('-').map(Number) as [number, number];
    monthStart = new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS);
  }
  const nextMonth = istMonthStart(new Date(monthStart.getTime() + 15 * 86_400_000), 1);
  const prevMonth = istMonthStart(new Date(monthStart.getTime() + 15 * 86_400_000), -1);

  const paid = { technicianId: tech.id, status: B.PAYMENT_COMPLETED } as const;
  const sum = async (from?: Date, to?: Date) =>
    (
      await prisma.booking.aggregate({
        where: { ...paid, ...(from && { completedAt: { gte: from, ...(to && { lt: to }) } }) },
        _sum: { technicianEarning: true },
      })
    )._sum.technicianEarning ?? 0;

  const [today, week, monthTotal, lastMonth, total, completedJobs, cancelledJobs, ledgerRows] = await Promise.all([
    sum(istDayStart()),
    sum(istDayStart(now, -6)),
    sum(monthStart, nextMonth),
    sum(prevMonth, monthStart),
    sum(),
    prisma.booking.count({ where: { technicianId: tech.id, status: { in: COMPLETED }, completedAt: { gte: monthStart, lt: nextMonth } } }),
    prisma.booking.count({ where: { technicianId: tech.id, status: { in: CANCELLED }, updatedAt: { gte: monthStart, lt: nextMonth } } }),
    prisma.booking.findMany({
      where: { ...paid, completedAt: { gte: monthStart, lt: nextMonth } },
      include: { service: { select: { name: true } } },
      orderBy: { completedAt: 'desc' },
      take: 100,
    }),
  ]);

  return {
    today,
    week,
    month: monthTotal,
    total,
    monthGrowthPct: lastMonth > 0 ? Math.round(((monthTotal - lastMonth) / lastMonth) * 100) : null,
    completedJobs,
    cancelledJobs,
    ratingAvg: Math.round(tech.ratingAvg * 10) / 10,
    ledger: ledgerRows.map((b) => {
      const gross = b.serviceCharge + b.visitCharge + b.additionalChargesTotal + b.sparePartsTotal - b.discountAmount;
      return {
        bookingId: b.id,
        code: b.code ?? '',
        service: b.service.name,
        gross,
        commission: b.commissionAmount ?? 0,
        net: b.technicianEarning ?? 0,
        date: (b.completedAt ?? b.updatedAt).toISOString(),
      };
    }),
  };
}
