import { Router, Request, Response } from 'express';
import {
  Booking,
  DELIVERY_STATUSES,
  DeliveryStatus,
  IBooking,
  cateringOrdersTotal,
  toPublicBooking,
} from '../models/Booking';
import { requireAuth } from '../auth/session';
import {
  MAX_MILESTONE_LENGTH,
  PreparedOrder,
  fallbackPassengerId,
  prepareMultiPassengerOrders,
  prepareOrder,
  withOrderIds,
} from '../lib/catering';
import { isDepartureInPast, ukTodayIso } from '../lib/time';

const router = Router();

/**
 * Find the reservation the order belongs to.
 *
 * `bookingReference` is the PNR and is the reliable key. `passengerId` is the
 * fallback the app uses when it only knows a seat or a normalised key like
 * `COACHB-14A`: matched against upcoming confirmed trips.
 */
async function locateReservation(
  userId: string,
  bookingReference: string,
  passengerId: string
): Promise<IBooking | null> {
  if (bookingReference) {
    return Booking.findOne({
      pnr: bookingReference.trim().toUpperCase(),
      userId,
    });
  }

  if (!passengerId) return null;

  const target = passengerId.trim().toUpperCase();
  const today = ukTodayIso();

  const candidates = await Booking.find({
    userId,
    status: 'CONFIRMED',
    date: { $gte: today },
  }).sort({ date: 1, time: 1 });

  return (
    candidates.find(
      (booking) =>
        !isDepartureInPast(booking.date, booking.time) &&
        booking.passengers.some(
          (passenger) =>
            passenger.seat.trim().toUpperCase() === target ||
            fallbackPassengerId(passenger.coach, passenger.seat) === target
        )
    ) ?? null
  );
}


/**
 * POST /api/catering/order
 *
 * Persists one or more at-seat pantry orders onto the passenger's reservation
 * with a single `$push` (`$each`), so the orders land atomically alongside the
 * ticket they belong to. The multi-passenger payload is:
 *
 *   { bookingReference, deliveryMilestone, passengerOrders: [{ ... }] }
 *
 * The earlier single-seat payload remains accepted so existing clients and the
 * one-passenger checkout keep working during the rollout.
 */
