const { Server } = require('socket.io');
const config = require('../config');
const logger = require('../config/logger');
const prisma = require('../config/prisma');
const { ACCOUNT_ROLE, ACCOUNT_STATUS } = require('../constants');
const { loadActiveSession } = require('../middlewares');
const { openNotificationAdapter } = require('./notificationAdapter');

let io;
let closeAdapter;

/**
 * Address each login separately so revoked sockets stop receiving inbox updates.
 */
const sessionRoom = (sessionId) => `session:${sessionId}`;
const allowedRoles = new Set([
    ACCOUNT_ROLE.TECHNICIAN,
    ACCOUNT_ROLE.EXPERT,
    ACCOUNT_ROLE.FARM_OWNER,
]);

/**
 * Authenticate each connection against the current account and restrict room access to supported
 * roles.
 */
const attachNotificationSocket = (httpServer) => {
    const { adapter, close } = openNotificationAdapter(config.redis?.socketUrl, config.redis?.keyPrefix);
    closeAdapter = close;
    io = new Server(httpServer, {
        cors: { origin: config.cors.origin, credentials: true },
        ...(adapter && { adapter }),
    });

    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token;
            if (typeof token !== 'string' || !token) {
                throw new Error('Missing access token');
            }
            const session = await loadActiveSession(token);
            if (!allowedRoles.has(session.account.role)) {
                throw new Error('Role cannot receive notifications');
            }
            socket.data.sessionId = session.id;
            next();
        } catch (_) {
            next(new Error('Unauthorized'));
        }
    });

    io.on('connection', (socket) => {
        socket.join(sessionRoom(socket.data.sessionId));
    });

    return io;
};

const closeNotificationAdapter = () => {
    closeAdapter?.();
    closeAdapter = undefined;
    io = undefined;
};

/**
 * Deliver persisted inbox events only to sessions that are still active.
 */
const emitNotification = async (accountId, event, payload) => {
    const socketServer = io;
    if (!socketServer) return;
    try {
        const sessions = await prisma.refreshToken.findMany({
            where: {
                accountId,
                revokedAt: null,
                expiresAt: { gt: new Date() },
                account: { status: ACCOUNT_STATUS.ACTIVE },
            },
            select: { id: true },
        });
        if (sessions.length && io === socketServer) {
            socketServer.to(sessions.map(({ id }) => sessionRoom(id))).emit(event, payload);
        }
    } catch (_) {
        // The notification is already persisted; a transport failure must not fail the committed mutation.
        logger.warn('Realtime notification delivery failed; notification remains available via API.');
    }
};

module.exports = { attachNotificationSocket, closeNotificationAdapter, emitNotification };
