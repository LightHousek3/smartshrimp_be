const { authenticate, authorize, optionalAuth, loadActiveSession } = require("./auth.middleware");
const {
  errorConverter,
  errorHandler,
  notFoundHandler,
} = require("./error.middleware");
const validate = require("./validate.middleware");
const { apiLimiter, authLimiter, otpRequestLimiter, writeLimiter, inventoryLabelLimiter } = require("./rateLimiter.middleware");
const { requireIdempotencyKey } = require('./idempotency.middleware');

module.exports = {
  authenticate,
  authorize,
  optionalAuth,
  loadActiveSession,
  errorConverter,
  errorHandler,
  notFoundHandler,
  validate,
  apiLimiter,
  authLimiter,
  otpRequestLimiter,
  writeLimiter,
  inventoryLabelLimiter,
  requireIdempotencyKey,
};
