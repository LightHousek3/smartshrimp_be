const Joi = require('joi');
const {
    fullNameField,
    passwordField,
    vietnamesePhoneField,
    emailField,
} = require('./accountFields.validator');

const email = emailField();

const actionToken = Joi.string()
    .trim()
    .pattern(/^[A-Za-z0-9_-]+$/)
    .messages({ 'string.pattern.base': 'Phiên xác thực không hợp lệ' })
    .min(32)
    .max(128)
    .label('Phiên xác thực')
    .required();

const newPassword = passwordField();

const login = {
    body: Joi.object().keys({
        email,
        password: passwordField({ minimumLength: 1 }),
        deviceId: Joi.string().uuid({ version: 'uuidv4' }).lowercase().label('Mã thiết bị').required(),
    }),
};

const requestOtp = {
    body: Joi.object().keys({ email }),
};

const verifyOtp = {
    body: Joi.object().keys({
        email,
        code: Joi.string()
            .label('Mã OTP')
            .pattern(/^\d{6}$/)
            .messages({ 'string.pattern.base': 'Mã OTP phải gồm đúng 6 chữ số' })
            .required(),
    }),
};

const activateAccount = {
    body: Joi.object().keys({
        actionToken,
        fullName: fullNameField({ required: true }),
        phone: vietnamesePhoneField({ allowNull: true }),
        password: newPassword,
    }),
};

const resetPassword = {
    body: Joi.object().keys({
        actionToken,
        password: newPassword,
    }),
};

const tokenBody = {
    body: Joi.object().keys({
        refreshToken: Joi.string().trim().max(4096).label('Phiên đăng nhập'),
    }),
};

module.exports = {
    login,
    logout: tokenBody,
    refreshTokens: tokenBody,
    requestOtp,
    verifyOtp,
    activateAccount,
    resetPassword,
};
