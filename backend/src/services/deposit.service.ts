import { formatINR } from '@fixora/shared-utils';
import type { DepositStatusDto, DepositTransactionDto, RazorpayOrderDto } from '@fixora/shared-types';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { Prisma } from '../generated/prisma/client';
import { AppError } from '../utils/AppError';
import { hmacSha256, safeEqual } from '../utils/crypto';
import { recordAudit } from './audit.service';
import { razorpay, razorpayConfigured } from './payment.service';
import { isReviewDemoTechnician } from './reviewDemo';
import { clearSettingsCache, getSetting } from './settings.service';

/**
 * Technician security deposit (₹3,000 by default). While switched on (Admin →
 * Technicians → Security deposit), a technician must hold the full amount to go
 * online and get jobs — new partners pay it during sign-up, existing ones before
 * their next shift. Warranty repairs a technician fails to do are paid from it,
 * after which they top it up again.
 */

export const DEPOSIT_KEY = 'deposit.config';
export interface DepositConfig {
  enabled: boolean;
  /** Rupees. */
  amountRupees: number;
}
const DEFAULT_CONFIG: DepositConfig = { enabled: false, amountRupees: 3000 };

type Tx = Prisma.TransactionClient | typeof prisma;

export async function depositConfig(): Promise<DepositConfig> {
  return { ...DEFAULT_CONFIG, ...(await getSetting<Partial<DepositConfig>>(DEPOSIT_KEY, {})) };
}

export async function setDepositConfig(actor: { userId: string; role: string }, input: Partial<DepositConfig>, ip?: string): Promise<DepositConfig> {
  const before = await depositConfig();
  const next: DepositConfig = { enabled: input.enabled ?? before.enabled, amountRupees: input.amountRupees ?? before.amountRupees };
  await prisma.setting.upsert({
    where: { key: DEPOSIT_KEY },
    update: { value: next as object, updatedById: actor.userId },
    create: { key: DEPOSIT_KEY, value: next as object, description: 'Technician security deposit (on/off and amount)', updatedById: actor.userId },
  });
  clearSettingsCache();
  if (next.enabled) {
    // Technicians who haven't paid go offline now; they can come back once they pay.
    await prisma.technician.updateMany({ where: { isOnline: true, depositBalance: { lt: next.amountRupees * 100 } }, data: { isOnline: false } });
    if (!before.enabled) {
      const unpaid = await prisma.technician.findMany({ where: { depositBalance: { lt: next.amountRupees * 100 }, user: { role: 'TECHNICIAN', status: 'ACTIVE' } }, select: { userId: true } });
      if (unpaid.length) {
        await prisma.notification.createMany({
          data: unpaid.map((t) => ({
            userId: t.userId,
            type: 'DEPOSIT_REQUIRED',
            title: 'Pay your security deposit to keep getting jobs',
            body: `RapidFix now needs a ${formatINR(next.amountRupees * 100)} refundable security deposit. Pay it in the app to go online again.`,
            data: { path: '/technician/deposit' },
          })),
        });
      }
    }
  }
  await recordAudit({ actorId: actor.userId, actorRole: actor.role as never, action: 'DEPOSIT_SETTINGS', entity: 'Setting', entityId: DEPOSIT_KEY, oldValue: before, newValue: next, ip });
  return next;
}

/** Paise a technician still has to pay before they may work (0 when the deposit is off or fully paid). */
export async function depositDue(technician: { id?: string; depositBalance: number }, cfg?: DepositConfig) {
  const c = cfg ?? (await depositConfig());
  if (!c.enabled) return 0;
  if (technician.id && (await isReviewDemoTechnician(technician.id))) return 0;
  return Math.max(0, c.amountRupees * 100 - technician.depositBalance);
}

/** Gate for going online / getting offers. */
export async function assertDepositPaid(technician: { id?: string; depositBalance: number }) {
  const due = await depositDue(technician);
  if (due > 0) throw AppError.forbidden(`Pay your ${formatINR(due)} security deposit to go online and get jobs.`, 'DEPOSIT_REQUIRED');
}

const toTxn = (t: { id: string; type: string; amount: number; balanceAfter: number; description: string; createdAt: Date }): DepositTransactionDto => ({
  id: t.id,
  type: t.type as DepositTransactionDto['type'],
  amount: t.amount,
  balanceAfter: t.balanceAfter,
  description: t.description,
  createdAt: t.createdAt.toISOString(),
});

