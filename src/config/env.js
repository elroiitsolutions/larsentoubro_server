// Load environment variables (.env)
try {
    const { default: dotenv } = await import('dotenv');
    dotenv.config();
} catch {
    if (typeof process.loadEnvFile === 'function') {
        try {
            process.loadEnvFile();
        } catch {
            // .env file may not exist or is already loaded
        }
    }
}

const KNOWN_INSECURE_SECRETS = new Set([
    'super_secret_lt_key_2026',
    'secret',
    'jwt_secret',
    'changeme',
    'default_secret',
    'password',
    '123456',
    '12345678',
    'admin'
]);

/**
 * Validates the JWT_SECRET based on the current environment.
 * In production, strictly enforces presence, uniqueness (rejecting known defaults),
 * and a minimum entropy length of 32 characters (256 bits).
 *
 * @param {string} secret
 * @param {string} nodeEnv
 * @returns {string} validated secret
 */
export function validateJwtSecret(secret, nodeEnv = process.env.NODE_ENV || 'development') {
    const isProduction = nodeEnv.toLowerCase() === 'production';
    const trimmedSecret = (secret || '').trim();

    if (isProduction) {
        if (!trimmedSecret) {
            const errorMsg = '[FATAL SECURITY ERROR] JWT_SECRET is not set in production. The server refuses to start without a secure secret.';
            console.error('\x1b[31m%s\x1b[0m', errorMsg);
            throw new Error(errorMsg);
        }

        if (KNOWN_INSECURE_SECRETS.has(trimmedSecret.toLowerCase())) {
            const errorMsg = '[FATAL SECURITY ERROR] JWT_SECRET is set to a known public/default secret. The server refuses to start in production with an insecure secret.';
            console.error('\x1b[31m%s\x1b[0m', errorMsg);
            throw new Error(errorMsg);
        }

        if (trimmedSecret.length < 32) {
            const errorMsg = `[FATAL SECURITY ERROR] JWT_SECRET is too short (${trimmedSecret.length} characters). It must be at least 32 characters long in production for HMAC-SHA256 security.`;
            console.error('\x1b[31m%s\x1b[0m', errorMsg);
            throw new Error(errorMsg);
        }

        return trimmedSecret;
    }

    // Development or test environment
    if (!trimmedSecret || KNOWN_INSECURE_SECRETS.has(trimmedSecret.toLowerCase())) {
        console.warn('\x1b[33m%s\x1b[0m', '[SECURITY WARNING] Using an insecure or default JWT_SECRET for development.');
        console.warn('\x1b[33m%s\x1b[0m', '[SECURITY WARNING] Set a strong, unique JWT_SECRET (>= 32 characters) for staging and production.');
        return trimmedSecret || 'dev_only_jwt_secret_not_for_production_use_minimum_32_chars';
    }

    return trimmedSecret;
}

const nodeEnv = process.env.NODE_ENV || 'development';

export const env = {
    PORT: process.env.PORT || 3000,
    MONGO_URI: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/lt',
    NODE_ENV: nodeEnv,
    JWT_SECRET: validateJwtSecret(process.env.JWT_SECRET, nodeEnv),
    CORS_ORIGINS: process.env.CORS_ORIGINS || '',
    ALLOW_DEV_OTP: process.env.ALLOW_DEV_OTP === 'true',
    SMTP_HOST: process.env.SMTP_HOST || '',
    SMTP_PORT: parseInt(process.env.SMTP_PORT || '587', 10),
    SMTP_SECURE: process.env.SMTP_SECURE === 'true',
    SMTP_USER: process.env.SMTP_USER || '',
    SMTP_PASS: process.env.SMTP_PASS || '',
    SMTP_FROM: process.env.SMTP_FROM || 'L&T Equipment Portal <no-reply@larsentoubro.com>',
    SMS_API_KEY: process.env.SMS_API_KEY || '',
    SMS_PROVIDER: process.env.SMS_PROVIDER || 'mock',
    SMS_SENDER_ID: process.env.SMS_SENDER_ID || ''
};
