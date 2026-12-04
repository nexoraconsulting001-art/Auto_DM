-- PROVISIONAL (R9-BILL decision 1, 2026-12-04, user to confirm): something bought partway through a paid period (an add-on,
-- a service, a plan upgrade) is charged for the days left, not for every month begun. proration stays a setting in the
-- Platform Console (billing_settings); 'none' (a month begun is a month) can still be chosen. Packs keep whole months
-- (their units are a month's). Only the default moves; a row still at the old default 'none' moves with it, as 975 did
-- for grace_days. Reverting: set proration back to 'none' in the console (or this default back).
ALTER TABLE billing_settings ALTER COLUMN proration SET DEFAULT 'daily';
UPDATE billing_settings SET proration = 'daily', updated_at = now() WHERE proration = 'none';
