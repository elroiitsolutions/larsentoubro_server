import { env } from '../config/env.js';

const DUPLICATE_FIELD_MESSAGES = {
    phonenumber: 'This phone number is already registered to another user.',
    phone: 'This phone number is already registered to another user.',
    email: 'This email address is already registered to another account.',
    user_id: 'This User ID is already assigned to another user.',
    toolId: 'A tool with this Tool ID already exists.',
    code: 'A record with this code already exists.'
};

const formatDuplicateKeyError = (err) => {
    const keyField =
        Object.keys(err?.keyPattern || {})[0] ||
        Object.keys(err?.keyValue || {})[0] ||
        '';
    if (keyField && DUPLICATE_FIELD_MESSAGES[keyField]) {
        return DUPLICATE_FIELD_MESSAGES[keyField];
    }
    const msg = String(err?.message || '');
    for (const [field, friendlyMsg] of Object.entries(DUPLICATE_FIELD_MESSAGES)) {
        if (msg.includes(`index: ${field}_`) || msg.includes(`dup key: { ${field}:`)) {
            return friendlyMsg;
        }
    }
    return keyField
        ? `A record with this ${keyField} already exists.`
        : 'A duplicate record already exists.';
};

export const errorHandler = (err, req, res, next) => {
    const isProduction = env.NODE_ENV === 'production';

    if (err?.code === 11000 || err?.code === 11001) {
        return res.status(409).json({
            success: false,
            message: formatDuplicateKeyError(err)
        });
    }

    if (err?.name === 'ValidationError') {
        const firstMsg = Object.values(err.errors || {})[0]?.message || 'Validation failed. Please check your input.';
        return res.status(400).json({
            success: false,
            message: firstMsg
        });
    }

    if (err?.name === 'CastError') {
        return res.status(400).json({
            success: false,
            message: 'Invalid identifier format.'
        });
    }

    const statusCode = err.statusCode || err.status || (res.statusCode !== 200 ? res.statusCode : 500);

    console.error(`[Error] ${err.message}`);

    const safeMessage = isProduction && statusCode >= 500
        ? 'Internal server error'
        : err.message;

    const payload = {
        success: false,
        message: safeMessage,
    };
    if (!isProduction) {
        payload.stack = err.stack;
    }

    res.status(statusCode).json(payload);
};
