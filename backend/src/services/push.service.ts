import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { prisma } from '../config/prisma';

/**
 * Push delivery (Firebase Cloud Messaging HTTP v1). With PUSH_PROVIDER=none the
 * in-app list + Socket.IO are the only channels. Tokens are registered by the
 * apps via POST /notifications/tokens.
 */

interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, string>;
}

let cachedToken: { value: string; exp: number } | null = null;

async function fcmAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.exp > Date.now() + 60_000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    {
      iss: env.FIREBASE_CLIENT_EMAIL,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    { algorithm: 'RS256' },
  );
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`FCM auth failed: HTTP ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, exp: Date.now() + body.expires_in * 1000 };
  return body.access_token;
}

export const pushEnabled = () =>
  env.PUSH_PROVIDER === 'fcm' && !!env.FIREBASE_PROJECT_ID && !!env.FIREBASE_CLIENT_EMAIL && !!env.FIREBASE_PRIVATE_KEY;

/**
 * Browsers get a notification message (the service worker shows it). The
 * Android app gets a data-only, high-priority message so its own push service
 * runs even when the app is closed and builds the notification itself —
 * job requests ring until answered and vanish when the offer expires.
 */
export function fcmMessage(token: string, platform: string, msg: PushMessage) {
  const data = msg.data ?? {};
  if (platform === 'ANDROID') {
    const urgent = data.type === 'NEW_JOB';
    return {
      token,
      data: { ...data, title: msg.title, body: msg.body },
      android: { priority: 'high', ttl: urgent ? '300s' : '86400s' },
    };
  }
  if (platform === 'IOS') {
    // iPhone app: Apple shows the alert itself, even when the app is closed. Job requests break
    // through Focus (time-sensitive), play the technician's chosen tone (the app keeps it at
    // Library/Sounds/rapidfix_alert.caf) and are dropped by Apple once the offer has expired.
    const urgent = data.type === 'NEW_JOB';
    const expires = urgent && data.expiresAt ? Math.floor(Date.parse(data.expiresAt) / 1000) : 0;
    return {
      token,
      notification: { title: msg.title, body: msg.body },
      data,
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
          ...(expires > 0 && { 'apns-expiration': String(expires) }),
          ...(urgent && data.bookingId && { 'apns-collapse-id': `job-${data.bookingId}`.slice(0, 64) }),
        },
        payload: {
          aps: {
            sound: urgent ? 'rapidfix_alert.caf' : 'default',
            'interruption-level': urgent ? 'time-sensitive' : 'active',
            'thread-id': urgent ? 'jobs' : 'updates',
          },
        },
      },
    };
  }
  return {
    token,
    notification: { title: msg.title, body: msg.body },
    data,
    // Deliver immediately (job offers expire) and open the right screen on tap.
    webpush: {
      headers: { Urgency: 'high', TTL: '3600' },
      ...(data.url && { fcm_options: { link: new URL(data.url, env.WEB_APP_URL).toString() } }),
    },
    android: { priority: 'high' },
  };
}

interface FcmError {
  error?: { status?: string; message?: string; details?: { errorCode?: string }[] };
}

/** FCM's answer means the device token will never work again (app uninstalled, token rotated or malformed). */
export function isDeadToken(status: number, err: FcmError['error']): boolean {
  if (status === 404) return true;
  const codes = (err?.details ?? []).map((d) => d.errorCode);
  if (codes.includes('UNREGISTERED')) return true;
  return status === 400 && codes.includes('INVALID_ARGUMENT') && /registration token/i.test(err?.message ?? '');
}

/** Sends to every registered device of the user; unregisters tokens FCM reports as dead. */
export async function pushToUser(userId: string, msg: PushMessage): Promise<void> {
  if (!pushEnabled()) return;
  const tokens = await prisma.notificationToken.findMany({ where: { userId }, select: { id: true, token: true, platform: true } });
  if (!tokens.length) return;
  const access = await fcmAccessToken();
  await Promise.all(
    tokens.map(async (t) => {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: fcmMessage(t.token, t.platform, msg) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      // Forget a device only when FCM says its token is dead. Any other 400 (a bad message) must
      // not unregister the phone — that silently stopped all future notifications for that user.
      const err = ((await res.json().catch(() => null)) as FcmError | null)?.error;
      if (isDeadToken(res.status, err)) {
        await prisma.notificationToken.delete({ where: { id: t.id } }).catch(() => undefined);
      } else {
        logger.warn({ status: res.status, code: err?.status, reason: err?.message?.slice(0, 200), platform: t.platform, type: msg.data?.type }, 'FCM send failed');
      }
    }),
  );
}
