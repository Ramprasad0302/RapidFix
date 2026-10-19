import { BookingStatus as B, SocketEvent, type BookingStatus } from '@fixora/shared-types';
import { formatBookingCode, formatINR } from '@fixora/shared-utils';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { prisma } from '../config/prisma';
import type { Prisma } from '../generated/prisma/client';
import { AppError } from '../utils/AppError';
import { dispatchBooking } from './assignment.service';
import { transitionBooking } from './bookingState';
import { depositConfig, postDeposit } from './deposit.service';
import { emitBookingEvent, emitToUser } from './realtime.service';
import { getSetting } from './settings.service';
import { postWalletTxn } from './wallet.service';

/**
 * Service warranty: for 10 days after a job is done (admin setting `warranty.days`)
 * the customer can ask for a free repair of the same problem. It goes to the
 * technician who did the job, who must finish it within 24 hours
 * (`warranty.responseHours`). If they don't (or decline), the repair goes to
 * another technician, who is paid from the first technician's security deposit.
 */
export const WARRANTY_DAYS_KEY = 'warranty.days';
export const WARRANTY_HOURS_KEY = 'warranty.responseHours';

export const warrantyDays = async () => Number(await getSetting<number>(WARRANTY_DAYS_KEY, 10)) || 0;
/** Free repairs per job (stops repeated claims on one booking). */
const MAX_CLAIMS = 2;
const responseHours = async () => Number(await getSetting<number>(WARRANTY_HOURS_KEY, 24)) || 24;

/** Statuses of a warranty repair that is still open. */
const OPEN: BookingStatus[] = [
  B.PENDING,
  B.SEARCHING,
  B.TECHNICIAN_ASSIGNED,
  B.TECHNICIAN_ACCEPTED,
  B.TECHNICIAN_EN_ROUTE,
  B.TECHNICIAN_ARRIVED,
  B.SERVICE_STARTED,
  B.ADDITIONAL_CHARGE_REQUESTED,
  B.ADDITIONAL_CHARGE_APPROVED,
];
/** Still being worked on by the original technician → can be moved to someone else. */
const MOVABLE: BookingStatus[] = [B.SEARCHING, B.TECHNICIAN_ASSIGNED, B.TECHNICIAN_ACCEPTED, B.TECHNICIAN_EN_ROUTE, B.TECHNICIAN_ARRIVED, B.SERVICE_STARTED];
const ACTIVE: BookingStatus[] = [B.TECHNICIAN_ACCEPTED, B.TECHNICIAN_EN_ROUTE, B.TECHNICIAN_ARRIVED, B.SERVICE_STARTED];

/** Until when a completed booking can still get a free repair (null = not eligible). */
export async function warrantyUntil(b: { status: BookingStatus; completedAt: Date | null; warrantyOfId: string | null; technicianId: string | null }, days?: number) {
  const d = days ?? (await warrantyDays());
  if (!d || b.warrantyOfId || !b.technicianId || b.status !== B.PAYMENT_COMPLETED || !b.completedAt) return null;
  const until = new Date(b.completedAt.getTime() + d * 86_400_000);
  return until.getTime() > Date.now() ? until : null;
}

export async function openClaimOf(bookingId: string) {
  return prisma.booking.findFirst({ where: { warrantyOfId: bookingId, status: { in: OPEN } }, select: { id: true } });
}

