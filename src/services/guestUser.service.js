import mongoose from 'mongoose';
import { GuestUser } from '../models/guestUser.model.js';
import { AuditLog } from '../models/auditLog.model.js';
import { normalizeIndianPhoneNumber } from './sms.service.js';
import { escapeRegex, safeObjectId, safeString, stripDangerousKeys } from '../utils/security.util.js';

const assertGuestCreatorOrAdmin = (guestUser, actor) => {
    if (!actor || actor.role === 'Admin') return;
    const creatorId = guestUser.createdBy?._id?.toString() || guestUser.createdBy?.id?.toString() || '';
    const actorId = actor._id?.toString() || actor.id?.toString() || '';
    if (!creatorId || !actorId || creatorId !== actorId) {
        const error = new Error('Access denied. You can only manage guest users created under your account.');
        error.status = 403;
        throw error;
    }
};

// Duration mappings for extension
const DURATION_DAYS_MAP = {
    '15_days': 15,
    '15 days': 15,
    '15days': 15,
    '45_days': 45,
    '45 days': 45,
    '45days': 45,
    '1_month': 30,
    '1 month': 30,
    '1month': 30,
    '3_months': 90,
    '3 months': 90,
    '3months': 90,
    '6_months': 180,
    '6 months': 180,
    '6months': 180
};

const DURATION_LABELS_MAP = {
    '15_days': '15 days',
    '15 days': '15 days',
    '15days': '15 days',
    '45_days': '45 days',
    '45 days': '45 days',
    '45days': '45 days',
    '1_month': '1 month',
    '1 month': '1 month',
    '1month': '1 month',
    '3_months': '3 months',
    '3 months': '3 months',
    '3months': '3 months',
    '6_months': '6 months',
    '6 months': '6 months',
    '6months': '6 months'
};

/**
 * Safe audit logger for guest user actions
 */
const logAudit = async (actor, action, details = {}) => {
    try {
        const actorId = actor?._id || actor?.id;
        if (actorId && mongoose.Types.ObjectId.isValid(actorId)) {
            await AuditLog.create({
                actor: actorId,
                action,
                details
            });
        }
    } catch (err) {
        console.error(`[AuditLog] Failed to record audit log for ${action}:`, err.message);
    }
};

/**
 * Creates a new Guest User. Automatically sets 15-day initial expiry.
 */
