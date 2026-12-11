import { env } from '../config/env.js';

export const errorHandler = (err, req, res, next) => {
    const statusCode = err.statusCode || err.status || (res.statusCode !== 200 ? res.statusCode : 500);
    const isProduction = env.NODE_ENV === 'production';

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
