-- A sign-in code remembers the address that asked for it, as a keyed hash, never the address (PRD 5.11, F-117). The
-- per-number try limit counts the tries of every other address; the asker's own tries are held by the code's
-- CODE_RULES.maxAttempts and the per-address limit (src/modules/accounts/sign-in.js). Re-auth and link codes are held
-- to a person and keep none; codes made before this have none and count every try per number, as before.
ALTER TABLE seller_login_codes ADD COLUMN asker_hash text;