export const createGuestUser = async (data, actor) => {
    const rawName = (data.name || '').trim();
    if (!rawName) {
        const error = new Error('Guest user name is required.');
        error.status = 400;
        throw error;
    }

    const { clean10, e164, isValid } = normalizeIndianPhoneNumber(data.phone);
    if (!isValid) {
        const error = new Error('Please enter a valid 10-digit Indian mobile number (e.g. 9876543210).');
        error.status = 400;
        throw error;
    }

    // Check if guest user already exists
    const cleanInput = stripDangerousKeys(data, [
        '_id', 'id', 'tokenVersion', 'createdBy', 'extensionHistory', 'status',
        'expiresAt', 'initialDurationDays', 'totalDurationDays', 'notificationStatus',
        'notificationSentAt', 'rejectionReason', 'lastLoginAt'
    ]);
    const standardKeys = new Set([
        'name', 'phone', 'formattedPhone', 'email', 'organization', 'purpose',
        'status', 'expiresAt', 'initialDurationDays', 'totalDurationDays',
        'customFields', 'startDate', 'notificationStatus', 'notificationSentAt',
        'rejectionReason', 'lastLoginAt', 'createdBy', 'extensionHistory', '_id', 'id'
    ]);
    const mergedCustomFields = stripDangerousKeys(
        cleanInput.customFields && typeof cleanInput.customFields === 'object' ? cleanInput.customFields : {}
    );
    for (const [k, v] of Object.entries(cleanInput)) {
        if (!standardKeys.has(k) && v !== undefined) {
            mergedCustomFields[k] = v;
        }
    }

    const existing = await GuestUser.findOne({ phone: clean10 });
    if (existing) {
        if (existing.status === 'Active' && new Date() < new Date(existing.expiresAt)) {
            const error = new Error(`An active guest account with mobile number ${clean10} already exists.`);
            error.status = 409;
            throw error;
        }
        // If expired or disabled, re-activate with fresh 15-day window
        existing.name = rawName;
        existing.formattedPhone = e164;
        existing.email = (data.email || '').trim().toLowerCase();
        existing.organization = (data.organization || '').trim();
        existing.purpose = (data.purpose || '').trim();
        existing.status = 'Active';
        existing.expiresAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
        existing.notificationStatus = 'None';
        existing.notificationSentAt = null;
        existing.rejectionReason = '';
        existing.createdBy = {
            _id: actor._id || actor.id || null,
            name: actor.name || 'System User',
            email: actor.email || '',
            role: actor.role || 'User'
        };
        existing.customFields = mergedCustomFields;
        await existing.save();

        await logAudit(actor, 'GUEST_USER_REACTIVATED', {
            guestId: existing._id,
            name: existing.name,
            phone: clean10,
            expiresAt: existing.expiresAt
        });

        return existing;
    }

    // New 15-day guest account
    const expiresAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    const guestUser = new GuestUser({
        name: rawName,
        phone: clean10,
        formattedPhone: e164,
        email: (data.email || '').trim().toLowerCase(),
        organization: (data.organization || '').trim(),
        purpose: (data.purpose || '').trim(),
        status: 'Active',
        expiresAt,
        initialDurationDays: 15,
        totalDurationDays: 15,
        notificationStatus: 'None',
        createdBy: {
            _id: actor._id || actor.id || null,
            name: actor.name || 'System User',
            email: actor.email || '',
            role: actor.role || 'User'
        },
        customFields: mergedCustomFields
    });

    await guestUser.save();

    await logAudit(actor, 'GUEST_USER_CREATED', {
        guestId: guestUser._id,
        name: guestUser.name,
        phone: clean10,
        expiresAt
    });

    return guestUser;
};

/**
 * Retrieves all Guest Users with live expiry evaluation.
 */
export const getGuestUsers = async (query = {}, actor) => {
    // 1. Live self-healing auto-expiry evaluation
    const now = new Date();
    await GuestUser.updateMany(
        { status: 'Active', expiresAt: { $lte: now } },
        { $set: { status: 'Expired', notificationStatus: 'Expired' } }
    );

    // 2. Build filter
    const filter = {};
    const safeSearch = escapeRegex(safeString(query.search, ''));
    if (safeSearch) {
        const regex = new RegExp(safeSearch, 'i');
        filter.$or = [
            { name: { $regex: regex } },
            { phone: { $regex: regex } },
            { organization: { $regex: regex } },
            { email: { $regex: regex } }
        ];
    }

    const safeStatus = safeString(query.status, 'All');
    if (safeStatus && safeStatus !== 'All') {
        if (safeStatus === 'Expiring Soon') {
            // Expiring in next 48 hours
            const in48Hours = new Date(now.getTime() + 48 * 60 * 60 * 1000);
            filter.status = 'Active';
            filter.expiresAt = { $gt: now, $lte: in48Hours };
        } else {
            filter.status = safeStatus;
        }
    }

    // Role-based scoping: Admins see all; non-admin creators see only guest accounts created by them
    if (actor && actor.role !== 'Admin') {
        filter['createdBy._id'] = actor._id || actor.id;
    }

    const guestUsers = await GuestUser.find(filter).sort({ createdAt: -1 }).lean();

    // Annotate with live remaining time calculations
    return guestUsers.map(u => {
        const expTime = new Date(u.expiresAt).getTime();
        const diffMs = expTime - now.getTime();
        const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
        const diffHours = Math.ceil(diffMs / (1000 * 60 * 60));

        let computedStatus = u.status;
        if (u.status === 'Active') {
            if (diffMs <= 0) {
                computedStatus = 'Expired';
            } else if (diffDays <= 2) {
                computedStatus = 'Expiring Soon';
            }
        }

        const customObj = u.customFields instanceof Map
            ? Object.fromEntries(u.customFields)
            : (u.customFields || {});

        return {
            ...customObj,
            ...u,
            customFields: customObj,
            computedStatus,
            daysRemaining: Math.max(0, diffDays),
            hoursRemaining: Math.max(0, diffHours),
            isExpired: diffMs <= 0,
            isExpiringSoon: u.status === 'Active' && diffDays <= 2 && diffDays > 0
        };
    });
};

