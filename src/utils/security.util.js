import crypto from 'crypto';
import path from 'path';
import mongoose from 'mongoose';
import { env } from '../config/env.js';

export const AUTH_COOKIE_NAME = 'lt_session';
const SAFE_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Escapes all special regular-expression characters in user-supplied search strings
 * and caps length to prevent ReDoS and MongoDB regex crashes.
 */
export function escapeRegex(value, maxLength = 100) {
    if (typeof value !== 'string') return '';
    return value.slice(0, maxLength).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Ensures query/body input is a primitive string (neutralizing object operator payloads like {$ne: ...}).
 */
export function safeString(value, fallback = '') {
    return typeof value === 'string' ? value.trim() : fallback;
}

/**
 * Returns a trimmed ObjectId string when valid, otherwise null.
 */
export function safeObjectId(value) {
    if (typeof value !== 'string' && !(value instanceof mongoose.Types.ObjectId)) {
        return null;
    }
    const str = String(value).trim();
    return mongoose.Types.ObjectId.isValid(str) ? str : null;
}

/**
 * Validates sortBy against an explicit allowlist of sortable fields.
 */
export function safeSortField(sortBy, allowedFields = [], defaultField = 'createdAt') {
    if (typeof sortBy !== 'string') return defaultField;
    const trimmed = sortBy.trim();
    return allowedFields.includes(trimmed) ? trimmed : defaultField;
}

/**
 * Prevents CSV / Excel formula injection by prefixing cells beginning with =, +, -, @, tab, or CR.
 */
export function sanitizeSpreadsheetCell(value) {
    if (value === null || value === undefined) return '';
    if (typeof value !== 'string') return value;
    if (/^[\s\u00A0]*[=+\-@\t\r]/.test(value)) {
        return `'${value}`;
    }
    return value;
}

/**
 * Removes MongoDB $-operators, prototype-pollution keys, and caller-specified protected keys.
 */
export function stripDangerousKeys(input, extraDisallowed = []) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {};
    }
    const blocked = new Set([
        '__proto__',
        'constructor',
        'prototype',
        '_id',
        '__v',
        'tokenVersion',
        ...extraDisallowed
    ]);
    const clean = {};
    for (const [key, val] of Object.entries(input)) {
        if (key.startsWith('$') || key.includes('.') || blocked.has(key)) {
            continue;
        }
        if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date) && !(val instanceof mongoose.Types.ObjectId)) {
            clean[key] = stripDangerousKeys(val, []);
        } else {
            clean[key] = val;
        }
    }
    return clean;
}

/**
 * Picks only explicit allowlisted fields from an input object.
 */
export function pickAllowedFields(input, allowedKeys = []) {
    if (!input || typeof input !== 'object') return {};
    const out = {};
    for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
            out[key] = input[key];
        }
    }
    return out;
}

/**
 * Normalizes assigned store/project arrays (ObjectIds, populated docs, or strings) into unique ID strings.
 */
export function extractIdStrings(items = []) {
    if (!Array.isArray(items)) return [];
    const seen = new Set();
    for (const item of items) {
        if (!item) continue;
        const id = typeof item === 'object' && item._id ? String(item._id) : String(item);
        if (id && mongoose.Types.ObjectId.isValid(id)) {
            seen.add(id);
        }
    }
    return Array.from(seen);
}

/**
 * Resolves a filename safely using path.basename across allowed upload directories.
 */
export function resolveSafeUploadPath(baseDirs = [], rawFileName = '') {
    const safeName = path.basename(String(rawFileName || '').trim());
    if (!safeName || safeName === '.' || safeName === '..') {
        return { safeName: '', resolvedPath: null };
    }
    for (const dir of baseDirs) {
        const resolvedBase = path.resolve(dir);
        const candidate = path.resolve(resolvedBase, safeName);
        if (candidate.startsWith(resolvedBase + path.sep)) {
            return { safeName, resolvedPath: candidate };
        }
    }
    return { safeName, resolvedPath: null };
}

/**
 * Parses Cookie header key/value pairs without extra dependencies.
 */
export function parseCookies(cookieHeader = '') {
    const cookies = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (name) {
            try {
                cookies[name] = decodeURIComponent(val);
            } catch {
                cookies[name] = val;
            }
        }
    }
    return cookies;
}

/**
 * Issues an HttpOnly session cookie so web SSE & authenticated browser requests do not leak JWTs in URLs.
 */
export function setAuthCookie(res, token) {
    if (!res || typeof res.cookie !== 'function' || !token) return;
    res.cookie(AUTH_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.NODE_ENV === 'production',
        maxAge: SAFE_COOKIE_MAX_AGE_MS,
        path: '/'
    });
}

export function clearAuthCookie(res) {
    if (!res || typeof res.clearCookie !== 'function') return;
    res.clearCookie(AUTH_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.NODE_ENV === 'production',
        path: '/'
    });
}

/**
 * Computes an HMAC-SHA256 digest for storing and verifying short-lived OTP codes without plaintext storage.
 */
export function hashOtpCode(identifier, code) {
    return crypto
        .createHmac('sha256', env.JWT_SECRET)
        .update(`${String(identifier).toLowerCase()}:${String(code)}`)
        .digest('hex');
}

export function timingSafeEqualHex(a, b) {
    const strA = String(a || '');
    const strB = String(b || '');
    if (!strA || strA.length !== strB.length) return false;
    return crypto.timingSafeEqual(Buffer.from(strA, 'utf8'), Buffer.from(strB, 'utf8'));
}
