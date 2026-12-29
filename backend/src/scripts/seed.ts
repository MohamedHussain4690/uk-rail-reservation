import { connectDb, mongoose } from '../db';
import { User } from '../models/User';
import { Booking } from '../models/Booking';
import { SeatReservation } from '../models/SeatReservation';
import { Station, STATION_SEED } from '../models/Station';
import { Session } from '../models/Session';
import { hashPassword } from '../auth/password';
import { shortCoach } from '../lib/catering';
import { addDaysIso, ukTodayIso } from '../lib/time';

export const DEMO_EMAIL = 'arthur.pendelton@gmail.com';
export const DEMO_PASSWORD = 'railway2026';

/**
 * Reconcile SeatReservation lock rows with confirmed bookings:
 * - removes any orphan locks whose booking is missing or cancelled (crash window cleanup)
 * - backfills missing locks for confirmed bookings
 */
async function syncSeatReservations(): Promise<void> {
  const confirmed = await Booking.find({ status: 'CONFIRMED' }).select(
    '_id originCode destinationCode date time passengers'
  );

  const confirmedIds = confirmed.map((booking) => booking._id);
  const removed = await SeatReservation.deleteMany(
    confirmedIds.length > 0 ? { bookingId: { $nin: confirmedIds } } : {}
  );
  if (removed.deletedCount && removed.deletedCount > 0) {
    console.log(`Removed ${removed.deletedCount} orphan seat reservation lock(s).`);
  }

  for (const booking of confirmed) {
    for (const passenger of booking.passengers ?? []) {
      const coach = shortCoach(passenger.coach).toUpperCase();
      const seat = passenger.seat.trim().toUpperCase();
      if (!coach || !seat || coach === 'UNASSIGNED' || seat === 'UNASSIGNED') continue;

      await SeatReservation.updateOne(
        {
          originCode: booking.originCode.toUpperCase(),
          destinationCode: booking.destinationCode.toUpperCase(),
          date: booking.date,
          time: booking.time,
          coach,
          seat,
        },
        { $setOnInsert: { bookingId: booking._id } },
        { upsert: true }
      ).catch(() => {
        // Ignore duplicate lock rows from legacy data.
      });
    }
  }
}

/**
 * Bootstrap stations and demo account.
 * When force=false (default on server startup), it only creates the demo user
 * if they do not exist yet, preserving any live changes.
 */
export async function seedDemoData(force = false): Promise<void> {
  for (const station of STATION_SEED) {
    await Station.updateOne({ code: station.code }, { $set: station }, { upsert: true });
  }

  const existing = await User.findOne({ email: DEMO_EMAIL });

  if (existing && !force) {
    await syncSeatReservations();
    return;
  }

  if (existing && force) {
    const oldBookings = await Booking.find({ userId: existing._id }).select('_id');
    const oldIds = oldBookings.map((b) => b._id);
    if (oldIds.length > 0) {
      await SeatReservation.deleteMany({ bookingId: { $in: oldIds } });
    }
    await Session.deleteMany({ userId: existing._id });
    await Booking.deleteMany({ userId: existing._id });
    await User.deleteOne({ _id: existing._id });
    console.log('Removed previous demo passenger.');
  }

  const today = ukTodayIso();
  const upcomingDate1 = addDaysIso(today, 3);
  const upcomingDate2 = addDaysIso(today, 7);

  const user = await User.create({
    email: DEMO_EMAIL,
    name: 'Arthur Pendelton',
    phone: '+91 98765 43210',
    passwordHash: await hashPassword(DEMO_PASSWORD),
    railcard: {
      type: '16-25',
      number: 'RC-8849-2026-UK',
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      discountPercent: 34,
    },
    seatPreference: 'Window Seat (Forward)',
  });

  console.log(`Demo passenger ready: ${user.email} / ${DEMO_PASSWORD}`);

  await Booking.create([
    {
      userId: user._id,
      pnr: 'UKR-9042-1182',
      origin: 'London Euston',
      originCode: 'EUS',
      destination: 'Manchester Piccadilly',
      destinationCode: 'MAN',
      date: upcomingDate1,
      time: '08:30',
      fareType: 'Advance',
      fareName: 'Advance Single',
      unitPrice: 36.47,
      price: 36.47,
      passengers: [
        { name: 'Arthur Pendelton', coach: 'Coach B (Luggage & Standard)', seat: '14A' },
      ],
      status: 'CONFIRMED',
    },
    {
      userId: user._id,
      pnr: 'UKR-4912-3310',
      origin: "London King's Cross",
      originCode: 'KGX',
      destination: 'Edinburgh Waverley',
      destinationCode: 'EDB',
      date: upcomingDate2,
      time: '09:45',
      fareType: 'Off-Peak',
      fareName: 'Off-Peak Single',
      unitPrice: 82.9,
      price: 165.8,
      passengers: [
        { name: 'Arthur Pendelton', coach: 'Coach A (Quiet Zone)', seat: '2A' },
        { name: 'Eleanor Pendelton', coach: 'Coach A (Quiet Zone)', seat: '2B' },
      ],
      status: 'CONFIRMED',
    },
  ]);

  await syncSeatReservations();
  console.log(`Demo bookings seeded for ${user.email} (${upcomingDate1}, ${upcomingDate2})`);
}

async function runStandaloneSeed() {
  await connectDb();
  await seedDemoData(true);
  console.log('Standalone seed complete.');
  await mongoose.disconnect();
}

// Run standalone if executed directly
if (process.argv[1]?.includes('seed')) {
  runStandaloneSeed().catch(async (err) => {
    console.error('Seed failed:', err);
    await mongoose.disconnect();
    process.exit(1);
  });
}
