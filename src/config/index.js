const dotenv = require('dotenv');
const path = require('path');
const { PRODUCTION_PROTOCOL_LIMITS } = require('../constants');

dotenv.config({ path: path.join(__dirname, '../../.env') });

// Fail fast on missing required secrets: without these the app would boot
// and only crash later at runtime (e.g. on the first jwt.sign during login),
// which is much harder to diagnose.
const REQUIRED_ENV_VARS = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'DATABASE_URL'];

const missingEnvVars = REQUIRED_ENV_VARS.filter((name) => {
    const value = process.env[name];
    return !value || value.trim() === '';
});

if (missingEnvVars.length > 0) {
    throw new Error(
        `Missing required environment variables: ${missingEnvVars.join(', ')}. ` +
            'Set them in your .env file or environment before starting the server.',
    );
}

const BASE_URL = (process.env.APP_BASE_URL || '').replace(/\/+$/, '');
const API_PREFIX = `/${(process.env.API_PREFIX || '/api/v1').replace(/^\/+|\/+$/g, '')}`;
const WEB_BASE_URL = (
    process.env.WEB_BASE_URL ||
    (process.env.NODE_ENV !== 'production' ? 'http://localhost:5173' : '')
).replace(/\/+$/, '');
if (!/^https?:\/\//i.test(WEB_BASE_URL)) {
    throw new Error('WEB_BASE_URL must be an absolute HTTP(S) URL; it is required in production.');
}
const webUrl = new URL(WEB_BASE_URL);
if (webUrl.username || webUrl.password || webUrl.search || webUrl.hash) {
    throw new Error('WEB_BASE_URL must not contain credentials, query parameters or a fragment.');
}
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
if (!Number.isSafeInteger(trustProxyHops) || trustProxyHops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a nonnegative integer.');
}

const config = {
    env: process.env.NODE_ENV || 'development',
    port: parseInt(process.env.PORT, 10) || 3000,
    apiPrefix: API_PREFIX,
    trustProxyHops,
    database: { url: process.env.DATABASE_URL },
    redis: {
        url: process.env.REDIS_URL?.trim(),
        rateLimitUrl: process.env.REDIS_RATE_LIMIT_URL?.trim(),
        socketUrl: process.env.REDIS_SOCKET_URL?.trim(),
        keyPrefix: process.env.REDIS_KEY_PREFIX?.trim() || `smartshrimp:${process.env.NODE_ENV || 'development'}`,
    },
    app: {
        backendUrl: BASE_URL || undefined,
        webBaseUrl: WEB_BASE_URL,
    },

    jwt: {
        accessSecret: process.env.JWT_ACCESS_SECRET,
        refreshSecret: process.env.JWT_REFRESH_SECRET,
        accessExpiration: process.env.JWT_ACCESS_EXPIRATION || '15m',
        refreshExpiration: process.env.JWT_REFRESH_EXPIRATION || '7d',
    },

    cookie: {
        refreshTokenName: process.env.REFRESH_TOKEN_COOKIE_NAME || 'refreshToken',
        domain: process.env.COOKIE_DOMAIN || undefined,
        secure:
            process.env.COOKIE_SECURE !== undefined
                ? process.env.COOKIE_SECURE === 'true'
                : process.env.NODE_ENV === 'production',
        sameSite:
            process.env.COOKIE_SAME_SITE ||
            (process.env.NODE_ENV === 'production' ? 'none' : 'lax'),
        refreshTokenMaxAgeMs:
            parseInt(process.env.REFRESH_TOKEN_COOKIE_MAX_AGE_MS, 10) || 7 * 24 * 60 * 60 * 1000,
    },

    cors: {
        origin: process.env.CORS_ORIGIN
            ? process.env.CORS_ORIGIN.split(',')
            : ['http://localhost:3000', 'http://localhost:5173'],
    },

    rateLimit: {
        windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
        max: parseInt(process.env.RATE_LIMIT_MAX, 10) || 100,
        writeWindowMs: parseInt(process.env.RATE_LIMIT_WRITE_WINDOW_MS, 10) || 60 * 1000,
        writeMax: parseInt(process.env.RATE_LIMIT_WRITE_MAX, 10) || 10,
    },

    log: {
        level: process.env.LOG_LEVEL || 'debug',
        dir: process.env.LOG_DIR ?? 'logs',
    },

    email: {
        smtp: {
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT, 10) || 587,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS,
            },
        },
        from: process.env.EMAIL_FROM || 'noreply@smartshrimp.vn',
        verificationExpiresMinutes:
            parseInt(process.env.EMAIL_VERIFICATION_EXPIRES_MINUTES, 10) || 10,
        resendDelaySeconds: parseInt(process.env.EMAIL_RESEND_DELAY_SECONDS, 10) || 60,
        actionTokenExpiresMinutes:
            parseInt(process.env.EMAIL_ACTION_TOKEN_EXPIRES_MINUTES, 10) || 10,
        otpPepper: process.env.OTP_PEPPER || process.env.JWT_REFRESH_SECRET,
        actionTokenPepper: process.env.ACTION_TOKEN_PEPPER || process.env.JWT_REFRESH_SECRET,
    },

    security: {
        bcryptSaltRounds: parseInt(process.env.BCRYPT_SALT_ROUNDS, 10) || 12,
    },

    jobs: {
        shutdownTimeoutMs: 30000,
    },

    productionProtocol: {
        workerIntervalMs: Math.max(
            10000,
            Number(process.env.PRODUCTION_PROTOCOL_WORKER_INTERVAL_MS) || 60000,
        ),
        requestTransactionTimeoutMs: 15000,
        transactionTimeoutMs: 60000,
        biomassMaxAgeHours: PRODUCTION_PROTOCOL_LIMITS.biomassMaxAgeHours,
    },

    ai: {
        serviceUrl: (process.env.AI_SERVICE_URL || '').replace(/\/+$/, ''),
        apiKey: process.env.AI_API_KEY,
        timeoutMs: parseInt(process.env.AI_REQUEST_TIMEOUT_MS, 10) || 120000,
    },

    goong: {
        apiKey: process.env.GOONG_API_KEY,
    },

    ocr: {
        apiKey: (process.env.OCR_GEMINI_API_KEY || '').trim(),
        model: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
        timeoutMs: Math.min(
            60000,
            Math.max(5000, parseInt(process.env.OCR_TIMEOUT_MS, 10) || 45000),
        ),
        dailyLimit: Math.max(1, parseInt(process.env.OCR_DAILY_LIMIT, 10) || 100),
        imageCloudName: (
            process.env.OCR_CLOUDINARY_CLOUD_NAME ||
            process.env.CLOUDINARY_CLOUD_NAME ||
            ''
        ).trim(),
    },

    rag: {
        serviceUrl: (process.env.RAG_SERVICE_URL || '').replace(/\/+$/, ''),
        internalApiKey: process.env.RAG_INTERNAL_API_KEY,
        timeoutMs: parseInt(process.env.RAG_REQUEST_TIMEOUT_MS, 10) || 60000,
        ingestionTimeoutMs: parseInt(process.env.RAG_INGESTION_TIMEOUT_MS, 10) || 300000,
        workerIntervalMs: Math.max(1000, parseInt(process.env.RAG_WORKER_INTERVAL_MS, 10) || 5000),
    },

    cloudinary: {
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        apiKey: process.env.CLOUDINARY_API_KEY,
        apiSecret: process.env.CLOUDINARY_API_SECRET,
    },

    firebase: {
        projectId: (process.env.FIREBASE_PROJECT_ID || '').trim(),
    },
};

module.exports = config;
