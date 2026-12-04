import crypto from 'node:crypto';
import { readApnsKey } from '../../adapters/push/apns.js';
import { GOOGLE_TOKEN_URL, readServiceAccount } from '../../adapters/push/fcm.js';

/**
 * Checks of the platform's own push settings for the go-live checklist (src/modules/golive/probes.js). The push adapters are
 * the notifications module's alone (test/p5/contract/notifications.test.js), so whatever else needs to look at the push
 * settings asks here. Nothing here sends a push or a message to anyone.
 *
 *   PUSH_TOKEN_URL           where Google exchanges a service account's signed assertion for an access token
 *   readFcmAccount(value)    the FCM service account (JSON or its base64) as { clientEmail, privateKey, ... }; throws if unreadable
 *   fcmAssertion(account)    the signed assertion that exchange takes (RS256, firebase.messaging scope, 10 minutes)
 *   checkApnsKey(value)      throws if the APNs .p8 key (PEM or its base64) is not a private key
 */
export const PUSH_TOKEN_URL = GOOGLE_TOKEN_URL;

export const readFcmAccount = (value) => readServiceAccount(value);

export function fcmAssertion(account, now = Date.now()) {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const iat = Math.floor(now / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: account.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: GOOGLE_TOKEN_URL, iat, exp: iat + 600 })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(account.privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

export function checkApnsKey(value) {
  readApnsKey(value);
}
