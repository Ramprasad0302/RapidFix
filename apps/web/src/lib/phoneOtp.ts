import type { ConfirmationResult, RecaptchaVerifier } from 'firebase/auth';
import type { AuthSession } from '@fixora/shared-types';
import { toE164India } from '@fixora/shared-utils';
import { ApiRequestError } from '@fixora/web-core';
import { authApi } from './endpoints';
import { firebaseConfigured, getFirebaseApp } from './firebase';

/**
 * How the login screens send and check the OTP. The server decides the mode
 * (GET /app-config → otpProvider):
 *  - `server`   — our API sends the SMS (console in development, MSG91 in production)
 *  - `firebase` — Firebase sends the SMS from the browser (invisible reCAPTCHA);
 *                 the resulting Firebase ID token is exchanged at /auth/firebase
 */
export interface OtpSender {
  send(phone: string): Promise<{ resendInSeconds: number; devCode?: string }>;
  verify(phone: string, code: string): Promise<AuthSession>;
}

export class OtpError extends Error {
  constructor(
    message: string,
    public code?: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const serverOtp: OtpSender = {
  send: (phone) => authApi.sendOtp(phone),
  verify: (phone, code) => authApi.verifyOtp(phone, code),
};

/** The page renders <div id={RECAPTCHA_CONTAINER} /> once; Firebase attaches the invisible check to it. */
export const RECAPTCHA_CONTAINER = 'recaptcha-container';
let verifier: RecaptchaVerifier | null = null;
/** The element the current verifier was drawn into — a verifier whose element has left the page can't work. */
let verifierHost: HTMLElement | null = null;
let pending: ConfirmationResult | null = null;

const FIREBASE_MESSAGES: Record<string, string> = {
  'auth/invalid-phone-number': 'Please enter a valid 10-digit mobile number.',
  'auth/too-many-requests': 'Too many attempts. Please wait a few minutes and try again.',
  'auth/quota-exceeded': 'We can’t send more codes right now. Please try again later.',
  'auth/invalid-verification-code': 'That OTP is incorrect. Please check and try again.',
  'auth/code-expired': 'This OTP has expired. Please request a new one.',
  'auth/captcha-check-failed': 'Security check failed. Please try again.',
  'auth/network-request-failed': 'No internet connection. Please check and try again.',
  'auth/missing-verification-code': 'Please enter the 6-digit OTP.',
  'auth/unauthorized-domain': 'This website address isn’t allowed for phone sign-in yet (add it in Firebase → Authentication → Settings → Authorized domains).',
  'auth/operation-not-allowed': 'Phone sign-in is not enabled in Firebase yet.',
  'auth/invalid-app-credential': 'Security check expired. Please tap Continue again.',
  'auth/missing-app-credential': 'Security check didn’t finish. Please tap Continue again.',
  'auth/timeout': 'This is taking too long. Please check your internet and try again.',
  'auth/web-storage-unsupported': 'Please allow this app to store data (cookies / site data) and try again.',
  'auth/user-disabled': 'This number has been blocked from signing in. Please contact support.',
};

/** Errors from a stale or half-loaded reCAPTCHA: a fresh one usually fixes them, so send() retries once. */
const RETRY_WITH_FRESH_CHECK = new Set(['auth/invalid-app-credential', 'auth/missing-app-credential', 'auth/captcha-check-failed', 'auth/internal-error', 'auth/argument-error', 'auth/timeout']);

function friendly(e: unknown, stage: 'send' | 'verify'): OtpError {
  if (e instanceof OtpError) return e;
  // Our API's own errors (rate limit, blocked account, no internet…) already say what went wrong.
  if (e instanceof ApiRequestError) return new OtpError(e.message, e.code, e.details);
  const code = (e as { code?: string })?.code;
  if (code && FIREBASE_MESSAGES[code]) return new OtpError(FIREBASE_MESSAGES[code], code);
  // Unknown: tell the server (so it shows in the logs) and show the code, so support can tell what happened.
  const detail = code ?? ((e as Error)?.name || 'unknown');
  reportOtpFailure(stage, detail, (e as Error)?.message);
  return new OtpError(`Couldn’t verify right now (${detail}). Please try again.`, code);
}

function reportOtpFailure(stage: 'send' | 'verify', code: string, message?: string) {
  void authApi.reportOtpError({ stage, code: code.slice(0, 80), message: (message ?? '').slice(0, 200) }).catch(() => undefined);
}

async function firebaseAuth() {
  const [app, mod] = await Promise.all([getFirebaseApp(), import('firebase/auth')]);
  const auth = mod.getAuth(app);
  auth.languageCode = 'en';
  return { auth, mod };
}

async function freshVerifier() {
  const { auth, mod } = await firebaseAuth();
  const container = document.getElementById(RECAPTCHA_CONTAINER);
  if (!container) throw new OtpError('Please reopen the sign-in page and try again.', 'NO_RECAPTCHA_CONTAINER');
  dropVerifier();
  // A new inner element every time: reCAPTCHA refuses to draw twice into the same one.
  const host = document.createElement('div');
  container.replaceChildren(host);
  verifier = new mod.RecaptchaVerifier(auth, host, { size: 'invisible' });
  verifierHost = host;
  return verifier;
}

function dropVerifier() {
  try {
    verifier?.clear();
  } catch {
    // Already torn down with its page.
  }
  verifier = null;
  verifierHost = null;
}

/** The ready verifier, if it still belongs to the page on screen. */
const liveVerifier = () => (verifier && verifierHost?.isConnected ? verifier : null);

/**
 * Load Firebase and the invisible reCAPTCHA while the person is still typing their number,
 * so "Send OTP" goes straight to Firebase instead of first downloading ~200 KB of SDK and
 * Google's reCAPTCHA (that wait was most of the "OTP takes long" delay on mobile data).
 */
let warming: Promise<void> | null = null;
export function prewarmFirebaseOtp() {
  if (!firebaseConfigured() || liveVerifier()) return;
  warming ??= freshVerifier()
    .then((v) => v.render())
    .then(() => undefined)
    .catch(() => {
      // Not fatal: send() creates a verifier again if this one didn't make it.
      dropVerifier();
    })
    .finally(() => {
      warming = null;
    });
}

export const firebaseOtp: OtpSender = {
  async send(phone) {
    if (!firebaseConfigured()) throw new OtpError('Phone sign-in isn’t set up in this app build (missing VITE_FIREBASE_* settings).');
    const attempt = async (fresh: boolean) => {
      if (warming) await warming.catch(() => undefined);
      const { auth, mod } = await firebaseAuth();
      const check = (!fresh && liveVerifier()) || (await freshVerifier());
      pending = await mod.signInWithPhoneNumber(auth, toE164India(phone), check);
    };
    try {
      try {
        await attempt(false);
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (!code || !RETRY_WITH_FRESH_CHECK.has(code)) throw e;
        await attempt(true); // stale/expired security check — once more with a fresh one
      }
      return { resendInSeconds: 30 };
    } catch (e) {
      // A used/expired reCAPTCHA can't be reused — start clean next time.
      dropVerifier();
      throw friendly(e, 'send');
    }
  },
  async verify(_phone, code) {
    if (!pending) throw new OtpError('Please request an OTP first.');
    try {
      const cred = await pending.confirm(code);
      const idToken = await cred.user.getIdToken();
      const session = await authApi.firebaseLogin(idToken);
      // RapidFix keeps its own session; the Firebase one isn't needed any more (signed out in the
      // background — the person is already in).
      void firebaseAuth()
        .then(({ auth }) => auth.signOut())
        .catch(() => undefined);
      pending = null;
      return session;
    } catch (e) {
      throw friendly(e, 'verify');
    }
  },
};

/** Call when the login page unmounts. */
export function disposeRecaptcha() {
  dropVerifier();
}
