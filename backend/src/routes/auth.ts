import { Router, Request, Response } from 'express';
import { User, toPublicUser } from '../models/User';
import { hashPassword, verifyPassword } from '../auth/password';
import { createSession, destroySession, requireAuth } from '../auth/session';
import {
  normaliseEmail,
  isGmailAddress,
  normaliseIndianPhone,
  GMAIL_EXAMPLE,
  INDIAN_PHONE_EXAMPLE,
} from '../lib/validation';

const router = Router();

const RAILCARD_DISCOUNTS: Record<string, number> = {
  None: 0,
  '16-25': 34,
  Senior: 34,
  'Two Together': 34,
  Network: 34,
};

function isKnownRailcardType(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(RAILCARD_DISCOUNTS, type);
}

interface RegisterBody {
  email?: string;
  name?: string;
  phone?: string;
  password?: string;
  railcardType?: string;
  railcardNumber?: string;
}

router.post('/register', async (req: Request, res: Response) => {
  try {
    const { email, name, phone, password, railcardType, railcardNumber } = req.body as RegisterBody;

    const errors: string[] = [];
    if (!email || !isGmailAddress(email)) {
      errors.push(`a valid Gmail address (e.g. ${GMAIL_EXAMPLE})`);
    }
    if (!name || name.trim().length < 2) errors.push('a full name');
    if (!password || password.length < 8) errors.push('a password of at least 8 characters');
    // The phone is optional, but when supplied it must be a valid Indian mobile.
    if (phone && phone.trim() && !normaliseIndianPhone(phone)) {
      errors.push(`a valid Indian mobile number (e.g. ${INDIAN_PHONE_EXAMPLE})`);
    }

    if (errors.length > 0) {
      res.status(400).json({ success: false, message: `Please provide ${errors.join(', ')}.` });
      return;
    }

    const normalisedEmail = normaliseEmail(email!);
    const existing = await User.findOne({ email: normalisedEmail });
    if (existing) {
      res.status(409).json({ success: false, message: 'An account with that email already exists.' });
      return;
    }

    const type = railcardType ? String(railcardType).trim() : 'None';
    if (!isKnownRailcardType(type)) {
      res.status(400).json({
        success: false,
        message: `Unknown railcard type "${type}". Choose one of: ${Object.keys(RAILCARD_DISCOUNTS).join(', ')}.`,
      });
      return;
    }
    const hasRailcard = type !== 'None';
    const trimmedNumber = (railcardNumber || '').trim();
    if (hasRailcard && trimmedNumber.length < 4) {
      res.status(400).json({
        success: false,
        message: `Enter a valid railcard number (at least 4 characters) for the ${type} Railcard.`,
      });
      return;
    }

    const user = await User.create({
      email: normalisedEmail,
      name: name!.trim(),
      // Stored canonically as "+91 XXXXX XXXXX"; empty when omitted.
      phone: phone ? normaliseIndianPhone(phone) ?? '' : '',
      passwordHash: await hashPassword(password!),
      railcard: {
        type,
        number: hasRailcard ? trimmedNumber : '',
        expiresAt: hasRailcard ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000) : null,
        discountPercent: RAILCARD_DISCOUNTS[type],
      },
    });

    await createSession(user._id.toString(), res, req);

    res.status(201).json({ success: true, user: toPublicUser(user) });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      res.status(409).json({ success: false, message: 'An account with that email already exists.' });
      return;
    }
    console.error('register failed:', err);
    res.status(500).json({ success: false, message: 'Could not create the account.' });
  }
});

router.post('/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body as { email?: string; password?: string };

    if (!email || !password) {
      res.status(400).json({ success: false, message: 'Email and password are required.' });
      return;
    }

    const user = await User.findOne({ email: normaliseEmail(email) });

    // Same response for unknown email and wrong password so the endpoint
    // cannot be used to discover which addresses have accounts.
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      res.status(401).json({ success: false, message: 'Incorrect email or password.' });
      return;
    }

    await createSession(user._id.toString(), res, req);

    res.json({ success: true, user: toPublicUser(user) });
  } catch (err) {
    console.error('login failed:', err);
    res.status(500).json({ success: false, message: 'Could not sign in.' });
  }
});

router.post('/logout', async (req: Request, res: Response) => {
  try {
    await destroySession(req, res);
    res.json({ success: true, message: 'Signed out.' });
  } catch (err) {
    console.error('logout failed:', err);
    res.status(500).json({ success: false, message: 'Could not sign out.' });
  }
});

router.get('/me', requireAuth, (req: Request, res: Response) => {
  res.json({ success: true, user: toPublicUser(req.user!) });
});

router.patch('/me', requireAuth, async (req: Request, res: Response) => {
  try {
    const { name, phone, railcardType, railcardNumber, seatPreference } = req.body as {
      name?: string;
      phone?: string;
      railcardType?: string;
      railcardNumber?: string;
      seatPreference?: string;
    };

    const user = req.user!;

    if (name !== undefined) {
      if (name.trim().length < 2) {
        res.status(400).json({ success: false, message: 'Name must be at least 2 characters.' });
        return;
      }
      user.name = name.trim();
    }

    if (phone !== undefined) {
      if (!phone.trim()) {
        user.phone = '';
      } else {
        const normalisedPhone = normaliseIndianPhone(phone);
        if (!normalisedPhone) {
          res.status(400).json({
            success: false,
            message: `Enter a valid Indian mobile number (e.g. ${INDIAN_PHONE_EXAMPLE}).`,
          });
          return;
        }
        user.phone = normalisedPhone;
      }
    }
    if (seatPreference !== undefined) user.seatPreference = seatPreference.trim();

    if (railcardType !== undefined) {
      const type = String(railcardType).trim() || 'None';
      if (!isKnownRailcardType(type)) {
        res.status(400).json({
          success: false,
          message: `Unknown railcard type "${type}". Choose one of: ${Object.keys(RAILCARD_DISCOUNTS).join(', ')}.`,
        });
        return;
      }
      const nextNumber = type === 'None' ? '' : (railcardNumber ?? user.railcard.number).trim();
      if (type !== 'None' && nextNumber.length < 4) {
        res.status(400).json({
          success: false,
          message: `Enter a valid railcard number (at least 4 characters) for the ${type} Railcard.`,
        });
        return;
      }
      const changingCard = type !== user.railcard.type;
      user.railcard.type = type;
      user.railcard.discountPercent = RAILCARD_DISCOUNTS[type];
      user.railcard.number = nextNumber;
      user.railcard.expiresAt =
        type === 'None'
          ? null
          : changingCard || !user.railcard.expiresAt
            ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
            : user.railcard.expiresAt;
    } else if (railcardNumber !== undefined) {
      if (user.railcard.type === 'None') {
        user.railcard.number = '';
      } else {
        const trimmed = railcardNumber.trim();
        if (trimmed.length < 4) {
          res.status(400).json({
            success: false,
            message: `Enter a valid railcard number (at least 4 characters) for the ${user.railcard.type} Railcard.`,
          });
          return;
        }
        user.railcard.number = trimmed;
      }
    }

    await user.save();
    res.json({ success: true, user: toPublicUser(user) });
  } catch (err) {
    console.error('profile update failed:', err);
    res.status(500).json({ success: false, message: 'Could not save the profile.' });
  }
});

export default router;