router.post('/order', requireAuth, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const multiPassenger = Array.isArray(body.passengerOrders);

    const bookingReference = String(body.bookingReference ?? '').trim();
    const legacyPassengerId = String(body.passengerId ?? '').trim();

    if (!bookingReference && !legacyPassengerId) {
      res.status(400).json({
        success: false,
        message: 'Give a bookingReference (PNR) or a passengerId (seat label) to attach the order to.',
      });
      return;
    }

    if (multiPassenger && !bookingReference) {
      res.status(400).json({
        success: false,
        message: 'bookingReference is required when ordering for multiple passengers.',
      });
      return;
    }

    const booking = await locateReservation(
      req.user!._id.toString(),
      bookingReference,
      legacyPassengerId
    );

    if (!booking) {
      res.status(404).json({
        success: false,
        message: bookingReference
          ? `No reservation found for ${bookingReference.toUpperCase()}.`
          : `No upcoming reservation holds seat ${legacyPassengerId.toUpperCase()}.`,
      });
      return;
    }

    if (booking.status === 'CANCELLED') {
      res.status(400).json({
        success: false,
        message: 'This reservation has been cancelled; catering cannot be ordered against it.',
      });
      return;
    }

    if (isDepartureInPast(booking.date, booking.time)) {
      res.status(400).json({
        success: false,
        message: 'This journey has already departed; catering cannot be ordered against a past booking.',
      });
      return;
    }

    const deliveryMilestone = String(body.deliveryMilestone ?? '').trim();
    if (!deliveryMilestone || deliveryMilestone.length > MAX_MILESTONE_LENGTH) {
      res.status(400).json({
        success: false,
        message: `Choose a delivery milestone of up to ${MAX_MILESTONE_LENGTH} characters.`,
      });
      return;
    }

    let prepared: PreparedOrder[];
    let legacy = false;

    if (multiPassenger) {
      const result = prepareMultiPassengerOrders(
        booking,
        body.passengerOrders as unknown[],
        deliveryMilestone
      );
      if (typeof result === 'string') {
        res.status(400).json({ success: false, message: result });
        return;
      }
      prepared = result;
    } else {
      // Legacy single-seat order: the seat supplies the passenger identity.
      const assignedCoach = String(body.assignedCoach ?? '').trim();
      const assignedSeat = String(body.assignedSeat ?? '').trim().toUpperCase();

      if (!assignedCoach || !assignedSeat) {
        res.status(400).json({
          success: false,
          message: 'assignedCoach and assignedSeat are required.',
        });
        return;
      }

      const order = prepareOrder(
        booking,
        { ...body, passengerName: undefined, passengerId: legacyPassengerId || undefined },
        deliveryMilestone,
        false
      );

      if (typeof order === 'string') {
        res.status(400).json({ success: false, message: order });
        return;
      }

      // Preserve the legacy contract: the caller sends the net total and the
      // server rejects a forged figure with the expected amount.
      const declaredTotal = Number(body.totalAmount);
      if (!Number.isFinite(declaredTotal)) {
        res.status(400).json({
          success: false,
          message: `totalAmount is required; the order comes to £${order.totalAmount.toFixed(2)}.`,
        });
        return;
      }

      if (Math.abs(declaredTotal - order.totalAmount) > 0.005) {
        const concessionNote = order.concession
          ? ` (£${order.subtotal.toFixed(2)} less the £${order.concession.amount.toFixed(
              2
            )} First Class Advance concession)`
          : '';

        res.status(400).json({
          success: false,
          message: `Order total does not match the items; expected £${order.totalAmount.toFixed(
            2
          )}${concessionNote}.`,
        });
        return;
      }

      prepared = [order];
      legacy = true;
    }

    const updated = await pushOrders(booking, prepared, req.user!._id.toString());
    if (!updated) {
      res.status(404).json({
        success: false,
        message: 'Reservation disappeared before the order was saved.',
      });
      return;
    }

    if (legacy) {
      const order = updated.cateringOrders[updated.cateringOrders.length - 1];

      console.log(
        `catering order ${order.orderId}: ${order.items.length} line(s), GBP ${order.totalAmount.toFixed(
          2
        )}${order.concession ? ` after GBP ${order.concession.amount.toFixed(2)} concession` : ''} -> ${
          booking.pnr
        } ${order.assignedCoach} ${order.assignedSeat}`
      );

      res.json({
        success: true,
        orderId: order.orderId,
        totalAmount: order.totalAmount,
        concession: order.concession ?? null,
        updatedReservation: toPublicBooking(updated),
      });
      return;
    }

    console.log(
      `catering batch ${prepared.length} order(s) -> ${booking.pnr}: ${updated.cateringOrders
        .slice(-prepared.length)
        .map((order) => `${order.orderId} ${order.passengerName} (${order.assignedCoach} ${order.assignedSeat})`)
        .join(', ')}`
    );

    res.json({
      success: true,
      updatedOrders: toPublicBooking(updated).cateringOrders,
    });
  } catch (err) {
    console.error('catering order failed:', err);
    res.status(500).json({ success: false, message: 'Could not place the catering order.' });
  }
});

/**
 * Push the prepared orders in one atomic compare-and-swap update so decimal
 * totals are always penny-rounded (never IEEE 754 `$inc` drift) and concurrent
 * requests cannot overwrite each other. The unique index on
 * `cateringOrders.orderId` can reject a same-millisecond collision, so the
 * batch is regenerated with a later id run and retried.
 */
