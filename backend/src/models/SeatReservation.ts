import { Schema, model, Document, Types } from 'mongoose';

/**
 * Atomic seat-ownership lock for a single service departure.
 *
 * A unique compound index on route + departure + normalised coach + seat
 * guarantees at the database layer that concurrent requests can never sell the
 * same seat twice. Locks are released immediately when a booking is cancelled.
 */
export interface ISeatReservation extends Document {
  bookingId: Types.ObjectId;
  originCode: string;
  destinationCode: string;
  date: string;
  time: string;
  /** Normalised short coach label in uppercase, e.g. "COACH B". */
  coach: string;
  /** Normalised seat code in uppercase, e.g. "14A". */
  seat: string;
}

const seatReservationSchema = new Schema<ISeatReservation>(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
    originCode: { type: String, required: true, trim: true, uppercase: true },
    destinationCode: { type: String, required: true, trim: true, uppercase: true },
    date: { type: String, required: true, trim: true },
    time: { type: String, required: true, trim: true },
    coach: { type: String, required: true, trim: true, uppercase: true },
    seat: { type: String, required: true, trim: true, uppercase: true },
  },
  { timestamps: true }
);

seatReservationSchema.index(
  { originCode: 1, destinationCode: 1, date: 1, time: 1, coach: 1, seat: 1 },
  { unique: true }
);

export const SeatReservation = model<ISeatReservation>('SeatReservation', seatReservationSchema);
