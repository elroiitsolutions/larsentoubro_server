import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { errorHandler } from './middleware/error.middleware.js';
import { apiLimiter } from './middleware/rateLimit.middleware.js';
import { env } from './config/env.js';
import routes from './routes/index.js';

const app = express();

// Trust first reverse-proxy hop (Nginx / ALB / Cloudflare) so req.ip reflects client IP
app.set('trust proxy', 1);

// Allowed CORS origins (comma-separated via CORS_ORIGINS env var)
const configuredOrigins = env.CORS_ORIGINS
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

// Security and utility middlewares
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'none'"],
            frameAncestors: ["'none'"]
        }
    },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' }
}));
app.use(cors({
    origin: (origin, callback) => {
        // Allow non-browser / same-origin / native mobile requests with no Origin header
        if (!origin) return callback(null, true);

        if (configuredOrigins.includes(origin)) {
            return callback(null, true);
        }

        // In development, allow local dev servers and LAN Expo preview origins
        if (env.NODE_ENV !== 'production') {
            if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)(:\d+)?$/i.test(origin)) {
                return callback(null, true);
            }
        }

        return callback(new Error('CORS policy: Origin not allowed'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Poll-Secret']
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Health check endpoint
app.get('/ping', (req, res) => {
    res.status(200).json({ message: 'pong' });
});

// Apply rate limiting and mount API Routes
app.use('/api', apiLimiter, routes);

// 404 Handler
app.use((req, res, next) => {
    res.status(404).json({ success: false, message: 'Route not found' });
});

// Global Error Handler
app.use(errorHandler);

export default app;
