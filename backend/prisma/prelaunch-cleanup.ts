/**
 * One-time pre-launch cleanup of test data on the LIVE database (26 Oct 2026).
 *
 *   npx tsx prisma/prelaunch-cleanup.ts            → dry run: prints what would change
 *   npx tsx prisma/prelaunch-cleanup.ts --apply    → backs up every table to a JSON file, then cleans up
 *
 * Removes every booking except the ones paid online (Razorpay, successful), with their payments,
 * chats, reviews, complaints and wallet entries; all notifications; the test reviews, wallets and job
 * counts of three technicians; and deletes two test customer accounts the same way the app's
 * "Delete account" does (personal data erased, paid bookings kept anonymised).
 * Keeps: real customers and technicians, security deposits, the App Review accounts, catalogue,
 * offers, towns, franchises and settings.
 *
 * Point DATABASE_URL at the database to clean (the backend .env is used otherwise).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prisma } from '../src/config/prisma';
import { deleteAccount } from '../src/services/account.service';

const APPLY = process.argv.includes('--apply');
/** Test technicians whose wallet, reviews and job counts go back to zero (accounts stay). */
const RESET_TECH_PHONES = ['+919505582333', '+918919391370', '+916303580820'];
/** Test customer accounts to delete. */
const DELETE_CUSTOMER_PHONES = ['+919363939199', '+919363439199'];

async function main() {
  const all = await prisma.booking.findMany({ select: { id: true, code: true, payment: { select: { method: true, status: true } } } });
  const keep = all.filter((b) => b.payment?.method === 'RAZORPAY' && b.payment.status === 'SUCCESS');
  const remove = all.filter((b) => !keep.includes(b));
  const removeIds = remove.map((b) => b.id);

  const techs = await prisma.technician.findMany({
    where: { user: { phone: { in: RESET_TECH_PHONES } } },
    select: { id: true, user: { select: { name: true, phone: true } }, wallet: { select: { id: true, balance: true } } },
  });
  const techIds = techs.map((t) => t.id);
  const walletIds = techs.flatMap((t) => (t.wallet ? [t.wallet.id] : []));
  const customers = await prisma.user.findMany({ where: { phone: { in: DELETE_CUSTOMER_PHONES }, role: 'CUSTOMER' }, select: { id: true, name: true, phone: true } });

  const counts = {
    bookingsRemoved: remove.length,
    bookingsKept: keep.map((b) => b.code).join(', '),
    payments: await prisma.payment.count({ where: { bookingId: { in: removeIds } } }),
    messages: await prisma.message.count({ where: { bookingId: { in: removeIds } } }),
    complaints: await prisma.complaint.count({ where: { bookingId: { in: removeIds } } }),
    reviews: await prisma.review.count({ where: { OR: [{ bookingId: { in: removeIds } }, { technicianId: { in: techIds } }] } }),
    walletTxns: await prisma.walletTransaction.count({ where: { OR: [{ bookingId: { in: removeIds } }, { walletId: { in: walletIds } }] } }),
    payouts: await prisma.payout.count({ where: { technicianId: { in: techIds } } }),
    couponUses: await prisma.couponUsage.count({ where: { bookingId: { in: removeIds } } }),
    notifications: await prisma.notification.count(),
  };
  console.log('Will remove:', JSON.stringify(counts, null, 2));
  console.log('Technicians reset:', techs.map((t) => `${t.user.name} (wallet ₹${(t.wallet?.balance ?? 0) / 100})`).join(', '));
  console.log('Customers deleted:', customers.map((c) => `${c.name ?? '—'} ${c.phone}`).join(', '));
  if (!APPLY) {
    console.log('\nDry run only. Re-run with --apply to back up and clean up.');
    return;
  }

  // ── Backup: every table to one private JSON file ──
  const tables = (await prisma.$queryRawUnsafe<{ t: string }[]>('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()')).map((r) => r.t);
  const backup: Record<string, unknown> = {};
  for (const t of tables) backup[t] = await prisma.$queryRawUnsafe(`SELECT * FROM \`${t}\``);
  const dir = path.join(os.homedir(), 'Desktop', 'RapidFix-backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rapidfix-live-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(backup, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)), { mode: 0o600 });
  console.log(`Backup written: ${file}`);

  await prisma.$transaction(
    async (tx) => {
      // Test bookings and what hangs off them (status history, items, chat… cascade with the booking).
      await tx.complaint.deleteMany({ where: { bookingId: { in: removeIds } } });
      await tx.walletTransaction.deleteMany({ where: { bookingId: { in: removeIds } } });
      await tx.couponUsage.deleteMany({ where: { bookingId: { in: removeIds } } });
      await tx.payment.deleteMany({ where: { bookingId: { in: removeIds } } });
      await tx.booking.updateMany({ where: { warrantyOfId: { in: removeIds } }, data: { warrantyOfId: null } });
      await tx.booking.deleteMany({ where: { id: { in: removeIds } } });

      // Test technicians: no reviews, earnings or job history.
      await tx.review.deleteMany({ where: { technicianId: { in: techIds } } });
      await tx.walletTransaction.deleteMany({ where: { walletId: { in: walletIds } } });
      await tx.payout.deleteMany({ where: { technicianId: { in: techIds } } });
      await tx.technicianWallet.updateMany({ where: { id: { in: walletIds } }, data: { balance: 0, totalEarned: 0, totalPaidOut: 0 } });
      await tx.technician.updateMany({ where: { id: { in: techIds } }, data: { ratingAvg: 0, ratingCount: 0, completedJobs: 0, activeJobCount: 0, isOnline: false } });

      // Pre-launch notifications (bells start empty) and stale sign-in codes.
      await tx.notification.deleteMany({});
      await tx.otpCode.deleteMany({});

      // Offer usage counts match what's left.
      for (const c of await tx.coupon.findMany({ select: { id: true } })) {
        await tx.coupon.update({ where: { id: c.id }, data: { usedCount: await tx.couponUsage.count({ where: { couponId: c.id } }) } });
      }
    },
    { timeout: 120_000 },
  );

  // Same as the app's "Delete account": personal data erased, sign-in blocked, paid bookings kept anonymised.
  for (const c of customers) await deleteAccount(c.id);

  const after = {
    users: await prisma.user.count(),
    customers: await prisma.customer.count(),
    technicians: await prisma.technician.count(),
    bookings: await prisma.booking.count(),
    payments: await prisma.payment.count(),
    reviews: await prisma.review.count(),
    notifications: await prisma.notification.count(),
  };
  console.log('Done. Rows now:', JSON.stringify(after));
}

main()
  .catch((err) => {
    console.error('FAILED:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
