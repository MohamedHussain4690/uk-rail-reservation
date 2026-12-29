import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  effectiveRailcardDiscount,
  quoteFare,
  routeMultiplier,
} from '../src/lib/fares';
import {
  fallbackPassengerId,
  parseItems,
  prepareMultiPassengerOrders,
  shortCoach,
} from '../src/lib/catering';
import {
  addDaysIso,
  isDepartureInPast,
  isValidClockTime,
  isValidIsoDate,
  ukTodayIso,
} from '../src/lib/time';
import { isGmailAddress, normaliseIndianPhone } from '../src/lib/validation';

describe('fares', () => {
  it('applies symmetric route multipliers', () => {
    assert.equal(routeMultiplier('KGX', 'EDB'), 1.6);
    assert.equal(routeMultiplier('EDB', 'KGX'), 1.6);
    assert.equal(routeMultiplier('EUS', 'MAN'), 1.3);
    assert.equal(routeMultiplier('MAN', 'EUS'), 1.3);
    assert.equal(routeMultiplier('BHM', 'BRI'), 1);
  });

  it('quotes discounted fares accurately', () => {
    const q = quoteFare('Advance', 'EUS', 'MAN', 34);
    assert.ok(q);
    assert.equal(q.originalPrice, 55.25);
    assert.equal(q.price, 36.46);
  });

  it('rejects expired, blank-number, or missing railcards', () => {
    assert.equal(
      effectiveRailcardDiscount({
        type: '16-25',
        number: 'RC-1234',
        expiresAt: new Date('2020-01-01'),
        discountPercent: 34,
      }),
      0
    );
    assert.equal(
      effectiveRailcardDiscount({
        type: '16-25',
        number: '   ',
        expiresAt: new Date('2099-01-01'),
        discountPercent: 34,
      }),
      0
    );
    assert.equal(
      effectiveRailcardDiscount({
        type: 'None',
        number: 'RC-1234',
        expiresAt: new Date('2099-01-01'),
        discountPercent: 34,
      }),
      0
    );
    assert.equal(
      effectiveRailcardDiscount({
        type: '16-25',
        number: 'RC-8849-UK',
        expiresAt: new Date('2099-01-01'),
        discountPercent: 34,
      }),
      34
    );
  });
});

describe('catering', () => {
  it('normalises coach names and builds fallback passenger ids', () => {
    assert.equal(shortCoach('Coach B (Luggage & Standard)'), 'Coach B');
    assert.equal(fallbackPassengerId('Coach B (Luggage & Standard)', '14a'), 'COACHB-14A');
  });

  it('rejects unknown items, tampered prices, and duplicates', () => {
    const unknown = parseItems([{ itemId: 'fake-item', quantity: 1, unitPrice: 1 }]);
    assert.equal(typeof unknown, 'string');
    assert.match(unknown as string, /not on the current pantry menu/i);

    const tampered = parseItems([{ itemId: 'flat-white', quantity: 1, unitPrice: 0 }]);
    assert.equal(typeof tampered, 'string');
    assert.match(tampered as string, /expected £3\.10/i);

    const dup = parseItems([
      { itemId: 'flat-white', quantity: 1, unitPrice: 3.1 },
      { itemId: 'flat-white', quantity: 2, unitPrice: 3.1 },
    ]);
    assert.equal(typeof dup, 'string');
    assert.match(dup as string, /appears twice/i);
  });

  it('accepts valid items using canonical server names and prices', () => {
    const items = parseItems([
      { itemId: 'flat-white', name: 'Spoofed Name', quantity: 2, unitPrice: 3.1 },
    ]);
    assert.ok(Array.isArray(items));
    assert.deepEqual(items, [
      { itemId: 'flat-white', name: 'Flat White', quantity: 2, unitPrice: 3.1 },
    ]);
  });

  it('prepares multi-passenger orders and applies First Class Advance 10% concession', () => {
    const orders = prepareMultiPassengerOrders(
      {
        fareType: 'First Class',
        fareName: 'First Class Advance',
        originCode: 'EUS',
        passengers: [
          { name: 'Arthur Pendelton', coach: 'Coach K (First Class Lounge)', seat: '3A' },
        ],
      },
      [
        {
          passengerId: 'COACHK-3A',
          passengerName: 'Arthur Pendelton',
          assignedCoach: 'Coach K',
          assignedSeat: '3A',
          items: [{ itemId: 'flat-white', name: 'Flat White', quantity: 2, unitPrice: 3.1 }],
          subtotal: 6.2,
        },
      ],
      'Departure Service (09:00 - 09:25)'
    );

    assert.ok(Array.isArray(orders));
    assert.equal(orders[0].subtotal, 6.2);
    assert.equal(orders[0].concession?.amount, 0.62);
    assert.equal(orders[0].totalAmount, 5.58);
  });

  it('rejects catering for unreserved seats and subtotal mismatches', () => {
    const context = {
      fareType: 'Advance',
      fareName: 'Advance Single',
      originCode: 'EUS',
      passengers: [{ name: 'Arthur Pendelton', coach: 'Coach B', seat: '14A' }],
    };

    const unreserved = prepareMultiPassengerOrders(
      context,
      [
        {
          passengerName: 'Arthur Pendelton',
          assignedCoach: 'Coach B',
          assignedSeat: '16D',
          items: [{ itemId: 'flat-white', quantity: 1, unitPrice: 3.1 }],
        },
      ],
      'Departure Service'
    );
    assert.equal(typeof unreserved, 'string');
    assert.match(unreserved as string, /not reserved/i);

    const badSub = prepareMultiPassengerOrders(
      context,
      [
        {
          passengerName: 'Arthur Pendelton',
          assignedCoach: 'Coach B',
          assignedSeat: '14A',
          items: [{ itemId: 'flat-white', quantity: 2, unitPrice: 3.1 }],
          subtotal: 1,
        },
      ],
      'Departure Service'
    );
    assert.equal(typeof badSub, 'string');
    assert.match(badSub as string, /subtotal/i);
  });
});

