const { validationResult } = require('express-validator');
const sanitizeHtml = require('sanitize-html');
const User = require('../models/User');

const { sha256 } = require('../utils/cryptoUtil');
const { isDisposableEmail } = require('../utils/disposableEmail');
const { verifyFirebaseToken } = require('../config/firebase');

const cleanAlpha = (s, max = 20) => {
  if (typeof s !== 'string') return undefined;
  const sanitized = sanitizeHtml(s, { allowedTags: [], allowedAttributes: {} });
  const onlyLetters = sanitized.replace(/[^\p{L}\s]/gu, '');
  return onlyLetters.trim().slice(0, max);
};

// @desc    Login or register via Firebase token
// @route   POST /api/auth/firebase-login
// @access  Public
exports.firebaseLogin = async (req, res) => {
  try {
    const { firebaseToken, role = 'student', ...profileData } = req.body;

    if (!firebaseToken) {
      return res.status(400).json({ success: false, message: 'Firebase token is required' });
    }

    // Verify token
    const decodedToken = await verifyFirebaseToken(firebaseToken);
    if (!decodedToken) {
      return res.status(401).json({ success: false, message: 'Invalid Firebase token' });
    }

    const { uid, email, email_verified } = decodedToken;

    if (!email_verified) {
      return res.status(403).json({ success: false, message: 'Please verify your email address before logging in.', step: 'email_verification' });
    }

    // Find user by Firebase UID or Email
    let user = await User.findByFirebaseUid(uid);

    if (!user) {
      user = await User.findActiveByEmail(email);
      if (user) {
        // Link existing user to Firebase UID (if not linked)
        if (!user.firebaseUid) {
          user.firebaseUid = uid;
          user.isEmailVerified = true;
          // Optionally unset password here if we trust this email match
          user.password = undefined;
          await user.save();
        }
      } else {
        // Create new user
        
        if (isDisposableEmail(email)) {
          return res.status(400).json({ success: false, message: 'Disposable emails not allowed.' });
        }

        // Validate required profile data for new users
        if (!profileData.name || !profileData.phone) {
          return res.status(400).json({
            success: false,
            message: 'Name and phone are required for new registration',
            requireProfileData: true
          });
        }

        // Validate phone number format
        const cleanPhone = profileData.phone.replace(/\s/g, '');
        const phoneRegex = /^09\d{8}$/;
        if (!phoneRegex.test(cleanPhone)) {
          return res.status(400).json({
            success: false,
            message: 'Phone number must start with 09 and contain exactly 10 digits (e.g., 0912345678)'
          });
        }

        const safeCountry = cleanAlpha(profileData.country);
        const safeCity = cleanAlpha(profileData.city);
        const safeSchool = cleanAlpha(profileData.school);

        user = await User.create({
          firebaseUid: uid,
          email,
          name: profileData.name,
          phone: cleanPhone,
          country: safeCountry,
          city: safeCity,
          school: safeSchool,
          role,
          instructorStatus: role === 'instructor' ? 'pending' : 'approved',
          isEmailVerified: true
        });
      }
    }

    // Sync isEmailVerified from Firebase token (handles verification after initial registration)
    if (user.isEmailVerified !== email_verified) {
      user.isEmailVerified = email_verified;
      await user.save();
    }

    // Check account status
    if (user.isDeleted || user.status === 'deleted') {
      return res.status(403).json({ success: false, message: 'Account deleted.', isDeleted: true });
    }
    if (user.status === 'banned' || user.isBanned) {
      return res.status(403).json({ success: false, message: 'Account banned.', isBanned: true });
    }

    // Instructor specific checks
    if (user.role === 'instructor') {
      const InstructorApplication = require('../models/InstructorApplication');
      const application = await InstructorApplication.findOne({ email: user.email });
      if (application && application.status === 'pending_review') {
        if (!application.agreementPdfUrl) {
          return res.status(403).json({ success: false, message: 'Complete agreement.', redirectTo: '/register/instructor/agreement', step: 'agreement' });
        }
        if (!application.introVideoUrl) {
          return res.status(403).json({ success: false, message: 'Submit intro video.', redirectTo: '/register/instructor/intro-video', step: 'intro_video' });
        }
        return res.status(403).json({ success: false, message: 'Application under review.', redirectTo: '/instructor/pending-approval', step: 'pending_approval' });
      }
      if (user.instructorStatus !== 'approved') {
        return res.status(403).json({ success: false, message: 'Pending admin approval.', step: 'pending_approval' });
      }
    }

    // 2FA gating for admin/instructor
    if ((user.role === 'admin' || user.role === 'instructor') && user.twoFactorEnabled) {
      // Logic for 2FA goes here... returning a short-lived token to ask for 2FA code
      // If trusted device cookie exists, bypass 2FA
      const baseName = process.env.TD_COOKIE_NAME || 'tdid';
      const perUserName = `${baseName}_${user._id}`;
      const perUserRaw = req.cookies && req.cookies[perUserName];
      const legacyRaw = req.cookies && req.cookies[baseName];
      const raw = perUserRaw || legacyRaw || null;
      
      let isTrusted = false;
      if (raw && Array.isArray(user.trustedDevices)) {
        const hash = sha256(raw);
        const now = Date.now();
        isTrusted = user.trustedDevices.some(d => String(d.tokenHash) === hash && (!d.expiresAt || new Date(d.expiresAt).getTime() > now));
      }

      if (!isTrusted) {
        const secret = process.env.JWT_SECRET || (process.env.NODE_ENV !== 'production' ? 'development-insecure-secret' : null);
        const twoFactorSession = require('jsonwebtoken').sign({ id: user._id, twofa: true, firebaseToken }, secret, { expiresIn: '10m' });
        return res.json({ success: true, requires2FA: true, twoFactorSession });
      }
    }

    const restrictions = user.role === 'student' ? (user.suspensionRestrictions || {}) : user.role === 'instructor' ? (user.instructorSuspensionRestrictions || {}) : {};

    res.json({
      success: true,
      token: firebaseToken, // Return the same Firebase token to maintain frontend compatibility
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        country: user.country,
        city: user.city,
        school: user.school,
        role: user.role,
        instructorStatus: user.instructorStatus,
        avatar: user.avatar,
        preferences: user.preferences,
        isEmailVerified: user.isEmailVerified,
        status: user.status || 'active',
        isSuspended: user.isSuspended || false,
        suspensionReason: user.suspensionReason,
        restrictions,
        twoFactorEnabled: !!user.twoFactorEnabled,
        firebaseLinked: !!user.firebaseUid
      }
    });

  } catch (error) {
    console.error('Firebase login error:', error);
    res.status(500).json({ success: false, message: 'Server error during login' });
  }
};

