import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import {
  Booking,
  IBookingPassenger,
  cateringOrdersTotal,
  hasVanished,
  toPublicBooking,
} from '../models/Booking';
import { SeatReservation } from '../models/SeatReservation';
import { Station } from '../models/Station';
import { requireAuth } from '../auth/session';
import {
  MAX_ADVANCE_DAYS,
  MAX_PASSENGERS,
  OFF_PEAK_START_TIME,
  effectiveRailcardDiscount,
  findFare,
  quoteFare,
} from '../lib/fares';
import {
  MAX_MILESTONE_LENGTH,
  PreparedOrder,
  prepareMultiPassengerOrders,
  shortCoach,
  withOrderIds,
} from '../lib/catering';
import {
  addDaysIso,
  isDepartureInPast,
  isValidClockTime,
  isValidIsoDate,
  ukTodayIso,
} from '../lib/time';

const router = Router();

const REQUIRED_FIELDS = [
  'origin',
  'originCode',
  'destination',
  'destinationCode',
  'date',
  'time',
  'fareType',
] as const;

/** Generate a PNR that is not already present in the collection. */
async function generateUniquePnr(): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const pnr =
      'UKR-' +
      Math.floor(1000 + Math.random() * 9000) +
      '-' +
      Math.floor(1000 + Math.random() * 9000);

    const clash = await Booking.exists({ pnr });
    if (!clash) return pnr;
  }
  // Fall back to a time-based reference if the random space is exhausted.
  return `UKR-${Date.now().toString().slice(-4)}-${Math.floor(1000 + Math.random() * 9000)}`;
}

/** Normalised identity of one physical seat on a departure. */
function seatKey(coach: string, seat: string): string {
  return `${shortCoach(coach).toLowerCase()}|${seat.trim().toLowerCase()}`;
}

/**
 * Every seat already sold on a departure. A seat belongs to a service, which
 * this model identifies by its route (originCode -> destinationCode), travel
 * date and departure time, so the same coach + seat cannot be sold twice on
 * that service without blocking unrelated routes. Cancelled bookings release
 * their seats immediately.
 */
async function soldSeats(
  date: string,
  time: string,
  originCode?: string,
  destinationCode?: string
): Promise<Array<Pick<IBookingPassenger, 'coach' | 'seat'>>> {
  const filter: Record<string, unknown> = { date, time, status: 'CONFIRMED' };
  if (originCode) filter.originCode = originCode.trim().toUpperCase();
  if (destinationCode) filter.destinationCode = destinationCode.trim().toUpperCase();

  const booked = await Booking.find(filter).select('passengers');

  return booked.flatMap((booking) =>
    (booking.passengers ?? []).map((passenger) => ({
      coach: passenger.coach,
      seat: passenger.seat,
    }))
  );
}

/**
 * Validate the traveller list. Each traveller needs a name and a reserved
 * seat, and no seat may be sold twice on the same coach.
 */
function parsePassengers(raw: unknown): IBookingPassenger[] | string {
  if (!Array.isArray(raw)) return 'A booking needs a passenger list.';
  if (raw.length < 1 || raw.length > MAX_PASSENGERS) {
    return `A booking must have between 1 and ${MAX_PASSENGERS} passengers.`;
  }

  const passengers: IBookingPassenger[] = [];
  const takenSeats = new Set<string>();

  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index] ?? {};
    const name = String(entry.name ?? '').trim();

    if (name.length < 2) {
      return `Enter the full name of passenger ${index + 1}.`;
    }

    const coach = String(entry.coach ?? '').trim();
    const seat = String(entry.seat ?? '').trim().toUpperCase();
    const normalisedCoach = shortCoach(coach);

    if (
      !normalisedCoach ||
      normalisedCoach.toLowerCase() === 'unassigned' ||
      !seat ||
      seat === 'UNASSIGNED'
    ) {
      return `Select a valid coach and seat for passenger ${index + 1}.`;
    }

    const seatKeyValue = seatKey(coach, seat);
    if (takenSeats.has(seatKeyValue)) {
      return 'The same seat cannot be assigned to two passengers.';
    }
    takenSeats.add(seatKeyValue);

    passengers.push({ name, coach, seat });
  }

  return passengers;
}

/**
 * POST /api/bookings — create a booking owned by the signed-in passenger.
 *
 * The request carries what the passenger chose (route, fare category and
 * travellers) but never the price: the total is derived here from the server
 * fare table and the stored railcard, so it cannot be edited in flight.
 */