/**
 * Get guest user by ID.
 */
export const getGuestUserById = async (id, actor = null) => {
    const validId = safeObjectId(id);
    if (!validId) {
        const error = new Error('Invalid guest user ID.');
        error.status = 400;
        throw error;
    }
    const user = await GuestUser.findById(validId).lean();
    if (!user) {
        const error = new Error('Guest user not found.');
        error.status = 404;
        throw error;
    }
    assertGuestCreatorOrAdmin(user, actor);
    const customObj = user.customFields instanceof Map
        ? Object.fromEntries(user.customFields)
        : (user.customFields || {});
    return {
        ...customObj,
        ...user,
        customFields: customObj
    };
};

/**
 * Updates guest user details.
 */
export const updateGuestUser = async (id, data, actor) => {
    const validId = safeObjectId(id);
    if (!validId) {
        const error = new Error('Invalid guest user ID.');
        error.status = 400;
        throw error;
    }
    const cleanData = stripDangerousKeys(data, ['_id', 'id', 'tokenVersion', 'createdBy', 'extensionHistory']);
    const guestUser = await GuestUser.findById(validId);
    if (!guestUser) {
        const error = new Error('Guest user not found.');
        error.status = 404;
        throw error;
    }
    assertGuestCreatorOrAdmin(guestUser, actor);

    if (cleanData.name) guestUser.name = String(cleanData.name).trim();
    if (cleanData.organization !== undefined) guestUser.organization = String(cleanData.organization).trim();
    if (cleanData.purpose !== undefined) guestUser.purpose = String(cleanData.purpose).trim();
    if (cleanData.email !== undefined) guestUser.email = String(cleanData.email).trim().toLowerCase();
    if (cleanData.status && ['Active', 'Expired', 'Disabled'].includes(cleanData.status)) {
        guestUser.status = cleanData.status;
        if (cleanData.status === 'Disabled' || cleanData.status === 'Expired') {
            guestUser.tokenVersion = (guestUser.tokenVersion ?? 0) + 1;
        }
    }

    if (data.expiresAt) {
        const d = new Date(data.expiresAt);
        if (!isNaN(d.getTime())) {
            if (typeof data.expiresAt === 'string' && data.expiresAt.length === 10) {
                d.setHours(23, 59, 59, 999);
            }
            guestUser.expiresAt = d;
            if (d > new Date() && guestUser.status === 'Expired') {
                guestUser.status = 'Active';
            }
            guestUser.notificationStatus = 'None';
        }
    }

    if (data.phone) {
        const { clean10, e164, isValid } = normalizeIndianPhoneNumber(data.phone);
        if (!isValid) {
            const error = new Error('Please enter a valid 10-digit Indian mobile number.');
            error.status = 400;
            throw error;
        }
        if (clean10 !== guestUser.phone) {
            const conflict = await GuestUser.findOne({ phone: clean10, _id: { $ne: id } });
            if (conflict) {
                const error = new Error(`Another guest account with mobile number ${clean10} already exists.`);
                error.status = 409;
                throw error;
            }
            guestUser.phone = clean10;
            guestUser.formattedPhone = e164;
        }
    }

    const standardKeys = new Set([
        'name', 'phone', 'formattedPhone', 'email', 'organization', 'purpose',
        'status', 'expiresAt', 'initialDurationDays', 'totalDurationDays',
        'customFields', 'startDate', 'notificationStatus', 'notificationSentAt',
        'rejectionReason', 'lastLoginAt', 'createdBy', 'extensionHistory', '_id', 'id'
    ]);
    const mergedCustomFields = guestUser.customFields instanceof Map
        ? Object.fromEntries(guestUser.customFields)
        : { ...(guestUser.customFields || {}) };

    if (cleanData.customFields && typeof cleanData.customFields === 'object') {
        Object.assign(mergedCustomFields, stripDangerousKeys(cleanData.customFields));
    }
    for (const [k, v] of Object.entries(cleanData)) {
        if (!standardKeys.has(k) && v !== undefined) {
            mergedCustomFields[k] = v;
        }
    }
    guestUser.customFields = mergedCustomFields;

    await guestUser.save();

    await logAudit(actor, 'GUEST_USER_UPDATED', {
        guestId: guestUser._id,
        name: guestUser.name,
        phone: guestUser.phone,
        status: guestUser.status
    });

    return guestUser;
};

