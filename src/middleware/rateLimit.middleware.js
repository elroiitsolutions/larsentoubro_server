/**
 * Lightweight, zero-dependency fixed-window rate limiter middleware.
 * Protects authentication, OTP, and API endpoints against brute-force,
 * credential stuffing, OTP flooding, and automated abuse.
 */

const stores = new Set();

// Periodically prune expired keys to keep memory bounded
setInterval(() => {
    const now = Date.now();
    for (const store of stores) {
        for (const [key, entry] of store.entries()) {
            if (entry.resetAt <= now) {
                store.delete(key);
            }
        }
    }
}, 5 * 60 * 1000).unref();

export function createRateLimiter({
    windowMs = 15 * 60 * 1000,
    max = 100,
    message = 'Too many requests. Please try again later.',
    keyGenerator = (req) => req.ip || req.socket?.remoteAddress || 'unknown'
} = {}) {
    const hits = new Map();
    stores.add(hits);

    return (req, res, next) => {
        const now = Date.now();
        const key = String(keyGenerator(req));
        let record = hits.get(key);

        if (!record || record.resetAt <= now) {
            record = { count: 0, resetAt: now + windowMs };
            // Guard against unbounded map growth under heavy traffic without wiping active counters
            if (hits.size > 50000) {
                for (const [existingKey, existingEntry] of hits.entries()) {
                    if (existingEntry.resetAt <= now || hits.size > 40000) {
                        hits.delete(existingKey);
                    }
                    if (hits.size <= 40000) break;
                }
            }
            hits.set(key, record);
        }

        record.count += 1;

        const remaining = Math.max(0, max - record.count);
        const retryAfterSec = Math.max(1, Math.ceil((record.resetAt - now) / 1000));

        res.setHeader('X-RateLimit-Limit', String(max));
        res.setHeader('X-RateLimit-Remaining', String(remaining));

        if (record.count > max) {
            res.setHeader('Retry-After', String(retryAfterSec));
            return res.status(429).json({
                success: false,
                message,
                retryAfter: retryAfterSec
            });
        }

        next();
    };
}

// Strict rate limiter for authentication, password login, and OTP endpoints
export const authLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 25,
    message: 'Too many authentication attempts from this IP. Please try again in 15 minutes.'
});

// General API rate limiter
export const apiLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    message: 'Too many requests from this IP. Please slow down.'
});
