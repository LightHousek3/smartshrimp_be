const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const config = require('../config');
const prisma = require('../config/prisma');
const { ApiError } = require('../utils');
const { httpStatus, messages, ACCOUNT_STATUS } = require('../constants');

const PUBLIC_ACCOUNT_SELECT = {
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

/**
 * Derive the value used to store and look up refresh tokens without persisting the original
 * credential.
 */
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Bind access credentials to the session that owns their refresh token.
 */
const generateAccessToken = (account, sessionId) => {
    const payload = {
        sub: account.id,
        sid: sessionId,
        role: account.role,
        type: 'access',
    };

    return jwt.sign(payload, config.jwt.accessSecret, {
        expiresIn: config.jwt.accessExpiration,
    });
};

/**
 * Rotate the refresh credential without changing the device session or its push registration.
 */
const issueCredentials = (account, deviceId, sessionId) => {
    const payload = {
        sub: account.id,
        type: 'refresh',
        sid: sessionId,
        deviceId,
        jti: crypto.randomUUID(),
    };
    const token = jwt.sign(payload, config.jwt.refreshSecret, {
        expiresIn: config.jwt.refreshExpiration,
    });
    const decoded = jwt.decode(token);
    return {
        tokens: { accessToken: generateAccessToken(account, sessionId), refreshToken: token },
        credential: { tokenHash: hashToken(token), expiresAt: new Date(decoded.exp * 1000) },
    };
};

/** Create a new device session atomically with login or password changes. */
const generateAuthTokens = async (account, deviceId, database, pushRegistration) => {
    const sessionId = crypto.randomUUID();
    const { tokens, credential } = issueCredentials(account, deviceId, sessionId);
    // One active session per account/device; old rows are retained for traceability.
    await database.refreshToken.updateMany({
        where: {
            accountId: account.id,
            deviceId,
            revokedAt: null,
        },
        data: { revokedAt: new Date() },
    });

    await database.refreshToken.create({
        data: {
            id: sessionId,
            accountId: account.id,
            deviceId,
            ...credential,
            ...pushRegistration,
        },
    });

    return tokens;
};

/**
 * Rotate a valid device session atomically so only one request can consume the old refresh token.
 */
const refreshAuthTokens = async (refreshToken) => {
    if (!refreshToken) {
        throw new ApiError(httpStatus.UNAUTHORIZED, messages.AUTH.INVALID_REFRESH_TOKEN);
    }

    let decoded;
    try {
        decoded = jwt.verify(refreshToken, config.jwt.refreshSecret);
    } catch (error) {
        if (error instanceof jwt.JsonWebTokenError) {
            throw new ApiError(httpStatus.UNAUTHORIZED, messages.AUTH.INVALID_REFRESH_TOKEN);
        }
        throw error;
    }

    if (decoded.type !== 'refresh' || !decoded.sub || !decoded.deviceId) {
        throw new ApiError(httpStatus.UNAUTHORIZED, messages.AUTH.INVALID_REFRESH_TOKEN);
    }

    const tokenHash = hashToken(refreshToken);
    // The hash lookup also upgrades refresh credentials issued before session IDs were embedded.
    const session = await prisma.refreshToken.findUnique({
        where: { tokenHash },
        include: { account: { select: PUBLIC_ACCOUNT_SELECT } },
    });
    if (
        !session || session.accountId !== decoded.sub ||
        session.deviceId !== decoded.deviceId.toLowerCase() ||
        (decoded.sid && session.id !== decoded.sid) || session.revokedAt ||
        session.expiresAt <= new Date() || session.account.status !== ACCOUNT_STATUS.ACTIVE
    ) {
        throw ApiError.unauthorized(messages.AUTH.INVALID_REFRESH_TOKEN);
    }

    const { tokens, credential } = issueCredentials(session.account, session.deviceId, session.id);
    const result = await prisma.refreshToken.updateMany({
        where: {
            id: session.id,
            tokenHash,
            revokedAt: null,
            expiresAt: { gt: new Date() },
            account: { status: ACCOUNT_STATUS.ACTIVE },
        },
        data: credential,
    });
    if (result.count !== 1) throw ApiError.unauthorized(messages.AUTH.INVALID_REFRESH_TOKEN);
    return { ...tokens, account: session.account };
};

/**
 * Revoke the same login session even when a concurrent refresh has changed its token hash.
 */
const revokeRefreshToken = async (refreshToken) => {
    let decoded;
    try {
        decoded = jwt.verify(refreshToken, config.jwt.refreshSecret);
    } catch (error) {
        if (error instanceof jwt.JsonWebTokenError) return;
        throw error;
    }
    if (decoded.type !== 'refresh' || !decoded.sub || !decoded.deviceId) return;
    await prisma.refreshToken.updateMany({
        where: {
            ...(decoded.sid ? { id: decoded.sid } : { tokenHash: hashToken(refreshToken) }),
            accountId: decoded.sub,
            deviceId: decoded.deviceId.toLowerCase(),
            revokedAt: null,
        },
        data: { revokedAt: new Date() },
    });
};

/**
 * Revoke every active refresh token for an account.
 * Uses the supplied database client when called inside a transaction.
 */
const revokeAllAccountTokens = async (accountId, database = prisma) => {
    await database.refreshToken.updateMany({
        where: { accountId, revokedAt: null },
        data: { revokedAt: new Date() },
    });
};

module.exports = {
    generateAuthTokens,
    refreshAuthTokens,
    revokeRefreshToken,
    revokeAllAccountTokens,
    hashToken,
};
