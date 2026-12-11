const admin = require('firebase-admin');

// Initialize Firebase Admin SDK
const initializeFirebaseAdmin = () => {
  try {
    if (admin.getApps().length > 0) {
      return admin;
    }

    // Determine credentials source
    let credential;
    
    if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
      // Use environment variables (preferred for production/Render)
      const privateKey = process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n');
      
      credential = admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: privateKey,
      });
      console.log('Firebase Admin initialized with environment variables');
    } else {
      console.warn('Firebase Admin credentials not found in environment variables.');
      console.warn('Firebase functionality (auth verification) will fail until configured.');
      // We don't throw here to allow the server to start, but auth will fail when used
      return null;
    }

    admin.initializeApp({
      credential
    });

    return admin;
  } catch (error) {
    console.error('Firebase Admin initialization error:', error);
    return null;
  }
};

const firebaseAdmin = initializeFirebaseAdmin();

/**
 * Verifies a Firebase ID token and returns the decoded token
 * @param {string} idToken - Firebase ID token
 * @returns {Promise<Object>} Decoded token
 */
const verifyFirebaseToken = async (idToken) => {
  if (!firebaseAdmin) {
    throw new Error('Firebase Admin SDK is not initialized');
  }

  try {
    const decodedToken = await firebaseAdmin.auth().verifyIdToken(idToken);
    return decodedToken;
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    throw new Error('Invalid or expired Firebase token');
  }
};

module.exports = {
  admin: firebaseAdmin,
  verifyFirebaseToken
};