export async function depositStatus(technicianId: string): Promise<DepositStatusDto> {
  const [cfg, tech, txns] = await Promise.all([
    depositConfig(),
    prisma.technician.findUniqueOrThrow({ where: { id: technicianId }, select: { id: true, depositBalance: true } }),
    prisma.depositTransaction.findMany({ where: { technicianId }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ]);
  return {
    enabled: cfg.enabled,
    required: cfg.amountRupees * 100,
    balance: tech.depositBalance,
    due: await depositDue(tech, cfg),
    onlinePayments: razorpayConfigured(),
    transactions: txns.map(toTxn),
  };
}

/** Every change to a deposit goes through here (idempotent by key). */
export async function postDeposit(
  tx: Tx,
  technicianId: string,
  e: { type: DepositTransactionDto['type']; amount: number; description: string; idempotencyKey: string; bookingId?: string | null; razorpayPaymentId?: string | null; createdById?: string | null },
) {
  const seen = await tx.depositTransaction.findUnique({ where: { idempotencyKey: e.idempotencyKey } });
  if (seen) return seen;
  const t = await tx.technician.update({ where: { id: technicianId }, data: { depositBalance: { increment: e.amount } }, select: { depositBalance: true } });
  return tx.depositTransaction.create({
    data: {
      technicianId,
      type: e.type,
      amount: e.amount,
      balanceAfter: t.depositBalance,
      description: e.description,
      bookingId: e.bookingId ?? null,
      razorpayPaymentId: e.razorpayPaymentId ?? null,
      idempotencyKey: e.idempotencyKey,
      createdById: e.createdById ?? null,
    },
  });
}

// ─── Paying online (Razorpay) ────────────────────────────────────────────

export async function createDepositOrder(userId: string): Promise<RazorpayOrderDto> {
  if (!razorpayConfigured()) throw new AppError(503, 'PAYMENTS_UNAVAILABLE', 'Online payment is not available right now. Please contact RapidFix.');
  const t = await prisma.technician.findUniqueOrThrow({ where: { userId }, include: { user: true } });
  const due = await depositDue(t);
  if (due <= 0) throw AppError.conflict('Your security deposit is already paid.', 'DEPOSIT_PAID');
  const order = await razorpay<{ id: string }>('POST', '/orders', {
    amount: due,
    currency: 'INR',
    receipt: `dep-${t.id.slice(0, 8)}-${Date.now().toString(36)}`,
    notes: { purpose: 'deposit', technicianId: t.id },
  });
  return {
    orderId: order.id,
    keyId: env.RAZORPAY_KEY_ID,
    amount: due,
    currency: 'INR',
    bookingCode: 'Security deposit',
    prefill: { name: t.user.name ?? '', contact: t.user.phone ?? '', email: t.user.email ?? '' },
  };
}

interface OrderPayment {
  id: string;
  amount: number;
  status: string;
}

/** Records the captured payments of a deposit order (safe to call repeatedly). */
async function recordDepositOrder(orderId: string, technicianId: string) {
  const order = await razorpay<{ id: string; notes?: { purpose?: string; technicianId?: string } }>('GET', `/orders/${encodeURIComponent(orderId)}`);
  if (order.notes?.purpose !== 'deposit' || order.notes.technicianId !== technicianId) throw AppError.notFound('Deposit payment not found', 'DEPOSIT_ORDER_NOT_FOUND');
  const { items } = await razorpay<{ items: OrderPayment[] }>('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
  let recorded = 0;
  for (let p of items) {
    if (p.status === 'authorized') p = await razorpay<OrderPayment>('POST', `/payments/${p.id}/capture`, { amount: p.amount, currency: 'INR' }).catch(() => p);
    if (p.status !== 'captured') continue;
    await postDeposit(prisma, technicianId, { type: 'PAYMENT', amount: p.amount, description: `Security deposit paid online (${p.id})`, idempotencyKey: `deposit:${p.id}`, razorpayPaymentId: p.id });
    recorded += p.amount;
  }
  return recorded;
}

export async function verifyDepositPayment(userId: string, p: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) {
  const t = await prisma.technician.findUniqueOrThrow({ where: { userId }, select: { id: true } });
  const expected = hmacSha256(env.RAZORPAY_KEY_SECRET, `${p.razorpay_order_id}|${p.razorpay_payment_id}`);
  if (!safeEqual(expected, p.razorpay_signature)) throw AppError.badRequest('Payment could not be verified.', 'PAYMENT_VERIFICATION_FAILED');
  await recordDepositOrder(p.razorpay_order_id, t.id);
  return depositStatus(t.id);
}

/** "I paid but it still says unpaid": ask Razorpay about the order directly. */
export async function syncDepositOrder(userId: string, orderId: string) {
  const t = await prisma.technician.findUniqueOrThrow({ where: { userId }, select: { id: true } });
  await recordDepositOrder(orderId, t.id).catch(() => 0);
  return depositStatus(t.id);
}

/** Razorpay webhook: a captured deposit payment (order notes say so). */
export async function depositFromWebhook(pay: { id: string; order_id: string; amount: number }) {
  const order = await razorpay<{ notes?: { purpose?: string; technicianId?: string } }>('GET', `/orders/${encodeURIComponent(pay.order_id)}`).catch(() => null);
  if (order?.notes?.purpose !== 'deposit' || !order.notes.technicianId) return false;
  await postDeposit(prisma, order.notes.technicianId, { type: 'PAYMENT', amount: pay.amount, description: `Security deposit paid online (${pay.id})`, idempotencyKey: `deposit:${pay.id}`, razorpayPaymentId: pay.id });
  return true;
}

// ─── Head office ─────────────────────────────────────────────────────────

/**
 * Deposit received in cash / bank transfer, returned to a technician who leaves, or deducted
 * by head office (e.g. a warranty repair settled outside the app). The technician sees every
 * entry in the app and is notified.
 */
export async function adminDepositEntry(
  actor: { userId: string; role: string },
  technicianId: string,
  input: { type: 'PAYMENT' | 'REFUND' | 'DEDUCTION'; amount: number; note: string },
  ip?: string,
) {
  const t = await prisma.technician.findUnique({ where: { id: technicianId }, select: { id: true, userId: true, depositBalance: true } });
  if (!t) throw AppError.notFound('Technician not found', 'TECHNICIAN_NOT_FOUND');
  if (input.type === 'DEDUCTION' && actor.role !== 'SUPER_ADMIN') throw AppError.forbidden('Only the super admin can deduct from a security deposit.', 'FORBIDDEN');
  if (input.type !== 'PAYMENT' && input.amount > t.depositBalance) throw AppError.badRequest(`Only ${formatINR(t.depositBalance)} is held for this technician.`, 'AMOUNT_TOO_LARGE');
  const signed = input.type === 'PAYMENT' ? input.amount : -input.amount;
  const description = { PAYMENT: `Deposit received: ${input.note}`, REFUND: `Deposit returned: ${input.note}`, DEDUCTION: `Deducted by RapidFix: ${input.note}` }[input.type];
  await postDeposit(prisma, technicianId, { type: input.type, amount: signed, description, idempotencyKey: `deposit-admin:${technicianId}:${Date.now()}`, createdById: actor.userId });
  const status = await depositStatus(technicianId);
  // Below the required amount: offline until they top up (going online checks it again).
  if (status.due > 0) await prisma.technician.update({ where: { id: technicianId }, data: { isOnline: false } });
  await prisma.notification.create({
    data: {
      userId: t.userId,
      type: input.type === 'DEDUCTION' ? 'DEPOSIT_DEDUCTED' : 'DEPOSIT_UPDATED',
      title: { PAYMENT: 'Security deposit received', REFUND: 'Security deposit returned', DEDUCTION: 'Deducted from your security deposit' }[input.type],
      body: `${formatINR(input.amount)} · ${input.note}. Deposit held now: ${formatINR(status.balance)}.${status.due > 0 ? ` Pay ${formatINR(status.due)} to go online again.` : ''}`,
      data: { path: '/technician/deposit' },
    },
  });
  await recordAudit({ actorId: actor.userId, actorRole: actor.role as never, action: `DEPOSIT_${input.type}`, entity: 'Technician', entityId: technicianId, newValue: input, ip });
  return status;
}