async function pushOrders(
  booking: IBooking,
  prepared: PreparedOrder[],
  userId: string
): Promise<IBooking | null> {
  const addedFoodTotal = cateringOrdersTotal(prepared);
  let currentBooking: IBooking = booking;

  for (let attempt = 0; attempt < 3; attempt++) {
    const existingOrders = currentBooking.cateringOrders ?? [];
    const expectedCount = existingOrders.length;
    const existingFoodTotal = cateringOrdersTotal(existingOrders);
    const nextFoodTotal = Math.round((existingFoodTotal + addedFoodTotal) * 100) / 100;
    const nextTotalFare =
      Math.round(((Number(currentBooking.price) || 0) + nextFoodTotal) * 100) / 100;
    const batch = withOrderIds(prepared, currentBooking.originCode, attempt);

    try {
      const updated = await Booking.findOneAndUpdate(
        {
          _id: currentBooking._id,
          userId,
          status: 'CONFIRMED',
          $expr: { $eq: [{ $size: { $ifNull: ['$cateringOrders', []] } }, expectedCount] },
        },
        {
          $push: { cateringOrders: { $each: batch } },
          $set: { foodTotal: nextFoodTotal, totalFare: nextTotalFare },
        },
        { new: true, runValidators: true }
      );

      if (updated) return updated;

      // Another write changed the reservation concurrently; re-read and retry.
      const fresh = await Booking.findOne({ _id: currentBooking._id, userId, status: 'CONFIRMED' });
      if (!fresh) return null;
      currentBooking = fresh;
    } catch (err) {
      const duplicate = (err as { code?: number }).code === 11000;
      if (duplicate && attempt < 2) continue;
      throw err;
    }
  }

  return null;
}

/**
 * PATCH /api/catering/order/:orderId/status
 *
 * Advances a catering order along its delivery lifecycle:
 * confirmed -> galley_prep -> in_transit -> delivered.
 */
router.patch('/order/:orderId/status', requireAuth, async (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.orderId ?? '').trim().toUpperCase();
    const nextStatus = String((req.body ?? {}).deliveryStatus ?? '').trim() as DeliveryStatus;

    if (!orderId) {
      res.status(400).json({ success: false, message: 'orderId is required.' });
      return;
    }

    const nextIdx = DELIVERY_STATUSES.indexOf(nextStatus);
    if (nextIdx < 0) {
      res.status(400).json({
        success: false,
        message: `Unknown deliveryStatus. Expected one of: ${DELIVERY_STATUSES.join(', ')}.`,
      });
      return;
    }

    const userId = req.user!._id.toString();
    const booking = await Booking.findOne({
      userId,
      'cateringOrders.orderId': orderId,
    });

    if (!booking) {
      res.status(404).json({
        success: false,
        message: `No catering order found for ${orderId}.`,
      });
      return;
    }

    if (booking.status === 'CANCELLED') {
      res.status(400).json({
        success: false,
        message: 'Cannot update catering status on a cancelled reservation.',
      });
      return;
    }

    const currentOrder = booking.cateringOrders.find((order) => order.orderId === orderId);
    if (!currentOrder) {
      res.status(404).json({ success: false, message: `No catering order found for ${orderId}.` });
      return;
    }

    const currentIdx = DELIVERY_STATUSES.indexOf(currentOrder.deliveryStatus);
    if (nextIdx < currentIdx) {
      res.status(400).json({
        success: false,
        message: `Cannot revert order ${orderId} from ${currentOrder.deliveryStatus} back to ${nextStatus}.`,
      });
      return;
    }

    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id, userId, status: 'CONFIRMED', 'cateringOrders.orderId': orderId },
      { $set: { 'cateringOrders.$.deliveryStatus': nextStatus } },
      { new: true, runValidators: true }
    );

    if (!updated) {
      res.status(404).json({ success: false, message: `No catering order found for ${orderId}.` });
      return;
    }

    res.json({
      success: true,
      orderId,
      deliveryStatus: nextStatus,
      updatedOrders: toPublicBooking(updated).cateringOrders,
    });
  } catch (err) {
    console.error('catering status update failed:', err);
    res.status(500).json({ success: false, message: 'Could not update the catering order status.' });
  }
});

export default router;
