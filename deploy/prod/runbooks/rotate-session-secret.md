# Changing the session secret

`SESSION_SECRET` signs short-lived things: seller and console session checks (CSRF), sign-in and login codes, sign-in states, file links. Change it when someone who held it leaves, or at once if it may have leaked. Unlike `DATA_KEY` (rotate-master-key.md) there is no old-secret setting: the moment it changes, everything signed with the old one stops being accepted.

Long-lived codes and links are not signed with it any more. Platform recovery codes, a shopper app's store-review code and lead opt-out links are keyed with the stored code key (`code_keys`, migration 1052; `src/platform/code-key.js`), which a `SESSION_SECRET` change does not touch. Values made **before** that release are still in the older `SESSION_SECRET` form and stop working at the change (step 1 lists them).

## Steps

1. **Find what is still in the older form**, on the owner login:
   - `SELECT platform_user_id, count(*) FROM platform_recovery_codes WHERE NOT keyed AND used_at IS NULL GROUP BY 1`: console admins whose unused recovery codes are in the older form. Recovery codes are made at authenticator enrolment only, so each of them enrols again to get new ones (`UPDATE platform_users SET totp_enrolled_at = NULL WHERE id = …`, then they sign in, add the authenticator again and keep the new codes). Do this before step 3, or they have no recovery codes after it.
   - `SELECT tenant_id FROM app_configs WHERE review_enabled AND NOT review_code_keyed`: shopper apps whose store-review code is in the older form. Save the review number and code again in the app's settings (Platform Console) for each one, before step 3 if a store review may be running.
2. **Work out the new `REVIEW_LOGIN_CODE_HASH`** (App Review's fixed login, `src/modules/accounts/review-login.js`), if it is set. It is `codeHash(NEW_SESSION_SECRET, { purpose: 'signin', subject: <REVIEW_LOGIN_PHONE in E.164>, code: <the review code> })` from `src/contracts/accounts.js`: an HMAC-SHA256, base64url, keyed with the secret. Work it out on a trusted machine with a script file, never in a ticket or a chat, and keep the code itself out of the environment.
3. **Change the secret:** make a new one (`node -p "require('crypto').randomBytes(32).toString('base64')"` on a trusted machine), and in the secret store set `SESSION_SECRET` to it and `REVIEW_LOGIN_CODE_HASH` to the value from step 2, in one change. Roll the pods: `kubectl -n bhava rollout restart deploy/bhava-web deploy/bhava-worker`.
4. **Check:** `/readyz` is `up` everywhere; a console admin can sign in; the review login works if it is on.

## What stops working at the change

Expected, and harmless: people sign in again or ask again.

- Seller and console pages that are open: their next form check (CSRF) is refused; reloading the page gives a new one.
- Sign-in and login codes, Google sign-in and Razorpay connect states, operator service entries that are in flight.
- Billing file links (5 minutes) and return-proof links already handed out; they are short-lived anyway.
- Open team invitations: the invited contact is matched by a keyed hash, so an invitation sent before the change no longer matches. Send it again.
- The per-number and per-address sign-in limits start counting again.

Links that already went out and **stop working**:

- **Lead opt-out links shown before the code-key release** (the thank-you page's "Withdraw or delete your details"), in the older form. Links shown since then are keyed with the code key and keep working. A shopper with an old link can still ask the business directly.
- Recovery codes and store-review codes still in the older form (step 1).

These keep working: cart-reminder links (their hash is stored when they are sent), custom-domain verification (the token is stored on the domain), shopper and coupon hashes and report unsubscribe links (stored keys, rotate-master-key.md).