// @desc    Check if email domain is disposable/temporary
// @route   GET /api/auth/check-email-domain?email=...
// @access  Public
exports.checkEmailDomain = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array(),
        isDisposable: false
      });
    }

    const { email } = req.query;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required',
        isDisposable: false
      });
    }

    const disposable = isDisposableEmail(email);

    return res.json({
      success: true,
      email,
      isDisposable: disposable,
      message: disposable
        ? 'Temporary or disposable emails are not allowed. Please use a valid email address.'
        : 'Email domain is allowed.'
    });
  } catch (error) {
    console.error('checkEmailDomain error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error while checking email domain',
      isDisposable: false
    });
  }
};

// @desc    Get current user
// @route   GET /api/auth/me
// @access  Private
exports.getMe = async (req, res) => {
  try {
    const userDoc = await User.findById(req.user.id).select('-password')
      .populate('enrolledCourses.course', 'name image level')
      .populate('enrolledCourses.group', 'name');

    const user = userDoc ? userDoc.toObject() : null;
    if (user) {
      user.id = user._id;
      if (user.role === 'student') {
        user.restrictions = user.suspensionRestrictions || {};
      } else if (user.role === 'instructor') {
        user.restrictions = user.instructorSuspensionRestrictions || {};
      } else {
        user.restrictions = {};
      }
    }

    res.json({
      success: true,
      user
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Update user profile
// @route   PUT /api/auth/profile
// @access  Private
exports.updateProfile = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array()
      });
    }

    const { name, phone, country, city, school, preferences } = req.body;
    const updateData = {};

    if (name) updateData.name = name;
    // Phone should be updated if provided (even if empty string)
    if (phone !== undefined) {
      updateData.phone = phone;
    }
    if (country !== undefined) {
      updateData.country = cleanAlpha(country);
    }
    if (city !== undefined) {
      updateData.city = cleanAlpha(city);
    }
    if (school !== undefined) {
      updateData.school = cleanAlpha(school);
    }
    if (preferences) updateData.preferences = { ...req.user.preferences, ...preferences };

    console.log('[Update Profile] Updating user:', req.user.id, 'with data:', updateData);

    const userDoc = await User.findByIdAndUpdate(
      req.user.id,
      updateData,
      { new: true, runValidators: true }
    ).select('-password');

    console.log('[Update Profile] User updated successfully. Phone:', userDoc.phone);

    const user = userDoc ? userDoc.toObject() : null;
    if (user) {
      user.id = user._id;
    }

    res.json({
      success: true,
      user
    });
  } catch (error) {
    console.error('[Update Profile] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};