/**
 * Confirms and extends a guest user's access duration.
 * Durations: 15 days, 45 days, 1 month (30d), 3 months (90d), 6 months (180d).
 */
export const extendGuestUserAccess = async (id, durationKey, actor, customDate) => {
    const validId = safeObjectId(id);
    if (!validId) {
        const error = new Error('Invalid guest user ID.');
        error.status = 400;
        throw error;
    }
    const guestUser = await GuestUser.findById(validId);
    if (!guestUser) {
        const error = new Error('Guest user not found.');
        error.status = 404;
        throw error;
    }
    assertGuestCreatorOrAdmin(guestUser, actor);

    const previousExpiresAt = new Date(guestUser.expiresAt);
    const now = new Date();
    let newExpiresAt;
    let days;
    let label;

    if (customDate) {
        newExpiresAt = new Date(customDate);
        if (isNaN(newExpiresAt.getTime())) {
            const error = new Error('Invalid custom extension date.');
            error.status = 400;
            throw error;
        }
        if (typeof customDate === 'string' && customDate.length === 10) {
            newExpiresAt.setHours(23, 59, 59, 999);
        }
        const baseTime = previousExpiresAt > now ? previousExpiresAt.getTime() : now.getTime();
        const diffMs = newExpiresAt.getTime() - baseTime;
        days = Math.max(1, Math.round(diffMs / (24 * 60 * 60 * 1000)));
        label = durationKey && DURATION_LABELS_MAP[durationKey]
            ? DURATION_LABELS_MAP[durationKey]
            : `${days} days`;
    } else {
        days = DURATION_DAYS_MAP[durationKey];
        label = DURATION_LABELS_MAP[durationKey];

        if (!days || !label) {
            const error = new Error('Invalid extension duration. Options: 15 days, 45 days, 1 month, 3 months, 6 months.');
            error.status = 400;
            throw error;
        }

        const durationMs = days * 24 * 60 * 60 * 1000;
        const baseTime = previousExpiresAt > now ? previousExpiresAt.getTime() : now.getTime();
        newExpiresAt = new Date(baseTime + durationMs);
    }

    guestUser.extensionHistory.push({
        extendedAt: now,
        extendedBy: {
            _id: actor._id || actor.id || null,
            name: actor.name || 'Admin',
            email: actor.email || ''
        },
        durationDays: days,
        durationLabel: label,
        previousExpiresAt,
        newExpiresAt
    });

    guestUser.expiresAt = newExpiresAt;
    guestUser.status = 'Active';
    guestUser.notificationStatus = 'None';
    guestUser.rejectionReason = '';
    guestUser.totalDurationDays = (guestUser.totalDurationDays || 15) + days;

    await guestUser.save();

    await logAudit(actor, 'GUEST_USER_EXTENDED', {
        guestId: guestUser._id,
        duration: label,
        previousExpiresAt,
        newExpiresAt
    });

    return guestUser;
};

