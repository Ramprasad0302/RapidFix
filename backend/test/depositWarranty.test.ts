import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/config/prisma';
import { dispatchBooking } from '../src/services/assignment.service';
import { clearSettingsCache } from '../src/services/settings.service';
import { signAccessToken } from '../src/services/token.service';
import { reassignOverdueWarranty } from '../src/services/warranty.service';
import { API, bearer, createStaff, fakeUpload, jobAction, otpLogin, request, resetDb, sampleAddress, seedCatalog } from './helpers';

/** Security deposit, 10-day warranty, start code and completion photos. */

let serviceId: string;
let categoryId: string;
let customer: { token: string };
let superAdmin: { token: string };
type T = { userId: string; techId: string; token: string };
let ravi: T;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sign = (s: string) => createHmac('sha256', 'test_key_secret_123').update(s).digest('hex');

async function makeTech(phone: string, name: string, lat: number): Promise<T> {
  const u = await prisma.user.create({
    data: {
      role: 'TECHNICIAN',
      phone,
      name,
      technician: {
        create: {
          languages: [],
          villageTown: 'Tanuku',
          district: 'West Godavari',
          state: 'Andhra Pradesh',
          pincode: '534211',
          verificationStatus: 'VERIFIED',
          isOnline: true,
          lastLatitude: lat,
          lastLongitude: 81.6818,
          lastLocationAt: new Date(),
          skills: { create: { categoryId } },
          wallet: { create: {} },
        },
      },
    },
    include: { technician: true },
  });
  return { userId: u.id, techId: u.technician!.id, token: signAccessToken(u.id, 'TECHNICIAN').token };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDb();
  clearSettingsCache();
  const c = await seedCatalog();
  serviceId = c.service.id;
  categoryId = c.category.id;
  customer = await otpLogin('9000000001');
  superAdmin = await createStaff('SUPER_ADMIN');
  ravi = await makeTech('+919000000101', 'Ravi', 16.765);
});
afterAll(() => prisma.$disconnect());

const book = () =>
  request().post(`${API}/customer/bookings`).set(bearer(customer.token)).send({ acceptedTerms: true, serviceId, scheduleType: 'NOW', address: sampleAddress, paymentMethod: 'CASH' }).expect(201).then((r) => r.body.data.id as string);
const booking = (id: string) => request().get(`${API}/customer/bookings/${id}`).set(bearer(customer.token)).expect(200).then((r) => r.body.data);
const deposit = (body: { enabled?: boolean; amountRupees?: number }) => request().put(`${API}/admin/deposit`).set(bearer(superAdmin.token)).send(body).expect(200);

/** Booked, done and paid in cash by `t`. */
async function finishedJob(t: T) {
  const id = await book();
  expect(await dispatchBooking(id)).toBe('offered');
  for (const a of ['accept', 'en-route', 'arrived', 'start', 'complete']) await jobAction(id, a, t.token).expect(200);
  await request().post(`${API}/technician/jobs/${id}/collect-payment`).set(bearer(t.token)).send({ method: 'CASH' }).expect(200);
  return id;
}

describe('start code', () => {
  it('needs the 4-digit code the customer gets, and locks after 5 wrong tries', async () => {
    const id = await book();
    await dispatchBooking(id);
    for (const a of ['accept', 'en-route', 'arrived']) await jobAction(id, a, ravi.token).expect(200);
    const start = (code?: string) => request().post(`${API}/technician/jobs/${id}/start`).set(bearer(ravi.token)).send(code ? { code } : {});

    expect((await start().expect(400)).body.code).toBe('START_CODE_REQUIRED');
    const sent = await request().post(`${API}/technician/jobs/${id}/start-code`).set(bearer(ravi.token)).send({}).expect(200);
    expect(sent.body.data.startCodeSent).toBe(true);
    const code = (await booking(id)).startCode as string;
    expect(code).toMatch(/^\d{4}$/);
    expect(await prisma.notification.count({ where: { type: 'START_CODE' } })).toBe(1);

    const wrong = code === '0000' ? '1111' : '0000';
    for (let i = 0; i < 4; i++) expect((await start(wrong).expect(400)).body.code).toBe('START_CODE_WRONG');
    expect((await start(wrong).expect(400)).body.code).toBe('START_CODE_LOCKED');
    expect((await start(code).expect(400)).body.code).toBe('START_CODE_REQUIRED'); // old code is gone

    await request().post(`${API}/technician/jobs/${id}/start-code`).set(bearer(ravi.token)).send({}).expect(200);
    const fresh = (await booking(id)).startCode as string;
    expect((await start(fresh).expect(200)).body.data.status).toBe('SERVICE_STARTED');
    expect((await booking(id)).startCode).toBeNull();
  });
});