/** Customer: "the same problem is back" — a free repair by the same technician. */
export async function raiseWarrantyClaim(userId: string, bookingId: string, input: { description: string; photos: string[] }) {
  const customer = await prisma.customer.findUnique({ where: { userId }, select: { id: true } });
  const parent = await prisma.booking.findFirst({
    where: { id: bookingId, customerId: customer?.id ?? '__none__' },
    include: { service: { select: { name: true } }, technician: { select: { id: true, userId: true } } },
  });
  if (!parent) throw AppError.notFound('Booking not found', 'BOOKING_NOT_FOUND');
  const days = await warrantyDays();
  const until = await warrantyUntil(parent, days);
  if (!until || !parent.technician) {
    throw AppError.conflict(`Free repair is available for ${days} days after a completed and paid service.`, 'WARRANTY_EXPIRED');
  }
  if (await openClaimOf(parent.id)) throw AppError.conflict('A repair request for this booking is already open.', 'WARRANTY_OPEN');
  if ((await prisma.booking.count({ where: { warrantyOfId: parent.id } })) >= MAX_CLAIMS) {
    throw AppError.conflict('This booking has already had its free repairs. Please contact RapidFix support.', 'WARRANTY_LIMIT');
  }

  const hours = await responseHours();
  const now = new Date();
  const deadline = new Date(now.getTime() + hours * 3_600_000);
  const id = await prisma.$transaction(async (tx) => {
    const created = await tx.booking.create({
      data: {
        customerId: parent.customerId,
        serviceId: parent.serviceId,
        addressId: parent.addressId,
        locationId: parent.locationId,
        franchiseId: parent.franchiseId,
        status: B.PENDING,
        description: `Warranty repair of ${parent.code}: ${input.description}`,
        photos: input.photos,
        scheduleType: 'NOW',
        scheduledFor: now,
        timeSlot: 'NOW',
        addressSnapshot: parent.addressSnapshot as Prisma.InputJsonValue,
        latitude: parent.latitude,
        longitude: parent.longitude,
        serviceCharge: 0,
        totalAmount: 0,
        paymentMethod: 'CASH',
        customerAgreedAt: now,
        warrantyOfId: parent.id,
        warrantyTechnicianId: parent.technician!.id,
        warrantyDeadline: deadline,
        items: { create: [{ type: 'SERVICE', name: `${parent.service.name} — warranty repair`, unitPrice: 0, amount: 0 }] },
        statusHistory: { create: { fromStatus: null, toStatus: B.PENDING, changedById: userId, note: `Warranty repair of ${parent.code}` } },
      },
    });
    await tx.booking.update({ where: { id: created.id }, data: { code: formatBookingCode(created.createdAt.getFullYear(), created.seq) } });
    await transitionBooking(tx, created, B.SEARCHING, { actorId: userId, note: 'Free repair — sent to the original technician' });
    await tx.notification.createMany({
      data: [
        {
          userId,
          type: 'WARRANTY_RAISED',
          title: 'Free repair requested',
          body: `We've asked the technician who serviced your ${parent.service.name} to come back within ${hours} hours. No charge.`,
          data: { bookingId: created.id },
        },
        {
          userId: parent.technician!.userId,
          type: 'WARRANTY_RAISED',
          title: 'Warranty repair — action needed',
          body: `The customer of ${parent.code} (${parent.service.name}) reports the problem is back. Accept and finish the repair within ${hours} hours, or it goes to another technician and is paid from your security deposit.`,
          data: { bookingId: created.id },
        },
      ],
    });
    return created.id;
  });
  if (env.NODE_ENV !== 'test') void dispatchBooking(id).catch((err) => logger.error({ err, bookingId: id }, 'warranty dispatch failed'));
  return id;
}

/**
 * The original technician declined or ran out of time: take the repair off them
 * and find another technician. Safe to call repeatedly.
 */
export async function reassignWarranty(bookingId: string, why: string) {
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { technician: { select: { id: true, userId: true } }, customer: { select: { userId: true } }, service: { select: { name: true } } },
  });
  if (!b?.warrantyOfId || b.warrantyReassigned || !MOVABLE.includes(b.status)) return false;
  const original = b.warrantyTechnicianId ? await prisma.technician.findUnique({ where: { id: b.warrantyTechnicianId }, select: { userId: true } }) : null;
  await prisma.$transaction(async (tx) => {
    await tx.bookingAssignment.updateMany({ where: { bookingId: b.id, status: { in: ['OFFERED', 'ACCEPTED'] } }, data: { status: 'REASSIGNED', respondedAt: new Date() } });
    if (b.status !== B.SEARCHING) {
      await transitionBooking(tx, b, B.SEARCHING, {
        actorId: null,
        note: why,
        data: { technicianId: null, assignedAt: null, acceptedAt: null, startedAt: null, startCode: null, startCodeAttempts: 0, warrantyReassigned: true },
      });
    } else {
      await tx.booking.update({ where: { id: b.id }, data: { warrantyReassigned: true } });
    }
    if (b.technician && ACTIVE.includes(b.status)) {
      await tx.technician.updateMany({ where: { id: b.technician.id, activeJobCount: { gt: 0 } }, data: { activeJobCount: { decrement: 1 } } });
    }
    await tx.notification.createMany({
      data: [
        { userId: b.customer.userId, type: 'WARRANTY_REASSIGNED', title: 'Sending another technician', body: `Your free ${b.service.name} repair is going to another technician. Still no charge.`, data: { bookingId: b.id } },
        ...(original
          ? [{ userId: original.userId, type: 'WARRANTY_REASSIGNED', title: 'Warranty repair moved', body: `${b.code} went to another technician (${why.toLowerCase()}). Their visit is paid from your security deposit.`, data: { bookingId: b.id } }]
          : []),
      ],
    });
  });
  emitBookingEvent(b.id, [b.customer.userId, b.technician?.userId].filter((x): x is string => !!x), SocketEvent.BOOKING_UPDATED, {}, { staff: true });
  await dispatchBooking(b.id).catch((err) => logger.error({ err, bookingId: b.id }, 'warranty redispatch failed'));
  return true;
}