router.post('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const body = req.body ?? {};

    const missing = REQUIRED_FIELDS.filter((field) => !body[field]);
    if (missing.length > 0) {
      res.status(400).json({
        success: false,
        message: `Missing required field(s): ${missing.join(', ')}`,
      });
      return;
    }

    const originCode = String(body.originCode).trim().toUpperCase();
    const destinationCode = String(body.destinationCode).trim().toUpperCase();
    if (originCode === destinationCode) {
      res.status(400).json({
        success: false,
        message: 'Origin and destination stations must be different.',
      });
      return;
    }

    const [originStation, destinationStation] = await Promise.all([
      Station.findOne({ code: originCode }).select('name code').lean(),
      Station.findOne({ code: destinationCode }).select('name code').lean(),
    ]);
    if (!originStation || !destinationStation) {
      res.status(400).json({
        success: false,
        message: `Unknown CRS station code (${!originStation ? originCode : destinationCode}).`,
      });
      return;
    }

    const travelDate = String(body.date).trim();
    const travelTime = String(body.time).trim();
    if (!isValidIsoDate(travelDate)) {
      res.status(400).json({
        success: false,
        message: 'date must be a valid calendar date in YYYY-MM-DD format.',
      });
      return;
    }
    const todayIso = ukTodayIso();
    const maxDateIso = addDaysIso(todayIso, MAX_ADVANCE_DAYS);
    if (travelDate < todayIso) {
      res.status(400).json({
        success: false,
        message: 'Cannot book a journey in the past.',
      });
      return;
    }
    if (travelDate > maxDateIso) {
      res.status(400).json({
        success: false,
        message: `Journeys can only be booked up to ${MAX_ADVANCE_DAYS} days in advance (latest: ${maxDateIso}).`,
      });
      return;
    }
    if (!isValidClockTime(travelTime)) {
      res.status(400).json({
        success: false,
        message: 'time must be a valid 24-hour clock time in HH:MM format.',
      });
      return;
    }
    if (isDepartureInPast(travelDate, travelTime)) {
      res.status(400).json({
        success: false,
        message: `Departure ${travelTime} on ${travelDate} has already passed (UK time).`,
      });
      return;
    }

    const fare = findFare(String(body.fareType));
    if (!fare) {
      res.status(400).json({ success: false, message: 'Unknown fare type.' });
      return;
    }
    if (fare.type === 'Off-Peak' && travelTime < OFF_PEAK_START_TIME) {
      res.status(400).json({
        success: false,
        message: `Off-Peak fares are only valid for departures at or after ${OFF_PEAK_START_TIME}.`,
      });
      return;
    }

    const passengers = parsePassengers(body.passengers);
    if (typeof passengers === 'string') {
      res.status(400).json({ success: false, message: passengers });
      return;
    }

    // Fast pre-check against existing confirmed bookings (for friendly error).
    const alreadySold = new Set(
      (await soldSeats(travelDate, travelTime, originCode, destinationCode)).map((seat) =>
        seatKey(seat.coach, seat.seat)
      )
    );

    const clash = passengers.find((passenger) =>
      alreadySold.has(seatKey(passenger.coach, passenger.seat))
    );
    if (clash) {
      res.status(409).json({
        success: false,
        message: `Seat ${clash.seat} in ${clash.coach} is already reserved on this departure. Choose another seat.`,
      });
      return;
    }

    const discountPercent = effectiveRailcardDiscount(req.user!.railcard);
    const quote = quoteFare(fare.type, originCode, destinationCode, discountPercent);

    if (!quote) {
      res.status(400).json({ success: false, message: 'Could not price that journey.' });
      return;
    }

    const unitPrice = quote.price;
    const totalPrice = Number((unitPrice * passengers.length).toFixed(2));

    let preparedCatering: PreparedOrder[] = [];
    if (body.catering !== undefined && body.catering !== null) {
      if (typeof body.catering !== 'object' || Array.isArray(body.catering)) {
        res.status(400).json({
          success: false,
          message: 'catering must be an object with deliveryMilestone and passengerOrders.',
        });
        return;
      }

      const rawCatering = body.catering as Record<string, unknown>;
      if (rawCatering.passengerOrders !== undefined && !Array.isArray(rawCatering.passengerOrders)) {
        res.status(400).json({
          success: false,
          message: 'catering.passengerOrders must be an array.',
        });
        return;
      }

      const rawOrders = (rawCatering.passengerOrders as unknown[] | undefined) ?? [];
      if (rawOrders.length > 0) {
        const deliveryMilestone = String(rawCatering.deliveryMilestone ?? '').trim();
        if (!deliveryMilestone || deliveryMilestone.length > MAX_MILESTONE_LENGTH) {
          res.status(400).json({
            success: false,
            message: `Choose a delivery milestone of up to ${MAX_MILESTONE_LENGTH} characters.`,
          });
          return;
        }

        const prepared = prepareMultiPassengerOrders(
          {
            fareType: quote.type,
            fareName: quote.name,
            originCode: String(body.originCode),
            passengers,
          },
          rawOrders,
          deliveryMilestone
        );

        if (typeof prepared === 'string') {
          res.status(400).json({ success: false, message: prepared });
          return;
        }

        preparedCatering = prepared;
      }
    }

    const foodTotal = cateringOrdersTotal(preparedCatering);
    const totalFare = Number((totalPrice + foodTotal).toFixed(2));

    // Atomically claim every seat in SeatReservation before creating the
    // booking. Its unique compound index guarantees concurrent requests can
    // never double-sell a seat.
    const bookingId = new Types.ObjectId();
    const lockDocs = passengers.map((passenger) => ({
      bookingId,
      originCode,
      destinationCode,
      date: travelDate,
      time: travelTime,
      coach: shortCoach(passenger.coach).toUpperCase(),
      seat: passenger.seat.trim().toUpperCase(),
    }));

    try {
      await SeatReservation.insertMany(lockDocs, { ordered: true });
    } catch (err) {
      await SeatReservation.deleteMany({ bookingId });
      if ((err as { code?: number }).code === 11000) {
        res.status(409).json({
          success: false,
          message: 'One or more selected seats were just reserved by another passenger. Choose another seat.',
        });
        return;
      }
      throw err;
    }

    let pnr = await generateUniquePnr();
    let booking = null;

    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cateringOrders =
          preparedCatering.length > 0
            ? withOrderIds(preparedCatering, originCode, attempt)
            : [];

        try {
          booking = await Booking.create({
            _id: bookingId,
            userId: req.user!._id,
            pnr,
            origin: originStation.name,
            originCode,
            destination: destinationStation.name,
            destinationCode,
            date: travelDate,
            time: travelTime,
            fareType: quote.type,
            fareName: quote.name,
            unitPrice,
            price: totalPrice,
            foodTotal,
            totalFare,
            passengers,
            cateringOrders,
            status: 'CONFIRMED',
          });
          break;
        } catch (err) {
          const mongoErr = err as { code?: number; keyPattern?: Record<string, unknown> };
          if (mongoErr.code === 11000 && attempt < 2) {
            if (mongoErr.keyPattern?.pnr) pnr = await generateUniquePnr();
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      await SeatReservation.deleteMany({ bookingId });
      throw err;
    }

    if (!booking) {
      await SeatReservation.deleteMany({ bookingId });
      res.status(500).json({ success: false, message: 'Could not create the booking.' });
      return;
    }

    res.status(201).json({
      success: true,
      pnr: booking.pnr,
      message: 'Booking successfully secured and verified against National Rail CRS database.',
      booking: toPublicBooking(booking),
    });
  } catch (err) {
    console.error('booking failed:', err);
    res.status(500).json({ success: false, message: 'Could not create the booking.' });
  }
});