describe('time', () => {
  it('validates ISO dates and 24-hour clock times', () => {
    assert.equal(isValidIsoDate('2026-12-29'), true);
    assert.equal(isValidIsoDate('2026-02-30'), false);
    assert.equal(isValidIsoDate('29-12-2026'), false);

    assert.equal(isValidClockTime('00:00'), true);
    assert.equal(isValidClockTime('23:59'), true);
    assert.equal(isValidClockTime('24:00'), false);
    assert.equal(isValidClockTime('9:30'), false);
  });

  it('rolls dates cleanly across month and year boundaries', () => {
    assert.equal(addDaysIso('2026-12-30', 3), '2027-01-02');
    assert.equal(addDaysIso('2024-02-28', 1), '2024-02-29');
  });

  it('detects past vs future departures in UK time', () => {
    const fixedNow = new Date('2026-12-29T12:00:00.000Z');
    assert.equal(ukTodayIso(fixedNow), '2026-12-29');
    assert.equal(isDepartureInPast('2026-12-28', '23:59', fixedNow), true);
    assert.equal(isDepartureInPast('2026-12-29', '11:59', fixedNow), true);
    assert.equal(isDepartureInPast('2026-12-29', '12:00', fixedNow), false);
    assert.equal(isDepartureInPast('2026-12-30', '05:00', fixedNow), false);
  });
});

describe('validation', () => {
  it('enforces Gmail address rules', () => {
    assert.equal(isGmailAddress('arthur.pendelton@gmail.com'), true);
    assert.equal(isGmailAddress('arthur+rail@gmail.com'), true);
    assert.equal(isGmailAddress('arthur..pendelton@gmail.com'), false);
    assert.equal(isGmailAddress('arthur@yahoo.com'), false);
    assert.equal(isGmailAddress('arthur_p@gmail.com'), false);
  });

  it('normalises Indian mobile numbers', () => {
    assert.equal(normaliseIndianPhone('9876543210'), '+91 98765 43210');
    assert.equal(normaliseIndianPhone('+91-98765 43210'), '+91 98765 43210');
    assert.equal(normaliseIndianPhone('09876543210'), '+91 98765 43210');
    assert.equal(normaliseIndianPhone('5876543210'), null);
    assert.equal(normaliseIndianPhone('12345'), null);
  });
});