/** Background job (every minute): original technician missed the deadline. */
export async function reassignOverdueWarranty(now = new Date()) {
  const due = await prisma.booking.findMany({
    where: { warrantyOfId: { not: null }, warrantyReassigned: false, warrantyDeadline: { lt: now }, status: { in: MOVABLE } },
    select: { id: true },
    take: 20,
  });
  let moved = 0;
  for (const { id } of due) {
    try {
      if (await reassignWarranty(id, 'Not repaired within the time limit')) moved++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, 'warranty reassignment skipped');
    }
  }
  return moved;
}

/**
 * A warranty repair was completed. If someone else did it, they're paid what the
 * original technician earned for the job — taken from the original technician's
 * deposit (any shortfall from their wallet). A free repair with nothing extra to pay
 * is closed straight away.
 */
export async function settleWarranty(bookingId: string) {
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      warrantyOf: { select: { code: true, technicianEarning: true, serviceCharge: true, visitCharge: true } },
      technician: { select: { id: true, userId: true } },
      customer: { select: { userId: true } },
      service: { select: { name: true } },
    },
  });
  if (!b?.warrantyOf || !b.technician) return;
  const original = b.warrantyTechnicianId ? await prisma.technician.findUnique({ where: { id: b.warrantyTechnicianId }, select: { id: true, userId: true } }) : null;
  const byOther = b.warrantyReassigned && !!original && original.id !== b.technician.id;
  const amount = byOther ? (b.warrantyOf.technicianEarning ?? b.warrantyOf.serviceCharge + b.warrantyOf.visitCharge) : 0;
  const cfg = await depositConfig();

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { id: true, status: true, version: true, warrantyPenalty: true, totalAmount: true } });
    if (byOther && fresh.warrantyPenalty == null && amount > 0) {
      const held = (await tx.technician.findUniqueOrThrow({ where: { id: original.id }, select: { depositBalance: true } })).depositBalance;
      const fromDeposit = Math.min(amount, Math.max(0, held));
      const fromWallet = amount - fromDeposit;
      if (fromDeposit > 0) {
        await postDeposit(tx, original.id, { type: 'DEDUCTION', amount: -fromDeposit, description: `Warranty repair ${b.code} done by another technician`, idempotencyKey: `warranty-penalty:${b.id}`, bookingId: b.id });
      }
      if (fromWallet > 0) {
        await postWalletTxn(tx, original.id, { type: 'ADJUSTMENT', amount: -fromWallet, description: `Warranty repair ${b.code} done by another technician (deposit too low)`, idempotencyKey: `warranty-penalty-wallet:${b.id}`, bookingId: b.id });
      }
      await postWalletTxn(tx, b.technician!.id, { type: 'EARNING_CREDIT', amount, earned: amount, description: `Warranty repair ${b.code} (for ${b.warrantyOf!.code})`, idempotencyKey: `warranty-earn:${b.id}`, bookingId: b.id });
      await tx.booking.update({ where: { id: b.id }, data: { warrantyPenalty: amount } });
      const left = held - fromDeposit;
      const short = cfg.enabled && left < cfg.amountRupees * 100;
      if (short) await tx.technician.update({ where: { id: original.id }, data: { isOnline: false } });
      await tx.notification.createMany({
        data: [
          {
            userId: original.userId,
            type: 'DEPOSIT_DEDUCTED',
            title: 'Deducted from your security deposit',
            body: `${formatINR(amount)} paid to the technician who did warranty repair ${b.code}.${short ? ' Top up your deposit to go online again.' : ''}`,
            data: { path: '/technician/deposit' },
          },
          { userId: b.technician!.userId, type: 'PAYMENT', title: 'Warranty repair paid', body: `${b.code}: you earned ${formatINR(amount)}.`, data: { bookingId: b.id } },
        ],
      });
    }
    if (fresh.totalAmount === 0 && fresh.status === B.PAYMENT_PENDING) {
      await transitionBooking(tx, fresh, B.PAYMENT_COMPLETED, {
        actorId: null,
        note: 'Free warranty repair',
        data: { paymentStatus: 'SUCCESS', commissionAmount: 0, technicianEarning: byOther ? amount : 0 },
      });
      await tx.notification.create({
        data: { userId: b.customer.userId, type: 'WARRANTY_DONE', title: 'Repair done — no charge', body: `Your free ${b.service.name} repair is complete. Check the photos of the work in the app.`, data: { bookingId: b.id } },
      });
    }
  });
  emitBookingEvent(b.id, [b.customer.userId, b.technician.userId], SocketEvent.PAYMENT_UPDATED, { status: 'PAYMENT_COMPLETED' }, { staff: true });
  if (original) emitToUser(original.userId, SocketEvent.BOOKING_UPDATED, { bookingId: b.id });
}
