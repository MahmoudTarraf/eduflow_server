const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');

// Initialize Firebase Admin SDK
const initializeFirebaseAdmin = () => {
  try {
    const existingApps = getApps();
    if (existingApps.length > 0) {
      return existingApps[0];
    }

    // Determine credentials source
    if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
      // Use environment variables (preferred for production/Render)
      const privateKey = process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n');

      const app = initializeApp({
        credential: cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: privateKey,
        }),
      });
      console.log('Firebase Admin initialized with environment variables');
      return app;
    } else {
      console.warn('Firebase Admin credentials not found in environment variables.');
      console.warn('Firebase functionality (auth verification) will fail until configured.');
      return null;
    }
  } catch (error) {
    console.error('Firebase Admin initialization error:', error.message);
    return null;
  }
};

const firebaseApp = initializeFirebaseAdmin();

// Backward-compatible admin namespace object for consumers that call admin.auth() / admin.messaging()
const admin = firebaseApp ? {
  auth: () => getAuth(firebaseApp),
  messaging: () => getMessaging(firebaseApp),
} : null;

const verifyFirebaseToken = async (idToken) => {
  if (!firebaseApp) {
    throw new Error('Firebase Admin SDK is not initialized');
  }
  try {
    const auth = getAuth(firebaseApp);
    const decodedToken = await auth.verifyIdToken(idToken);
    return decodedToken;
  } catch (error) {
    console.error('Firebase token verification error:', error);
    return null;
  }
};

module.exports = {
  admin,
  firebaseApp,
  verifyFirebaseToken,
  initializeFirebaseAdmin,
};