const prisma = require('../config/prisma');
const config = require('../config');
const { ApiError } = require('../utils');
const { messages } = require('../constants');

const MAX_WAIT_MS = 2000;

/** Keep serialization retries within the same request budget. */
module.exports = async (work) => {
    const timeout = config.productionProtocol.requestTransactionTimeoutMs;
    const deadline = performance.now() + MAX_WAIT_MS + timeout;

    for (let attempt = 0; attempt < 3; attempt++) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= MAX_WAIT_MS) break;

        try {
            return await prisma.$transaction(work, {
                isolationLevel: 'Serializable',
                maxWait: MAX_WAIT_MS,
                timeout: Math.min(timeout, remaining - MAX_WAIT_MS),
            });
        } catch (error) {
            const conflict =
                error.code === 'P2034' ||
                (error.code === 'P2010' && ['40001', '40P01'].includes(error.meta?.code));
            if (!conflict) throw error;
        }
    }
    throw ApiError.conflict(messages.DISEASE_CASE.CONFLICT);
};
