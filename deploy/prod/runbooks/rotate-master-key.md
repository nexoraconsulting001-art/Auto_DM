# Rotating the master key

Stored secrets (tokens, gateway keys, courier and Shopify credentials, push credentials, TOTP secrets, store keys, and the keys hashes are made with: the payment-method mark key, the shopper hash key, the coupon customer key and the report unsubscribe key; `SECRET_COLUMNS` in `src/contracts/secrets.js`) are each encrypted with their own data key, which is wrapped by the master key `DATA_KEY`. Rotating the master key re-wraps the data keys only (F-66). Do it yearly, when someone who held the key leaves, or at once if it may have leaked.

The keys hashes are made with (`payment_mark_keys`, `shopper_hash_keys`, `coupon_customer_keys`, `report_token_keys`) are re-wrapped like every other secret and never change, so payment-method marks, shopper phone, email and sign-in hashes, the consent ledger, coupon per-customer limits and the unsubscribe links in report emails keep matching after a rotation. The shopper, coupon and report keys are stored the first time a web or worker process starts on a release that has them (migrations 1047, 1048 and 1051), from the `DATA_KEY` in use at that moment: the hashes and links already out were made with that same key, so they keep matching. **A rotation is safe once all three are stored**, which is why step 0 checks it.

## Steps

0. **Check the hash keys are stored**, on the owner login, before `DATA_KEY` changes: `SELECT (SELECT count(*) FROM shopper_hash_keys) AS shopper, (SELECT count(*) FROM coupon_customer_keys) AS coupon, (SELECT count(*) FROM report_token_keys) AS report` must answer 1, 1 and 1. If any is 0, start (or restart) a web or worker pod with the current `DATA_KEY`, check again, and only then go on. Never change `DATA_KEY` and deploy a release that first adds these keys in one step. While `DATA_KEY_OLD` is set a missing key is never made (the stored hashes may have been made with the old key): shopper sign-in, consent, coupon checks and report emails then refuse until it is stored. If that happens, run one worker process (not serving traffic) with the previous key as `DATA_KEY` and `DATA_KEY_OLD` empty until the step 0 query answers 1, 1 and 1, then stop it; the rotation goes on from where it was (step 4 re-wraps these keys too).
1. **Make the new key:** `node -p "require('crypto').randomBytes(32).toString('base64')"` on a trusted machine. Never paste it into a ticket or a chat.
2. **Keep the old one readable.** In the secret store set `DATA_KEY_OLD` to the current `DATA_KEY` (if `DATA_KEY_OLD` already holds keys, add it to the comma-separated list), and `DATA_KEY` to the new key. Both in one change.
3. **Roll the pods** so every process holds the new keyring: `kubectl -n bhava rollout restart deploy/bhava-web deploy/bhava-worker` (with the http secret driver, the refresh picks it up within `SECRETS_REFRESH_SECONDS`; restart anyway).
   Check: `/readyz` is `up` everywhere; sellers' connected accounts still work (new values are written under the new key, old ones still read).
4. **Re-wrap.** The secret-rotation module's job (`secrets.rewrap`) moves every column of `SECRET_COLUMNS` to the new key in small batches, under load, and can stop and resume. Start it from the Platform Console (or let the worker pick it up after the restart).
   Check: every row of `secret_rewraps` for the new key id is `done` (the Platform Console's rotation view, or `SELECT "table", "column", status FROM secret_rewraps ORDER BY 1, 2` on the owner login).
5. **Retire the old key** only when step 4 says every column is done: remove it from `DATA_KEY_OLD` and roll the pods again. The go-live checklist asks the same question.
6. **If something cannot be read** after step 5, put the old key back into `DATA_KEY_OLD` and roll the pods: nothing was re-encrypted, so nothing is lost. Then find the row the job skipped.

## Binding stored secrets to their records (R2-SEC-1, once)

Every stored secret is sealed to its record (table, column, business, row key), so a value copied into another business's row, another row or another column does not open there. Values stored before this change carry no binding: they keep reading until binding is required.

1. **Deploy** the release. Nothing changes for sellers.
2. **Re-wrap** as in step 4 above (no new key is needed): the job binds every value to the row it is in.
   Check: every row of `secret_rewraps` for the current key id is `done`. A `failed` column holds a value sealed to another record (one that was copied in): find it and put the right value back by reconnecting that account; never copy a value between rows.
3. **Require binding:** set `SECRETS_REQUIRE_BINDING=true` and roll the pods. From then on a value with no binding is refused (the go-live item `hosting.secrets` asks for this).