/**
 * Rejects extension request and marks guest account expired.
 */
export const rejectGuestUserExtension = async (id, reason = '', actor, immediate = false) => {
    const validId = safeObjectId(id);
    if (!validId) {
        const error = new Error('Invalid guest user ID.');
        error.status = 400;
        throw error;
    }
    const guestUser = await GuestUser.findById(validId);
    if (!guestUser) {
        const error = new Error('Guest user not found.');
        error.status = 404;
        throw error;
    }
    assertGuestCreatorOrAdmin(guestUser, actor);

    const now = new Date();
    const isPastExpiry = new Date(guestUser.expiresAt) <= now;

    // Natural expiration vs immediate revocation:
    // If immediate is requested or validity has already expired, mark Expired immediately.
    // Otherwise, decline the extension but preserve remaining active validity until scheduled expiresAt.
    if (immediate || isPastExpiry) {
        guestUser.status = 'Expired';
        guestUser.notificationStatus = 'Expired';
    } else {
        guestUser.status = 'Active';
        guestUser.notificationStatus = 'Rejected';
    }

    guestUser.rejectionReason = reason || (immediate || isPastExpiry
        ? 'Account access expired/revoked by administrator'
        : 'Extension declined by administrator - access remains valid until scheduled validity end');

    await guestUser.save();

    await logAudit(actor, immediate ? 'GUEST_USER_REVOKED_IMMEDIATELY' : 'GUEST_USER_EXTENSION_DECLINED', {
        guestId: guestUser._id,
        reason: guestUser.rejectionReason,
        status: guestUser.status,
        expiresAt: guestUser.expiresAt
    });

    return guestUser;
};

/**
 * Fetches all pending expiry notifications (guest users on 14th day or expiring within 48h).
 */
export const getExpiringGuestNotifications = async (actor) => {
    const now = new Date();
    const in48Hours = new Date(now.getTime() + 48 * 60 * 60 * 1000);

    const filter = {
        status: 'Active',
        expiresAt: { $gt: now, $lte: in48Hours },
        notificationStatus: { $ne: 'Rejected' }
    };

    if (actor && actor.role !== 'Admin') {
        filter['createdBy._id'] = actor._id || actor.id;
    }

    const expiringUsers = await GuestUser.find(filter).sort({ expiresAt: 1 }).lean();

    return expiringUsers.map(u => {
        const diffMs = new Date(u.expiresAt).getTime() - now.getTime();
        const diffHours = Math.ceil(diffMs / (1000 * 60 * 60));
        const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
        return {
            ...u,
            hoursRemaining: Math.max(0, diffHours),
            daysRemaining: Math.max(0, diffDays),
            isExpired: diffMs <= 0,
            isDay14: diffDays <= 2 && diffDays >= 0
        };
    });
};

/**
 * Delete a guest user permanently.
 */
export const deleteGuestUser = async (id, actor) => {
    const validId = safeObjectId(id);
    if (!validId) {
        const error = new Error('Invalid guest user ID.');
        error.status = 400;
        throw error;
    }
    const guestUser = await GuestUser.findById(validId);
    if (!guestUser) {
        const error = new Error('Guest user not found.');
        error.status = 404;
        throw error;
    }

    // Role check: non-admin can only delete guest users they created
    assertGuestCreatorOrAdmin(guestUser, actor);

    await GuestUser.findByIdAndDelete(validId);
    return { success: true, message: 'Guest user deleted successfully.' };
};

export default {
    createGuestUser,
    getGuestUsers,
    getGuestUserById,
    updateGuestUser,
    deleteGuestUser,
    extendGuestUserAccess,
    rejectGuestUserExtension,
    getExpiringGuestNotifications
};