describe('completion photos', () => {
  it('are required to complete, and shown to the customer and the admin', async () => {
    const id = await book();
    await dispatchBooking(id);
    for (const a of ['accept', 'en-route', 'arrived', 'start']) await jobAction(id, a, ravi.token).expect(200);
    const done = (photos?: string[]) => request().post(`${API}/technician/jobs/${id}/complete`).set(bearer(ravi.token)).send(photos ? { photos } : {});
    expect((await done().expect(400)).body.code).toBe('COMPLETION_PHOTO_REQUIRED');
    expect((await done(['https://evil.example/x.jpg']).expect(400)).body.code).toBe('INVALID_PHOTO');
    await done([fakeUpload(1), fakeUpload(2)]).expect(200);
    expect((await booking(id)).completionPhotos).toEqual([fakeUpload(1), fakeUpload(2)]);
    const admin = await request().get(`${API}/admin/bookings/${id}`).set(bearer(superAdmin.token)).expect(200);
    expect(admin.body.data.completionPhotos).toHaveLength(2);
  });
});

describe('security deposit', () => {
  it('when switched on, unpaid technicians go offline and get no jobs until they pay', async () => {
    await deposit({ enabled: true });
    expect((await prisma.technician.findUniqueOrThrow({ where: { id: ravi.techId } })).isOnline).toBe(false);
    expect(await prisma.notification.count({ where: { userId: ravi.userId, type: 'DEPOSIT_REQUIRED' } })).toBe(1);

    const online = () => request().post(`${API}/technician/online`).set(bearer(ravi.token)).send({});
    expect((await online().expect(403)).body.code).toBe('DEPOSIT_REQUIRED');
    const profile = await request().get(`${API}/technician/profile`).set(bearer(ravi.token)).expect(200);
    expect(profile.body.data.depositDue).toBe(300_000);

    // Even if marked online some other way, dispatch skips them.
    await prisma.technician.update({ where: { id: ravi.techId }, data: { isOnline: true } });
    const id = await book();
    expect(await dispatchBooking(id)).toBe('no_candidates');

    // Paid in cash at the office.
    const s = await request().post(`${API}/admin/technicians/${ravi.techId}/deposit`).set(bearer(superAdmin.token)).send({ type: 'PAYMENT', amount: 300_000, note: 'Cash at Tanuku office' }).expect(200);
    expect(s.body.data).toMatchObject({ balance: 300_000, due: 0 });
    await online().expect(200);
    expect(await dispatchBooking(id)).toBe('offered');

    // Switched off: nobody needs it.
    await deposit({ enabled: false });
    expect((await request().get(`${API}/technician/deposit`).set(bearer(ravi.token)).expect(200)).body.data).toMatchObject({ enabled: false, due: 0 });
  });

  it('can be paid online (Razorpay)', async () => {
    await deposit({ enabled: true, amountRupees: 3000 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname.replace('/v1', '');
      const method = init?.method ?? 'GET';
      if (method === 'POST' && path === '/orders') return json({ id: 'order_DEP1' });
      if (path === '/orders/order_DEP1') return json({ id: 'order_DEP1', notes: { purpose: 'deposit', technicianId: ravi.techId } });
      if (path === '/orders/order_DEP1/payments') return json({ items: [{ id: 'pay_DEP1', amount: 300_000, status: 'captured' }] });
      return json({ error: { description: 'unmocked' } }, 404);
    });
    const order = await request().post(`${API}/technician/deposit/order`).set(bearer(ravi.token)).send({}).expect(200);
    expect(order.body.data.amount).toBe(300_000);
    const v = await request()
      .post(`${API}/technician/deposit/verify`)
      .set(bearer(ravi.token))
      .send({ razorpay_order_id: 'order_DEP1', razorpay_payment_id: 'pay_DEP1', razorpay_signature: sign('order_DEP1|pay_DEP1') })
      .expect(200);
    expect(v.body.data).toMatchObject({ balance: 300_000, due: 0 });
    // Verifying twice doesn't count it twice.
    await request().post(`${API}/technician/deposit/sync`).set(bearer(ravi.token)).send({ orderId: 'order_DEP1' }).expect(200);
    expect((await prisma.technician.findUniqueOrThrow({ where: { id: ravi.techId } })).depositBalance).toBe(300_000);
  });

  it('only settings staff can switch it', async () => {
    const ops = await createStaff('OPERATIONS');
    await request().put(`${API}/admin/deposit`).set(bearer(ops.token)).send({ enabled: true }).expect(403);
  });
});

