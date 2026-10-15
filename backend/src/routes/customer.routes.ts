import { Router, type Request } from 'express';
import { z } from 'zod';
import { Role, TIME_SLOTS, type AddressDto, type CustomerProfileDto } from '@fixora/shared-types';
import { addressSchema, customerOnboardingSchema, dateOfBirthSchema } from '@fixora/shared-utils';
import { getMe } from '../services/auth.service';
import { geocodeAddress } from '../services/geo.service';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { authenticate, authOf, authorize } from '../middleware/auth';
import { validate } from '../middleware/validate';
import * as bookings from '../services/booking.service';
import * as payments from '../services/payment.service';
import * as work from '../services/work.service';
import { raiseWarrantyClaim } from '../services/warranty.service';
import { isOwnUploadPath } from '../services/storage.service';
import { AppError } from '../utils/AppError';
import { ok, paginationMeta } from '../utils/response';

/**
 * Everything here is keyed by the caller's own customer id, so a customer can
 * never read or change another customer's data — other ids are "not found".
 */
export const customerRouter = Router();
customerRouter.use(authenticate(), authorize(Role.CUSTOMER));

async function customerOf(req: Request) {
  const { userId } = authOf(req);
  const customer = await prisma.customer.findUnique({ where: { userId }, select: { id: true } });
  if (!customer) throw AppError.forbidden('Customer profile not found', 'CUSTOMER_PROFILE_MISSING');
  return { userId, customerId: customer.id };
}

// ─── Profile ─────────────────────────────────────────────────────────────

async function loadProfile(userId: string): Promise<CustomerProfileDto> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { customer: true } });
  return {
    id: u.id,
    name: u.name,
    phone: u.phone ?? '',
    email: u.email,
    avatarUrl: u.avatarUrl,
    dateOfBirth: u.dateOfBirth ? u.dateOfBirth.toISOString().slice(0, 10) : null,
    city: u.customer?.city ?? null,
    language: u.customer?.language ?? 'en',
    notificationsEnabled: u.customer?.notificationsEnabled ?? true,
    marketingOptIn: u.customer?.marketingOptIn ?? true,
    referralCode: u.customer?.referralCode ?? '',
    createdAt: u.createdAt.toISOString(),
  };
}

customerRouter.get('/profile', async (req, res) => {
  ok(res, await loadProfile(authOf(req).userId));
});

const updateProfileSchema = z.object({
  name: z.string().trim().min(2, 'Enter your name').max(120),
  email: z.email('Enter a valid email').trim().toLowerCase(),
  dateOfBirth: dateOfBirthSchema(13).optional(),
  city: z.string().trim().max(120).optional().transform((v) => v || null),
  language: z.enum(['en', 'te', 'hi']).optional(),
  notificationsEnabled: z.boolean().optional(),
  marketingOptIn: z.boolean().optional(),
  avatarUrl: z
    .string()
    .nullable()
    .optional()
    .refine((v) => v == null || isOwnUploadPath(v), 'Invalid photo'),
});

customerRouter.put('/profile', validate(updateProfileSchema), async (req, res) => {
  const { userId } = authOf(req);
  const b = req.body as z.infer<typeof updateProfileSchema>;
  await assertEmailFree(b.email, userId);
  await prisma.user.update({
    where: { id: userId },
    data: {
      name: b.name,
      email: b.email,
      ...(b.dateOfBirth && { dateOfBirth: new Date(`${b.dateOfBirth}T00:00:00Z`) }),
      ...(b.avatarUrl !== undefined && { avatarUrl: b.avatarUrl }),
      customer: {
        update: {
          city: b.city,
          ...(b.language && { language: b.language }),
          ...(b.notificationsEnabled !== undefined && { notificationsEnabled: b.notificationsEnabled }),
          ...(b.marketingOptIn !== undefined && { marketingOptIn: b.marketingOptIn }),
        },
      },
    },
  });
  ok(res, await loadProfile(userId));
});

/** Typed addresses without a GPS pin get map coordinates (dispatch distance, live tracking). */
async function withCoordinates<T extends { latitude?: number | null; longitude?: number | null; area: string; villageTown: string; district: string; state: string; pincode: string }>(a: T): Promise<T> {
  if ((a.latitude != null && a.longitude != null) || env.NODE_ENV === 'test') return a;
  const point = await geocodeAddress(a).catch(() => null);
  return point ? { ...a, ...point } : a;
}

async function assertEmailFree(email: string, userId: string) {
  const other = await prisma.user.findFirst({ where: { email, NOT: { id: userId } }, select: { id: true } });
  if (other) throw AppError.conflict('This email is already used by another account.', 'EMAIL_TAKEN');
}

/**
 * Finishing sign-up after the first OTP: name, email, date of birth and the
 * first service address, saved together. Returns the refreshed signed-in user.
 */
const onboardingSchema = customerOnboardingSchema.extend({ address: addressSchema.optional() });