/**
 * GET /api/bookings/seats?date=YYYY-MM-DD&time=HH:MM&originCode=EUS&destinationCode=MAN
 *
 * The seats already sold on a departure. The seat picker greys these out so a
 * passenger does not choose one that checkout would reject.
 */
router.get('/seats', requireAuth, async (req: Request, res: Response) => {
  const date = String(req.query.date ?? '').trim();
  const time = String(req.query.time ?? '').trim();
  const originCode = String(req.query.originCode ?? '').trim().toUpperCase();
  const destinationCode = String(req.query.destinationCode ?? '').trim().toUpperCase();

  if (!date || !time) {
    res.status(400).json({ success: false, message: 'date and time are required.' });
    return;
  }

  try {
    res.json({
      success: true,
      seats: await soldSeats(date, time, originCode || undefined, destinationCode || undefined),
    });
  } catch (err) {
    console.error('seat inventory failed:', err);
    res.status(500).json({ success: false, message: 'Could not load seat availability.' });
  }
});

/**
 * GET /api/bookings - the signed-in passenger's ticket wallet.
 *
 * A cancelled pass stays visible for three hours so the passenger can see that
 * the cancellation landed, then drops out of the wallet for good.
 */
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const bookings = await Booking.find({ userId: req.user!._id }).sort({ createdAt: -1 });
    res.json(bookings.filter((booking) => !hasVanished(booking)).map(toPublicBooking));
  } catch (err) {
    console.error('wallet failed:', err);
    res.status(500).json({ success: false, message: 'Could not load your tickets.' });
  }
});

/** DELETE /api/bookings/:id — cancel one of your own bookings. */
router.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    if (!Types.ObjectId.isValid(req.params.id)) {
      res.status(400).json({ success: false, message: 'Invalid booking identifier.' });
      return;
    }

    const booking = await Booking.findOne({
      _id: req.params.id,
      userId: req.user!._id,
    });

    if (!booking) {
      res.status(404).json({ success: false, message: 'Booking not found.' });
      return;
    }

    if (booking.status === 'CANCELLED') {
      res.status(400).json({ success: false, message: 'This booking is already cancelled.' });
      return;
    }

    // Stamping the moment starts the three-hour countdown to the pass vanishing.
    booking.status = 'CANCELLED';
    booking.cancelledAt = new Date();
    await booking.save();
    await SeatReservation.deleteMany({ bookingId: booking._id });

    res.json({ success: true, booking: toPublicBooking(booking) });
  } catch (err) {
    console.error('cancel failed:', err);
    res.status(500).json({ success: false, message: 'Could not cancel the booking.' });
  }
});

export default router;
