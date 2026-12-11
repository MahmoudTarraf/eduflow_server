const Notification = require('../models/Notification');
const User = require('../models/User');
const { admin } = require('../config/firebase');

/**
 * Unified Notification Service
 * 
 * Handles all notification channels:
 * 1. MongoDB: Persistent notification record
 * 2. Socket.io: Real-time in-app notification
 * 3. FCM: Background/offline push notification
 */

/**
 * Send a notification through all channels
 * 
 * @param {Object} options
 * @param {string} options.userId - MongoDB user ID
 * @param {string} options.type - Notification type (from Notification model enum)
 * @param {string} options.title - Notification title
 * @param {string} options.message - Notification message
 * @param {string} [options.priority='medium'] - Priority level
 * @param {string} [options.link] - Optional deep link
 * @param {Object} [options.metadata] - Optional metadata
 * @param {Object} [options.io] - Socket.io server instance
 * @param {string} [options.socketEvent='notification'] - Socket event name to emit
 */
const sendNotification = async ({
  userId,
  type,
  title,
  message,
  priority = 'medium',
  link,
  metadata,
  io,
  socketEvent = 'notification'
}) => {
  try {
    // 1. Create MongoDB notification record
    const notification = await Notification.create({
      user: userId,
      type,
      title,
      message,
      priority,
      link,
      metadata
    });

    // 2. Emit via Socket.io (if io instance provided)
    if (io) {
      io.to(userId.toString()).emit(socketEvent, {
        _id: notification._id,
        type,
        title,
        message,
        priority,
        link,
        metadata,
        read: false,
        createdAt: notification.createdAt
      });
    }

    // 3. Send FCM push notification
    await sendFcmNotification(userId, title, message, { type, link, notificationId: notification._id.toString() });

    return notification;
  } catch (error) {
    console.error('NotificationService.sendNotification error:', error);
    // Don't throw - notification failures should not break the calling flow
    return null;
  }
};

/**
 * Send FCM push notification to a user's registered devices
 * 
 * @param {string} userId - MongoDB user ID
 * @param {string} title - Push notification title
 * @param {string} body - Push notification body
 * @param {Object} [data] - Optional data payload
 */
const sendFcmNotification = async (userId, title, body, data = {}) => {
  try {
    if (!admin) {
      console.warn('Firebase Admin not initialized, skipping FCM notification');
      return;
    }

    const user = await User.findById(userId).select('fcmTokens');
    if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
      return; // No FCM tokens registered, skip silently
    }

    const message = {
      notification: {
        title,
        body
      },
      data: Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, String(v)])
      ),
      tokens: user.fcmTokens
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    // Prune invalid tokens
    if (response.failureCount > 0) {
      const invalidTokens = [];
      response.responses.forEach((resp, idx) => {
        if (!resp.success) {
          const errorCode = resp.error?.code;
          if (
            errorCode === 'messaging/registration-token-not-registered' ||
            errorCode === 'messaging/invalid-registration-token'
          ) {
            invalidTokens.push(user.fcmTokens[idx]);
          }
        }
      });

      if (invalidTokens.length > 0) {
        await User.findByIdAndUpdate(userId, {
          $pull: { fcmTokens: { $in: invalidTokens } }
        });
        console.log(`Pruned ${invalidTokens.length} invalid FCM tokens for user ${userId}`);
      }
    }
  } catch (error) {
    console.error('FCM notification error:', error);
    // Don't throw - FCM failures should not break the calling flow
  }
};

module.exports = {
  sendNotification,
  sendFcmNotification
};
