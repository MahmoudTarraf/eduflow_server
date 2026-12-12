const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const InstructorApplication = require('../models/InstructorApplication');
const User = require('../models/User');
const AdminSettings = require('../models/AdminSettings');
const { sendEmail } = require('../utils/sendEmail');
const { isDisposableEmail } = require('../utils/disposableEmail');
const { constructUploadPath, constructFileUrl, constructClientUrl } = require('../utils/urlHelper');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const { isPasswordStrong } = require('../utils/passwordStrength');

// @desc    Register instructor (Step 1) - stores the profile and links the Firebase UID.
//          The Firebase account is created client-side; email verification is handled by
//          Firebase (sendEmailVerification), not by a server-sent OTP.
// @route   POST /api/auth/register-instructor
// @access  Private (Firebase identity required; email may be unverified at this stage)
exports.registerInstructor = async (req, res) => {
  try {
    const { name, phone, country, expertise, profilePhoto } = req.body;
    const firebaseEmail = req.firebase?.email;
    const firebaseUid = req.firebase?.uid;
    const tokenVerified = req.firebase?.email_verified === true;

    if (!firebaseEmail || !firebaseUid) {
      return res.status(401).json({
        success: false,
        message: 'Not authorized: missing Firebase identity'
      });
    }

    if (isDisposableEmail(firebaseEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Disposable or temporary email addresses are not allowed. Please use a real email address.'
      });
    }

    // If a full User already exists for this email, surface resume/conflict state
    const existingUser = await User.findActiveByEmail(firebaseEmail);
    if (existingUser) {
      if (existingUser.role === 'instructor' && existingUser.instructorStatus === 'approved') {
        return res.status(200).json({
          success: true,
          isExisting: true,
          alreadyApproved: true,
          emailVerified: true,
          registrationProgress: 5,
          status: 'approved',
          name: existingUser.name,
          message: 'Your instructor account has already been approved. Please log in.'
        });
      }
      return res.status(400).json({
        success: false,
        message: 'A user with this email already exists'
      });
    }

    let application = await InstructorApplication.findOne({ email: firebaseEmail });
    const isExisting = !!application;

    if (!application) {
      application = await InstructorApplication.create({
        name,
        email: firebaseEmail,
        firebaseUid,
        phone,
        country,
        expertise,
        profilePhoto,
        emailVerified: tokenVerified,
        registrationProgress: tokenVerified ? 2 : 1
      });
    } else {
      // Idempotent upsert: refresh profile fields and link the Firebase UID.
      // Never regress a verified application back to unverified.
      application.name = name || application.name;
      application.phone = phone || application.phone;
      application.country = country || application.country;
      if (Array.isArray(expertise) && expertise.length) application.expertise = expertise;
      if (profilePhoto) application.profilePhoto = profilePhoto;
      application.firebaseUid = firebaseUid;
      if (tokenVerified) {
        application.emailVerified = true;
        application.registrationProgress = Math.max(application.registrationProgress || 1, 2);
      }
      await application.save();
    }

    // Notify admins that pending instructor application counts changed
    try {
      const io = req.app.get('io');
      if (io) {
        const { emitPendingSummaryUpdate } = require('./adminDashboard');
        await emitPendingSummaryUpdate(io);
      }
    } catch (e) {
      console.error('Failed to emit pending summary update after instructor registration:', e.message);
    }

    res.status(isExisting ? 200 : 201).json({
      success: true,
      isExisting,
      registrationProgress: application.registrationProgress,
      emailVerified: application.emailVerified,
      status: application.status,
      name: application.name,
      message: application.emailVerified
        ? 'Email verified. Continue with your application.'
        : 'Application created. Please check your email to verify your address.'
    });
  } catch (error) {
    console.error('Register instructor error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

// @desc    Confirm instructor email verification (Step 2)
//          Re-validates the Firebase ID token server-side. The client must have completed
//          Firebase email verification (reload() => emailVerified) before calling this.
// @route   POST /api/auth/verify-instructor-email
// @access  Private (Firebase identity required; token must be email-verified)
exports.verifyInstructorEmail = async (req, res) => {
  try {
    const firebaseEmail = req.firebase?.email;

    if (!firebaseEmail) {
      return res.status(401).json({
        success: false,
        message: 'Not authorized: missing Firebase identity'
      });
    }

    if (req.firebase.email_verified !== true) {
      return res.status(403).json({
        success: false,
        message: 'Please verify your email first',
        step: 'verify'
      });
    }

    const application = await InstructorApplication.findOne({ email: firebaseEmail });

    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'Application not found'
      });
    }

    // Idempotent: already-verified accounts succeed without side effects.
    if (!application.emailVerified) {
      application.emailVerified = true;
      application.emailVerificationOTP = undefined;
      application.emailVerificationExpires = undefined;
      application.otpAttempts = 0;
      application.otpLockedUntil = undefined;
      if (!application.firebaseUid) {
        application.firebaseUid = req.firebase.uid;
      }
      application.registrationProgress = Math.max(application.registrationProgress || 1, 2);
      await application.save();
    }

    // Notify admins that pending instructor application counts changed
    try {
      const io = req.app.get('io');
      if (io) {
        const { emitPendingSummaryUpdate } = require('./adminDashboard');
        await emitPendingSummaryUpdate(io);
      }
    } catch (e) {
      console.error('Failed to emit pending summary update after email verification:', e.message);
    }

    res.json({
      success: true,
      message: 'Email verified successfully',
      registrationProgress: application.registrationProgress
    });
  } catch (error) {
    console.error('Verify instructor email error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// NOTE: Server-side OTP resend removed. Email verification is handled by Firebase
// (sendEmailVerification on the client); there is no OTP resend endpoint anymore.

// @desc    Generate instructor agreement PDF (Step 3)
// @route   POST /api/instructor/generate-agreement
// @access  Private (verified instructor applicant; resolved from Firebase token)
exports.generateAgreement = async (req, res) => {
  try {
    const { signature } = req.body;
    const application = req.instructorApplication;
    const email = application.email;
    const name = application.name;

    if (!signature) {
      return res.status(400).json({
        success: false,
        message: 'Signature is required'
      });
    }

    // Get platform settings from AdminSettings
    const settings = await AdminSettings.getSettings();
    const platformName = settings.platformName || 'EduFlow Academy';
    const platformEmail = settings.platformEmail || '';
    const platformCommission = settings.platformRevenuePercentage || 30;
    const instructorCommission = settings.instructorRevenuePercentage || 70;
    const agreementText = settings.agreementText || '';

    // Generate PDF into memory buffer (no disk writes)
    const doc = new PDFDocument({ margin: 50 });
    const { PassThrough } = require('stream');
    const pdfChunks = [];
    const passThrough = new PassThrough();
    passThrough.on('data', chunk => pdfChunks.push(chunk));

    doc.pipe(passThrough);

    // Add logo if available
    if (settings.logoUrl) {
      try {
        const logoPath = path.join(__dirname, '..', settings.logoUrl);
        if (fs.existsSync(logoPath)) {
          doc.image(logoPath, 50, 45, { width: 100 });
          doc.moveDown(3);
        }
      } catch (err) {
        console.error('Error adding logo to PDF:', err);
      }
    }

    // PDF Header
    doc.fontSize(24).fillColor('#4F46E5').text(`${platformName.toUpperCase()} INSTRUCTOR AGREEMENT`, { align: 'center' });
    doc.fillColor('#000000');
    doc.moveDown();
    doc.fontSize(10).text(`Date: ${new Date().toLocaleDateString()}`, { align: 'right' });
    doc.fontSize(10).text(`Platform Email: ${platformEmail || 'N/A'}`, { align: 'right' });
    doc.moveDown(2);

    // Parties Information
    doc.fontSize(12).fillColor('#1F2937').text('PLATFORM (FIRST PARTY)', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#000000');
    doc.text(`Name: ${platformName}`);
    doc.text(`Email: ${platformEmail || 'N/A'}`);
    doc.moveDown(1.5);

    doc.fontSize(12).fillColor('#1F2937').text('INSTRUCTOR (SECOND PARTY)', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#000000');
    doc.text(`Name: ${name}`);
    doc.text(`Email: ${email}`);
    doc.moveDown(1.5);

    // Agreement Text
    doc.fontSize(12).fillColor('#1F2937').text('AGREEMENT TERMS', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#000000');

    // Replace placeholders in agreement text
    const finalAgreementText = agreementText
      .replace(/{platformPercentage}/g, platformCommission)
      .replace(/{instructorPercentage}/g, instructorCommission);

    doc.text(finalAgreementText, {
      align: 'justify',
      lineGap: 3
    });
    doc.moveDown(1.5);

    // Revenue Sharing Terms (clear and explicit)
    doc.fontSize(12).fillColor('#1F2937').text('REVENUE SHARING TERMS', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#000000');
    doc.text(`Platform Commission (${platformName} share): ${platformCommission}%`);
    doc.text(`Instructor Share (your share after platform commission): ${instructorCommission}%`);
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#000000').text(
      'For every valid student payment, the platform keeps its commission percentage and you receive the remaining instructor percentage.'
    );
    // Simple illustrative example on a 100,000 SYP payment
    const exampleBase = 100000;
    const platformAmt = Math.round(exampleBase * (platformCommission / 100));
    const instructorAmt = exampleBase - platformAmt;
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor('#374151').text(
      `Example on 100,000 SYP: Payment = 100,000 SYP | Platform ${platformCommission}% = ${platformAmt.toLocaleString()} SYP | Instructor ${instructorCommission}% = ${instructorAmt.toLocaleString()} SYP`
    );
    doc.moveDown(2);

    // Signature Section
    doc.fontSize(12).fillColor('#1F2937').text('SIGNATURES', { underline: true });
    doc.moveDown(0.5);

    // Instructor signature
    doc.fontSize(11).fillColor('#000000').text('Instructor:', { underline: true });
    doc.moveDown(0.3);
    doc.fontSize(16).font('Helvetica-Oblique').fillColor('#4F46E5').text(signature, { indent: 20 });
    doc.font('Helvetica').fillColor('#000000');
    doc.fontSize(10);
    doc.text(`Name: ${name}`);
    doc.text(`Email: ${email}`);
    doc.text(`Date: ${new Date().toLocaleDateString()}`);
    doc.moveDown(1.5);

    // Platform signature (electronic)
    doc.fontSize(11).fillColor('#000000').text('Platform (First Party):', { underline: true });
    doc.moveDown(0.3);
    doc.fontSize(10);
    doc.text(`Platform Name: ${platformName}`);
    doc.text(`Platform Email: ${platformEmail || 'N/A'}`);
    doc.text('This agreement is electronically issued by the platform and considered signed by the authorized representative.');
    doc.moveDown(2);

    // Footer
    doc.fontSize(9).fillColor('#6B7280').text(
      'This is a legally binding agreement. By signing, you accept all terms and conditions.',
      { align: 'center' }
    );

    doc.end();

    // Wait for PDF buffer to complete (no disk writes)
    await new Promise((resolve, reject) => {
      passThrough.on('end', resolve);
      passThrough.on('error', reject);
    });
    const pdfBuffer = Buffer.concat(pdfChunks);

    // Upload PDF to Telegram (or local fallback based on env)
    const fileName = `agreement_${email.replace('@', '_')}_${Date.now()}.pdf`;
    const { getFileProvider } = require('../services/storage');
    const { type: fileProviderType, service: fileService } = getFileProvider();

    // Check if we need to track progress for the PDF upload
    const uploadSessionId = req.body?.uploadSessionId;
    const shouldTrackHostedProgress = fileProviderType === 'telegram' && Boolean(uploadSessionId);
    const totalBytes = pdfBuffer.length;
    const abortController = shouldTrackHostedProgress && typeof AbortController !== 'undefined'
      ? new AbortController()
      : null;
    let jobId = null;

    if (shouldTrackHostedProgress) {
      const { createJob, updateJob, attachJobRuntime, getJob } = require('../services/videoUploadJobs');
      jobId = String(uploadSessionId);

      try {
        createJob({ id: jobId, ownerId: application._id.toString(), totalBytes, replaceIfExists: true });
      } catch (e) {
        if (e?.code === 'UPLOAD_SESSION_CANCELED') {
          return res.status(499).json({ success: false, message: 'Upload canceled' });
        }
        throw e;
      }

      updateJob(jobId, {
        status: 'uploading',
        percent: 0,
        bytesUploaded: 0,
        totalBytes
      });

      attachJobRuntime(jobId, {
        abortController,
        cleanup: async () => { } // Nothing to clean up since it's a buffer
      });

      const job = getJob(jobId);
      if (job?.status === 'canceled' || job?.status === 'canceling' || job?.canceled) {
        return res.status(499).json({ success: false, message: 'Upload canceled' });
      }
    }

    let pdfUrl;
    if (fileProviderType === 'telegram') {
      const telegramResult = await fileService.uploadLessonFile({
        buffer: pdfBuffer,
        originalname: fileName,
        mimetype: 'application/pdf',
        size: pdfBuffer.length
      }, {
        userId: null,
        abortSignal: abortController?.signal,
        onProgress: shouldTrackHostedProgress
          ? ({ uploadedBytes, totalBytes: tb, percent }) => {
            const { updateJob } = require('../services/videoUploadJobs');
            updateJob(jobId, {
              status: 'uploading',
              bytesUploaded: uploadedBytes,
              totalBytes: tb || totalBytes,
              percent
            });
          }
          : undefined
      });

      if (shouldTrackHostedProgress) {
        const { updateJob } = require('../services/videoUploadJobs');
        updateJob(jobId, {
          status: 'processing',
          percent: 100,
          bytesUploaded: totalBytes,
          totalBytes
        });
      }

      // Store Telegram file_id so the PDF can be streamed later
      pdfUrl = telegramResult.telegramFileId || telegramResult.storedName || fileName;
      console.log(`[AgreementPDF] Uploaded to Telegram: fileId=${pdfUrl}`);
    } else {
      // Fallback: write to disk only if local storage is explicitly enabled
      if (process.env.USE_LOCAL_STORAGE !== 'true') {
        console.error('[UPLOAD-GUARD] ❌ Agreement PDF reached local fallback but USE_LOCAL_STORAGE=false');
      }
      const uploadsDir = path.join(__dirname, '../uploads/agreements');
      if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
      const filePath = path.join(uploadsDir, fileName);
      fs.writeFileSync(filePath, pdfBuffer);
      pdfUrl = constructUploadPath('agreements', fileName);
    }

    // Update application
    application.agreementPdfUrl = pdfUrl;
    application.signature = signature;
    application.agreementSignedAt = new Date();
    application.registrationProgress = 3;
    await application.save();

    res.json({
      success: true,
      message: 'Agreement generated successfully',
      pdfUrl
    });
  } catch (error) {
    console.error('Generate agreement error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Save introduction video (Step 4)
// @route   POST /api/instructor/save-intro-video
// @access  Private (verified instructor applicant; resolved from Firebase token)
exports.saveIntroVideo = async (req, res) => {
  try {
    const { videoUrl } = req.body;
    const application = req.instructorApplication;

    if (!application.agreementPdfUrl) {
      return res.status(400).json({
        success: false,
        message: 'Please complete the agreement first'
      });
    }

    // Update application
    application.introVideoUrl = videoUrl;
    application.registrationProgress = 5;
    application.status = 'pending_review';
    await application.save();

    // Notify admin
    try {
      const admin = await User.findOne({ role: 'admin' });
      if (admin) {
        await sendEmail({
          email: admin.email,
          subject: 'New Instructor Application - EduFlow',
          html: `
            <h2>New Instructor Application</h2>
            <p>A new instructor has completed their application:</p>
            <p><strong>Name:</strong> ${application.name}</p>
            <p><strong>Email:</strong> ${application.email}</p>
            <p><strong>Expertise:</strong> ${application.expertise.join(', ')}</p>
            <p>Please review the application in your admin dashboard.</p>
          `
        });
      }
    } catch (emailError) {
      console.error('Failed to notify admin:', emailError);
    }

    // Send confirmation email to instructor
    try {
      await sendEmail({
        email: application.email,
        subject: 'Application Received - EduFlow',
        html: `
          <h2>Thank you for applying to EduFlow!</h2>
          <p>Dear ${application.name},</p>
          <p>We have successfully received your instructor application.</p>
          <p>Our admin team will review your application and respond within <strong>2 business days</strong>.</p>
          <p>You will receive an email notification once your application has been reviewed.</p>
          <br/>
          <p>Thank you for your patience!</p>
          <p>Best regards,<br/>The EduFlow Team</p>
        `
      });
    } catch (emailError) {
      console.error('Failed to send confirmation email to instructor:', emailError);
    }

    res.json({
      success: true,
      message: 'Application submitted successfully! An admin will review and respond to your request within 2 days.',
      waitMessage: 'Admin will approve/respond within 2 days'
    });
  } catch (error) {
    console.error('Save intro video error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Get all pending instructor applications (Admin)
// @route   GET /api/admin/instructor-applications
// @access  Private (Admin)
exports.getPendingApplications = async (req, res) => {
  try {
    const applications = await InstructorApplication.find({ status: 'pending_review' })
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      applications
    });
  } catch (error) {
    console.error('Get applications error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Approve instructor application (Admin)
// @route   PUT /api/admin/instructor-applications/:id/approve
// @access  Private (Admin)
exports.approveApplication = async (req, res) => {
  try {
    const application = await InstructorApplication.findById(req.params.id);

    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'Application not found'
      });
    }

    // Resolve the instructor's Firebase UID. New applicants already have a Firebase
    // account (created at registration), so link it. Only for legacy applications
    // without one do we create a user (with a temporary password + reset email).
    let firebaseUid = application.firebaseUid || null;
    let usedTempPassword = false;
    try {
      const { admin: firebaseAdmin } = require('../config/firebase');
      if (firebaseAdmin && !firebaseUid) {
        try {
          const existing = await firebaseAdmin.auth().getUserByEmail(application.email);
          firebaseUid = existing.uid;
          console.log(`[Instructor Approval] Linked existing Firebase user for ${application.email}`);
        } catch (fetchErr) {
          if (fetchErr.code === 'auth/user-not-found') {
            const tempPassword = require('crypto').randomBytes(16).toString('hex') + 'A1!';
            const fbUser = await firebaseAdmin.auth().createUser({
              email: application.email,
              password: tempPassword,
              emailVerified: true,
              displayName: application.name
            });
            firebaseUid = fbUser.uid;
            usedTempPassword = true;
            console.log(`[Instructor Approval] Created Firebase user (legacy fallback) for ${application.email}`);
          } else {
            throw fetchErr;
          }
        }
      }
    } catch (fbErr) {
      console.error('[Instructor Approval] Firebase linking failed:', fbErr.message);
    }

    // Create instructor user account
    // NOTE: New instructors start with NO courses. Courses are created later by the instructor
    // and are tied to exactly ONE instructor via the Course.instructor field
    const user = await User.create({
      name: application.name,
      email: application.email,
      firebaseUid: firebaseUid,
      ...(application.passwordHash ? { password: application.passwordHash } : {}), // legacy only; Firebase owns the password now
      phone: application.phone,
      country: application.country,
      role: 'instructor',
      instructorStatus: 'approved',
      isEmailVerified: true,
      expertise: application.expertise, // Copy expertise from application
      agreementPdfUrl: application.agreementPdfUrl // Store agreement PDF URL in user profile
    });

    // Create InstructorAgreement document with video
    const InstructorAgreement = require('../models/InstructorAgreement');
    const fs = require('fs');
    const path = require('path');

    // Check if video file exists and prepare video data with all required fields
    let introductionVideoData = null;
    if (application.introVideoUrl) {
      const videoFilename = application.introVideoUrl.split('/').pop();
      const videoPath = path.join(__dirname, '..', application.introVideoUrl);

      // Get file stats if file exists
      let fileSize = 0;
      try {
        if (fs.existsSync(videoPath)) {
          const stats = fs.statSync(videoPath);
          fileSize = stats.size;
        } else {
          // If file doesn't exist, use a default size
          fileSize = 10485760; // 10MB default
        }
      } catch (err) {
        console.log('Could not get video file size:', err.message);
        fileSize = 10485760; // 10MB default
      }

      introductionVideoData = {
        originalName: videoFilename,
        storedName: videoFilename,
        url: application.introVideoUrl,
        mimeType: 'video/mp4', // Default to mp4
        size: fileSize,
        uploadedAt: new Date()
      };
    }

    // Snapshot the percentages at approval time so they can be used as last agreed terms
    const currentSettings = await AdminSettings.getSettings();
    const currentInstructorPct = currentSettings?.instructorRevenuePercentage ?? 70;

    const agreementData = {
      instructor: user._id,
      agreedToTerms: true, // Required field
      agreementText: application.agreementText || currentSettings?.agreementText || 'Standard Instructor Agreement',
      instructorPercentage: currentInstructorPct,
      status: 'approved', // Must be 'pending', 'approved', or 'rejected'
      reviewedAt: new Date()
    };

    // Only add introductionVideo if we have video data
    if (introductionVideoData) {
      agreementData.introductionVideo = introductionVideoData;
    }

    await InstructorAgreement.create(agreementData);

    // Update application with user reference
    application.status = 'approved';
    application.userId = user._id; // Link to created user account
    application.reviewedBy = req.user.id;
    application.reviewedAt = new Date();
    await application.save();

    // Send approval email with agreement PDF attached
    try {
      const fs = require('fs');
      const path = require('path');

      const emailOptions = {
        email: application.email,
        subject: 'Congratulations! Your Instructor Application Approved - EduFlow',
        html: `
          <h2>Congratulations!</h2>
          <p>Hi ${application.name},</p>
          <p>Great news! Your instructor application has been approved.</p>
          <p>You can now log in to your account and start creating courses.</p>
          <p><strong>Email:</strong> ${application.email}</p>
          ${usedTempPassword ? '<p>To set your password, please use the "Forgot Password" link on the login page.</p>' : ''}
          <p>Login at: ${constructClientUrl('/login')}</p>
          <br>
          <p>Your signed instructor agreement is attached to this email for your records. You can also view it anytime in your dashboard.</p>
          <br>
          <p>Welcome to the EduFlow instructor community!</p>
          <p>Best regards,<br>EduFlow Team</p>
        `
      };

      // Attach PDF agreement if available
      if (application.agreementPdfUrl) {
        const pdfPath = path.join(__dirname, '..', application.agreementPdfUrl);
        if (fs.existsSync(pdfPath)) {
          emailOptions.attachments = [
            {
              filename: `${application.name}_Instructor_Agreement.pdf`,
              path: pdfPath
            }
          ];
        }
      }

      await sendEmail(emailOptions);
    } catch (emailError) {
      console.error('Failed to send approval email:', emailError);
    }

    res.json({
      success: true,
      message: 'Application approved successfully'
    });
  } catch (error) {
    console.error('Approve application error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Delete incomplete instructor application (allows restart)
// @route   DELETE /api/auth/instructor-application
// @access  Private (Firebase identity required; application resolved from token email)
exports.deleteIncompleteApplication = async (req, res) => {
  try {
    const email = req.firebase?.email;

    if (!email) {
      return res.status(401).json({
        success: false,
        message: 'Not authorized: missing Firebase identity'
      });
    }

    const application = await InstructorApplication.findOne({ email });

    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'No application found with this email'
      });
    }

    // Only allow deletion of incomplete applications (not approved or under review)
    if (application.status === 'approved') {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete approved applications. Please contact support.'
      });
    }

    await application.deleteOne();

    res.json({
      success: true,
      message: 'Application deleted successfully. You can now restart the registration process.'
    });
  } catch (error) {
    console.error('Delete incomplete application error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Reject instructor application (Admin)
// @route   PUT /api/admin/instructor-applications/:id/reject
// @access  Private (Admin)
exports.rejectApplication = async (req, res) => {
  try {
    const { reason } = req.body;
    const application = await InstructorApplication.findById(req.params.id);

    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'Application not found'
      });
    }

    // Send rejection email before deleting
    try {
      await sendEmail({
        email: application.email,
        subject: 'Instructor Application Update - EduFlow',
        html: `
          <h2>Application Update</h2>
          <p>Hi ${application.name},</p>
          <p>Thank you for your interest in becoming an instructor on EduFlow.</p>
          <p>Unfortunately, we are unable to approve your application at this time.</p>
          ${reason ? `<p><strong>Reason:</strong> ${reason}</p>` : ''}
          <p>You may reapply in the future if circumstances change.</p>
          <br>
          <p>Best regards,<br>EduFlow Team</p>
        `
      });
    } catch (emailError) {
      console.error('Failed to send rejection email:', emailError);
    }

    // Delete the application instead of marking as rejected
    // This allows the instructor to reapply with the same email
    await application.deleteOne();

    // Notify admins that pending instructor application counts changed
    try {
      const io = req.app.get('io');
      if (io) {
        const { emitPendingSummaryUpdate } = require('./adminDashboard');
        await emitPendingSummaryUpdate(io);
      }
    } catch (e) {
      console.error('Failed to emit pending summary update after application rejection:', e.message);
    }

    res.json({
      success: true,
      message: 'Application rejected and deleted. Instructor can reapply if needed.'
    });
  } catch (error) {
    console.error('Reject application error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};

// @desc    Upload instructor introduction video
// @route   POST /api/instructor/upload-intro-video
// @access  Public
exports.uploadIntroVideo = async (req, res) => {
  try {
    const application = req.instructorApplication;
    const email = application.email;

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'Video file is required'
      });
    }

    // Safety guard: check for accidental disk writes
    if (process.env.USE_LOCAL_STORAGE !== 'true' && req.file?.path) {
      console.error('[UPLOAD-GUARD] ❌ Video file hit disk but USE_LOCAL_STORAGE=false — check multer config!');
    }

    // Upload to YouTube via the configured video provider
    const { getVideoProvider } = require('../services/storage');
    const { type: providerType, service: videoService } = getVideoProvider();
    let introVideoUrl;

    // Check if we need to track progress
    const uploadSessionId = req.body?.uploadSessionId;
    const shouldTrackHostedProgress = providerType === 'youtube' && Boolean(uploadSessionId);
    const totalBytes = typeof req.file?.size === 'number' ? req.file.size : null;
    const abortController = shouldTrackHostedProgress && typeof AbortController !== 'undefined'
      ? new AbortController()
      : null;
    let jobId = null;

    if (shouldTrackHostedProgress) {
      const { createJob, updateJob, attachJobRuntime, getJob } = require('../services/videoUploadJobs');
      const fs = require('fs').promises;
      jobId = String(uploadSessionId);

      try {
        createJob({ id: jobId, ownerId: application._id.toString(), totalBytes, replaceIfExists: true });
      } catch (e) {
        if (e?.code === 'UPLOAD_SESSION_CANCELED') {
          if (req.file?.path) await fs.unlink(req.file.path).catch(() => { });
          return res.status(499).json({ success: false, message: 'Upload canceled' });
        }
        throw e;
      }

      updateJob(jobId, {
        status: 'uploading',
        percent: 0,
        bytesUploaded: 0,
        totalBytes
      });

      attachJobRuntime(jobId, {
        abortController,
        cleanup: async () => {
          if (req.file?.path) await fs.unlink(req.file.path).catch(() => { });
        }
      });

      const job = getJob(jobId);
      if (job?.status === 'canceled' || job?.status === 'canceling' || job?.canceled) {
        if (req.file?.path) await fs.unlink(req.file.path).catch(() => { });
        return res.status(499).json({ success: false, message: 'Upload canceled' });
      }
    }

    if (providerType === 'youtube') {
      console.log(`[VideoUpload] Uploading registration intro video to YouTube for ${email}`);
      const uploaded = await videoService.uploadLessonVideo(req.file, {
        title: `${application.name || email} - Instructor Introduction`,
        description: `Introduction video for instructor registration: ${application.name || email}`,
        privacyStatus: 'unlisted',
        abortSignal: abortController?.signal,
        onProgress: shouldTrackHostedProgress
          ? ({ uploadedBytes, totalBytes: tb, percent }) => {
            const { updateJob } = require('../services/videoUploadJobs');
            updateJob(jobId, {
              status: 'uploading',
              bytesUploaded: uploadedBytes,
              totalBytes: tb || totalBytes,
              percent
            });
          }
          : undefined
      });

      if (shouldTrackHostedProgress) {
        const { updateJob } = require('../services/videoUploadJobs');
        updateJob(jobId, {
          status: 'processing',
          percent: 100,
          bytesUploaded: totalBytes,
          totalBytes
        });
      }

      introVideoUrl = uploaded.youtubeUrl || uploaded.url;
      application.introVideoUrl = introVideoUrl;
      application.introVideoStorageType = 'youtube';
      application.introVideoId = uploaded.youtubeVideoId || uploaded.videoId;
      console.log(`[VideoUpload] ✅ YouTube upload complete for ${email}: ${introVideoUrl}`);
    } else {
      // Local fallback — should not happen when USE_LOCAL_STORAGE=false
      if (process.env.USE_LOCAL_STORAGE !== 'true') {
        console.error('[UPLOAD-GUARD] ❌ Video reached local storage fallback but USE_LOCAL_STORAGE=false');
      }
      introVideoUrl = `/uploads/instructor-videos/${req.file.filename}`;
      application.introVideoUrl = introVideoUrl;
    }
    await application.save();

    console.log(`[VideoUpload] Video uploaded for ${email}: ${introVideoUrl}`);

    res.json({
      success: true,
      videoUrl: introVideoUrl,
      message: 'Video uploaded successfully'
    });
  } catch (error) {
    console.error('Upload intro video error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
};
