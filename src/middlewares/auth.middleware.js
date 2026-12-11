const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../config/prisma');
const { ApiError } = require('../utils');
const { messages, ACCOUNT_STATUS } = require('../constants');

const AUTHENTICATED_ACCOUNT_SELECT = {
    id: true,
    email: true,
    phone: true,
    fullName: true,
    avatarUrl: true,
    role: true,
    status: true,
    managedByOwnerId: true,
    activatedAt: true,
    lastLoginAt: true,
    createdAt: true,
    updatedAt: true,
};

const getBearerToken = (authorization) => {
    const [scheme, token] = (authorization || '').split(' ');
    return scheme === 'Bearer' && token ? token : null;
};

const loadActiveSession = async (token) => {
    const decoded = jwt.verify(token, config.jwt.accessSecret);
    if (decoded.type !== 'access' || !decoded.sub || !decoded.sid) {
        throw new jwt.JsonWebTokenError('Invalid access token');
    }

    const session = await prisma.refreshToken.findUnique({
        where: { id: decoded.sid },
        select: {
            id: true,
            deviceId: true,
            expiresAt: true,
            revokedAt: true,
            account: { select: AUTHENTICATED_ACCOUNT_SELECT },
        },
    });

    if (!session || session.account.id !== decoded.sub) {
        throw ApiError.unauthorized(messages.AUTH.UNAUTHORIZED);
    }

    if (session.account.status === ACCOUNT_STATUS.BLOCKED) {
        throw ApiError.forbidden(messages.AUTH.ACCOUNT_BLOCKED);
    }

    if (session.account.status !== ACCOUNT_STATUS.ACTIVE) {
        throw ApiError.forbidden(messages.AUTH.ACCOUNT_INACTIVE);
    }

    if (session.revokedAt || session.expiresAt <= new Date()) {
        throw ApiError.unauthorized(messages.AUTH.UNAUTHORIZED);
    }
    return session;
};

const authenticate = async (req, res, next) => {
    try {
        const token = getBearerToken(req.headers.authorization);
        if (!token) {
            throw ApiError.unauthorized(messages.AUTH.UNAUTHORIZED);
        }

        const session = await loadActiveSession(token);
        req.account = session.account;
        req.authSession = { id: session.id, deviceId: session.deviceId };
        next();
    } catch (error) {
        if (error instanceof jwt.TokenExpiredError) {
            return next(ApiError.unauthorized(messages.AUTH.ACCESS_TOKEN_EXPIRED));
        }

        if (error instanceof jwt.JsonWebTokenError) {
            return next(ApiError.unauthorized(messages.AUTH.UNAUTHORIZED));
        }

        return next(error);
    }
};

const authorize =
    (...roles) =>
    (req, res, next) => {
        if (!req.account) {
            return next(ApiError.unauthorized(messages.AUTH.UNAUTHORIZED));
        }

        if (!roles.includes(req.account.role)) {
            return next(ApiError.forbidden(messages.AUTH.FORBIDDEN));
        }

        return next();
    };

const optionalAuth = async (req, res, next) => {
    try {
        const token = getBearerToken(req.headers.authorization);
        if (token) {
            req.account = (await loadActiveSession(token)).account;
        }
    } catch (error) {
        // Optional authentication intentionally ignores invalid credentials.
    }

    next();
};

module.exports = {
    authenticate,
    authorize,
    optionalAuth,
    loadActiveSession,
};
