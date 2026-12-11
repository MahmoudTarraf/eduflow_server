const express = require('express');
const { body, query } = require('express-validator');
const {
  firebaseLogin,
  getMe,
  updateProfile,
  checkEmailDomain
} = require('../controllers/auth');
const { protect, requireStudentNotRestricted } = require('../middleware/auth');
const twoFactor = require('../controllers/twoFactor');
const cookieParser = require('cookie-parser');

const router = express.Router();

// @desc    Login or register via Firebase token
// @route   POST /api/auth/firebase-login
// @access  Public
router.post('/firebase-login', [
  body('firebaseToken').notEmpty().withMessage('Firebase token is required')
], firebaseLogin);

// @desc    Check if an email domain is disposable/temporary
// @route   GET /api/auth/check-email-domain?email=...
// @access  Public
router.get('/check-email-domain', [
  query('email').isEmail().withMessage('Please enter a valid email')
], checkEmailDomain);

// @desc    Get current user
// @route   GET /api/auth/me
// @access  Private
router.get('/me', protect, getMe);

// @desc    Update user profile
// @route   PUT /api/auth/profile
// @access  Private
router.put('/profile', protect, requireStudentNotRestricted('changeProfile'), [
  body('name').optional().trim().isLength({ min: 2 }).withMessage('Name must be at least 2 characters'),
  body('phone')
    .optional({ checkFalsy: true })
    .trim()
    .notEmpty().withMessage('Phone number cannot be empty')
    .matches(/^09\d{8}$/).withMessage('Phone number must start with 09 and be exactly 10 digits'),
  body('country').optional({ checkFalsy: true }).trim().isLength({ max: 20 }).withMessage('Country cannot exceed 20 characters').matches(/^[\p{L}\s]+$/u).withMessage('Country can only contain letters and spaces'),
  body('city').optional({ checkFalsy: true }).trim().isLength({ max: 20 }).withMessage('City cannot exceed 20 characters').matches(/^[\p{L}\s]+$/u).withMessage('City can only contain letters and spaces'),
  body('school').optional({ checkFalsy: true }).trim().isLength({ max: 20 }).withMessage('School cannot exceed 20 characters').matches(/^[\p{L}\s]+$/u).withMessage('School can only contain letters and spaces')
], updateProfile);

// 2FA routes (admin/instructor only)
router.post('/2fa/setup', protect, twoFactor.setup);
router.post('/2fa/verify-setup', protect, twoFactor.verifySetup);
router.post('/2fa/disable', protect, twoFactor.disable);
router.get('/2fa/devices', protect, twoFactor.listTrustedDevices);
router.delete('/2fa/devices/:id', protect, twoFactor.revokeTrustedDevice);

// Login 2FA completion
router.post('/login-2fa', twoFactor.login2FA);

module.exports = router;
