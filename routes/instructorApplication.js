const express = require('express');
const router = express.Router();
const {
  protect,
  authorize,
  requireFirebaseIdentity,
  requireVerifiedInstructorApplication
} = require('../middleware/auth');
const scanFile = require('../middleware/scanFile');
const { uploadLectureVideo, handleDynamicUploadError } = require('../middleware/uploadDynamic');
const {
  registerInstructor,
  verifyInstructorEmail,
  generateAgreement,
  saveIntroVideo,
  getPendingApplications,
  approveApplication,
  rejectApplication,
  deleteIncompleteApplication,
  uploadIntroVideo
} = require('../controllers/instructorApplication');

// Instructor onboarding — Firebase identity required (email may be unverified at Step 1/2)
router.post('/register-instructor', requireFirebaseIdentity, registerInstructor);
router.post('/verify-instructor-email', requireFirebaseIdentity, verifyInstructorEmail);
// NOTE: /resend-instructor-otp removed — verification email is sent by Firebase (client-side).
router.delete('/instructor-application', requireFirebaseIdentity, deleteIncompleteApplication);

// Instructor application steps — require verified Firebase identity + verified application
router.post('/instructor/generate-agreement', requireVerifiedInstructorApplication, generateAgreement);
router.post('/instructor/save-intro-video', requireVerifiedInstructorApplication, saveIntroVideo);
// Uses uploadDynamic (memoryStorage when USE_YOUTUBE=true, USE_LOCAL_STORAGE=false).
// Auth guard runs before multer so unauthorized requests never upload a file.
router.post('/instructor/upload-intro-video', requireVerifiedInstructorApplication, uploadLectureVideo.single('video'), scanFile, uploadIntroVideo, handleDynamicUploadError);

// Admin routes
router.get('/admin/instructor-applications', protect, authorize('admin'), getPendingApplications);
router.put('/admin/instructor-applications/:id/approve', protect, authorize('admin'), approveApplication);
router.put('/admin/instructor-applications/:id/reject', protect, authorize('admin'), rejectApplication);

module.exports = router;