customerRouter.post('/onboarding', validate(onboardingSchema), async (req, res) => {
  const { userId, customerId } = await customerOf(req);
  const b = req.body as z.infer<typeof onboardingSchema>;
  await assertEmailFree(b.email, userId);
  if (b.address) b.address = await withCoordinates(b.address);
  const hasAddress = (await prisma.address.count({ where: { customerId, deletedAt: null } })) > 0;
  if (!hasAddress && !b.address) throw AppError.badRequest('Add your address to continue', 'ADDRESS_REQUIRED');
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { name: b.name, email: b.email, dateOfBirth: new Date(`${b.dateOfBirth}T00:00:00Z`) },
    });
    if (b.address) {
      await tx.address.updateMany({ where: { customerId }, data: { isDefault: false } });
      await tx.address.create({ data: { ...b.address, customerId, isDefault: true } });
    }
    if (b.address?.villageTown) await tx.customer.update({ where: { id: customerId }, data: { city: b.address.villageTown } });
  });
  ok(res, await getMe(userId));
});

// ─── Bookings ────────────────────────────────────────────────────────────

customerRouter.get('/bookings/stats', async (req, res) => {
  ok(res, await bookings.customerStats((await customerOf(req)).customerId));
});

const listQuery = z.object({
  tab: z.enum(['all', 'upcoming', 'active', 'completed', 'cancelled']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

customerRouter.get('/bookings', validate(listQuery, 'query'), async (req, res) => {
  const q = res.locals.query as z.infer<typeof listQuery>;
  const { items, total } = await bookings.listCustomerBookings((await customerOf(req)).customerId, q.tab, q.page, q.pageSize);
  ok(res, items, 200, paginationMeta(q.page, q.pageSize, total));
});

const slotIds = TIME_SLOTS.map((s) => s.id) as [string, ...string[]];
const scheduleSchema = z.object({
  scheduleType: z.enum(['NOW', 'SCHEDULED']),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  timeSlot: z.enum(slotIds).optional(),
});

const createSchema = scheduleSchema
  .extend({
    serviceId: z.uuid(),
    description: z.string().trim().max(500).default(''),
    photos: z.array(z.string()).max(5).default([]),
    videoUrl: z.string().nullable().optional(),
    addressId: z.uuid().optional(),
    address: addressSchema.optional(),
    saveAddress: z.boolean().default(true),
    couponCode: z.string().trim().max(32).optional(),
    paymentMethod: z.enum(['CASH', 'UPI', 'RAZORPAY']).default('CASH'),
    /** Mandatory: RapidFix is only a platform; the customer looks after their own belongings during the visit. */
    acceptedTerms: z.literal(true, { error: 'Please accept the booking terms to continue' }),
  })
  .refine((b) => !!b.addressId !== !!b.address, { message: 'Choose a saved address or add a new one', path: ['address'] })
  .refine((b) => b.scheduleType === 'NOW' || (b.date && b.timeSlot), { message: 'Choose a date and time slot', path: ['timeSlot'] });

customerRouter.post('/bookings', validate(createSchema), async (req, res) => {
  const { customerId, userId } = await customerOf(req);
  ok(res, await bookings.createBooking(customerId, userId, req.body), 201);
});

customerRouter.get('/bookings/:id', async (req, res) => {
  ok(res, await bookings.getCustomerBooking((await customerOf(req)).customerId, String(req.params.id)));
});

customerRouter.post(
  '/bookings/:id/cancel',
  validate(z.object({ reason: z.string().trim().max(300).optional() })),
  async (req, res) => {
    const { customerId, userId } = await customerOf(req);
    ok(res, await bookings.cancelCustomerBooking(customerId, userId, String(req.params.id), req.body.reason));
  },
);

/** 10-day service warranty: the problem is back → a free repair by the same technician. */
customerRouter.post(
  '/bookings/:id/warranty',
  validate(
    z.object({
      description: z.string().trim().min(3).max(500),
      photos: z.array(z.string().max(512).refine(isOwnUploadPath, 'Invalid photo')).max(5).default([]),
    }),
  ),
  async (req, res) => {
    const { customerId, userId } = await customerOf(req);
    const id = await raiseWarrantyClaim(userId, String(req.params.id), req.body);
    ok(res, await bookings.getCustomerBooking(customerId, id), 201);
  },
);

customerRouter.post('/bookings/:id/reschedule', validate(scheduleSchema), async (req, res) => {
  const { customerId, userId } = await customerOf(req);
  ok(res, await bookings.rescheduleCustomerBooking(customerId, userId, String(req.params.id), req.body));
});

// ─── Payment, extra work, review ─────────────────────────────────────────

/** Chose "pay online" at booking but would rather pay after the service. */
customerRouter.post('/bookings/:id/payment/pay-later', async (req, res) => {
  const { customerId, userId } = await customerOf(req);
  await payments.switchToPayAfterService(customerId, userId, String(req.params.id));
  ok(res, await bookings.getCustomerBooking(customerId, String(req.params.id)));
});

/** Back from PhonePe / GPay / card: check with Razorpay right away and confirm. */
customerRouter.post('/bookings/:id/payment/sync', async (req, res) => {
  const { customerId } = await customerOf(req);
  await payments.syncCustomerPayment(customerId, String(req.params.id));
  ok(res, await bookings.getCustomerBooking(customerId, String(req.params.id)));
});

/** Mandatory before paying: RapidFix is only a platform; the customer is responsible for their belongings. */
const payAgreement = z.object({ acceptedTerms: z.literal(true, { error: 'Please tick the agreement before making the payment' }) });

customerRouter.post('/bookings/:id/payment/upi-link', validate(payAgreement), async (req, res) => {
  const link = await payments.createCustomerPayLink((await customerOf(req)).customerId, String(req.params.id));
  await bookings.recordAgreement(String(req.params.id));
  ok(res, link);
});

customerRouter.post('/bookings/:id/payment/razorpay-order', validate(payAgreement), async (req, res) => {
  const order = await payments.createRazorpayOrder((await customerOf(req)).customerId, String(req.params.id));
  await bookings.recordAgreement(String(req.params.id));
  ok(res, order);
});

customerRouter.post(
  '/bookings/:id/payment/razorpay-verify',
  validate(z.object({ razorpay_order_id: z.string().min(5).max(64), razorpay_payment_id: z.string().min(5).max(64), razorpay_signature: z.string().min(10).max(256) })),
  async (req, res) => {
    const { customerId } = await customerOf(req);
    await payments.verifyRazorpayCheckout(customerId, String(req.params.id), req.body);
    ok(res, await bookings.getCustomerBooking(customerId, String(req.params.id)));
  },
);

customerRouter.post('/bookings/:id/additional-charges/:chargeId/:decision', async (req, res) => {
  const decision = String(req.params.decision);
  if (decision !== 'approve' && decision !== 'reject') throw AppError.notFound();
  const { customerId, userId } = await customerOf(req);
  await work.respondAdditionalCharge(customerId, userId, String(req.params.id), String(req.params.chargeId), decision === 'approve');
  ok(res, await bookings.getCustomerBooking(customerId, String(req.params.id)));
});

customerRouter.post(
  '/bookings/:id/review',
  validate(z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional() })),
  async (req, res) => {
    const { customerId } = await customerOf(req);
    await work.submitReview(customerId, String(req.params.id), req.body);
    ok(res, await bookings.getCustomerBooking(customerId, String(req.params.id)), 201);
  },
);

// ─── Addresses ───────────────────────────────────────────────────────────

const toAddress = (a: Omit<AddressDto, 'label'> & { label: AddressDto['label'] }): AddressDto => ({
  id: a.id,
  label: a.label,
  houseNo: a.houseNo,
  street: a.street,
  area: a.area,
  villageTown: a.villageTown,
  district: a.district,
  state: a.state,
  pincode: a.pincode,
  landmark: a.landmark,
  latitude: a.latitude,
  longitude: a.longitude,
  isDefault: a.isDefault,
});

customerRouter.get('/addresses', async (req, res) => {
  const { customerId } = await customerOf(req);
  const rows = await prisma.address.findMany({
    where: { customerId, deletedAt: null },
    orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
  });
  ok(res, rows.map(toAddress));
});

customerRouter.post('/addresses', validate(addressSchema), async (req, res) => {
  const { customerId } = await customerOf(req);
  const count = await prisma.address.count({ where: { customerId, deletedAt: null } });
  if (count >= 10) throw AppError.badRequest('You can save up to 10 addresses', 'ADDRESS_LIMIT');
  const isDefault = req.body.isDefault || count === 0;
  const body = await withCoordinates(req.body as z.infer<typeof addressSchema>);
  const row = await prisma.$transaction(async (tx) => {
    if (isDefault) await tx.address.updateMany({ where: { customerId }, data: { isDefault: false } });
    return tx.address.create({ data: { ...body, customerId, isDefault } });
  });
  ok(res, toAddress(row), 201);
});

customerRouter.put('/addresses/:id', validate(addressSchema), async (req, res) => {
  const { customerId } = await customerOf(req);
  const id = String(req.params.id);
  const body = await withCoordinates(req.body as z.infer<typeof addressSchema>);
  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.address.findFirst({ where: { id, customerId, deletedAt: null } });
    if (!existing) throw AppError.notFound('Address not found', 'ADDRESS_NOT_FOUND');
    if (body.isDefault) await tx.address.updateMany({ where: { customerId }, data: { isDefault: false } });
    return tx.address.update({ where: { id }, data: body });
  });
  ok(res, toAddress(row));
});

customerRouter.delete('/addresses/:id', async (req, res) => {
  const { customerId } = await customerOf(req);
  // Soft delete: past bookings keep pointing at the row (they also store a snapshot).
  const { count } = await prisma.address.updateMany({
    where: { id: String(req.params.id), customerId, deletedAt: null },
    data: { deletedAt: new Date(), isDefault: false },
  });
  if (count === 0) throw AppError.notFound('Address not found', 'ADDRESS_NOT_FOUND');
  ok(res, { deleted: true });
});