describe('10-day warranty', () => {
  it('goes to the same technician first; if not done in time, another technician is paid from their deposit', async () => {
    const parentId = await finishedJob(ravi);
    const parent = await prisma.booking.findUniqueOrThrow({ where: { id: parentId } });
    expect(parent.status).toBe('PAYMENT_COMPLETED');
    expect((await booking(parentId)).warrantyUntil).not.toBeNull();
    await prisma.technician.update({ where: { id: ravi.techId }, data: { depositBalance: 300_000 } });
    // A closer technician joins — the warranty still goes to Ravi.
    const kiran = await makeTech('+919000000102', 'Kiran', 16.7547);

    const claim = await request().post(`${API}/customer/bookings/${parentId}/warranty`).set(bearer(customer.token)).send({ description: 'AC not cooling again' }).expect(201);
    const id = claim.body.data.id as string;
    expect(claim.body.data).toMatchObject({ totalAmount: 0, warranty: { originalBookingId: parentId, reassigned: false } });
    expect((await booking(parentId)).warrantyClaimId).toBe(id);
    expect((await request().post(`${API}/customer/bookings/${parentId}/warranty`).set(bearer(customer.token)).send({ description: 'again' }).expect(409)).body.code).toBe('WARRANTY_OPEN');

    expect(await dispatchBooking(id)).toBe('offered');
    expect((await prisma.booking.findUniqueOrThrow({ where: { id } })).technicianId).toBe(ravi.techId);
    const offer = await prisma.bookingAssignment.findFirstOrThrow({ where: { bookingId: id } });
    expect(offer.expiresAt.getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
    await jobAction(id, 'accept', ravi.token).expect(200);

    // 24 hours pass without the repair.
    await prisma.booking.update({ where: { id }, data: { warrantyDeadline: new Date(Date.now() - 1000) } });
    expect(await reassignOverdueWarranty()).toBe(1);
    const moved = await prisma.booking.findUniqueOrThrow({ where: { id } });
    expect(moved).toMatchObject({ warrantyReassigned: true, technicianId: kiran.techId, status: 'TECHNICIAN_ASSIGNED' });
    await request().get(`${API}/technician/jobs/${id}`).set(bearer(ravi.token)).expect(404);

    for (const a of ['accept', 'en-route', 'arrived', 'start', 'complete']) await jobAction(id, a, kiran.token).expect(200);
    const done = await prisma.booking.findUniqueOrThrow({ where: { id } });
    const earned = parent.technicianEarning!;
    expect(done).toMatchObject({ status: 'PAYMENT_COMPLETED', warrantyPenalty: earned, technicianEarning: earned });
    expect((await prisma.technician.findUniqueOrThrow({ where: { id: ravi.techId } })).depositBalance).toBe(300_000 - earned);
    expect((await prisma.technicianWallet.findUniqueOrThrow({ where: { technicianId: kiran.techId } })).balance).toBe(earned);
    expect(await prisma.depositTransaction.count({ where: { technicianId: ravi.techId, type: 'DEDUCTION' } })).toBe(1);
  });

  it('a repair by the original technician is free and nothing is deducted', async () => {
    const parentId = await finishedJob(ravi);
    const claim = await request().post(`${API}/customer/bookings/${parentId}/warranty`).set(bearer(customer.token)).send({ description: 'Leaking again' }).expect(201);
    const id = claim.body.data.id as string;
    await dispatchBooking(id);
    for (const a of ['accept', 'en-route', 'arrived', 'start', 'complete']) await jobAction(id, a, ravi.token).expect(200);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'PAYMENT_COMPLETED', warrantyPenalty: null, technicianEarning: 0 });
    expect(await prisma.depositTransaction.count()).toBe(0);
  });

  it('declining your own warranty repair hands it to someone else', async () => {
    const parentId = await finishedJob(ravi);
    const kiran = await makeTech('+919000000102', 'Kiran', 16.7547);
    const id = (await request().post(`${API}/customer/bookings/${parentId}/warranty`).set(bearer(customer.token)).send({ description: 'Noise' }).expect(201)).body.data.id;
    await dispatchBooking(id);
    await jobAction(id, 'reject', ravi.token).expect(200);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ warrantyReassigned: true, technicianId: kiran.techId });
  });

  it('is only available for 10 days after the job', async () => {
    const parentId = await finishedJob(ravi);
    await prisma.booking.update({ where: { id: parentId }, data: { completedAt: new Date(Date.now() - 11 * 86_400_000) } });
    expect((await booking(parentId)).warrantyUntil).toBeNull();
    expect((await request().post(`${API}/customer/bookings/${parentId}/warranty`).set(bearer(customer.token)).send({ description: 'Broken' }).expect(409)).body.code).toBe('WARRANTY_EXPIRED');
  });
});
