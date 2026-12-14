-- BETA-STEP (2026-12-14): while Meta's App Review is pending, only Instagram accounts added as testers of Bhava's Meta app
-- can connect. The "Connect Instagram" step then asks for the person's Instagram username instead, and Bhava's team adds
-- that account as a tester in Meta by hand (src/modules/signup/beta.js).
-- Add-only: one column with its default and one table. No existing row is changed; signup_settings.mode is untouched
-- (opening sign-up is a separate step at deploy).

-- The platform setting. On (the default) while the app is in review; off makes Connect Instagram start Meta's login for
-- everyone, with no other change.
ALTER TABLE signup_settings ADD COLUMN instagram_beta boolean NOT NULL DEFAULT true;

-- One request per business. What it holds is what the privacy notice names: the Instagram username to add as a tester,
-- an optional phone or WhatsApp number to reach the person about it, and, kept apart from the request, whether they
-- agreed to early-access and offer messages (never ticked for them) and when. Name and email are not copied here: the
-- Platform Console reads them from the person and the business when it lists the requests.
-- status: requested, then tester_added (by Bhava's team). "Connected" is read from ig_accounts, never stored.
CREATE TABLE instagram_beta_requests (
  id                   bigserial PRIMARY KEY,
  tenant_id            integer NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  person_id            bigint REFERENCES people(id) ON DELETE SET NULL,
  ig_username          text NOT NULL CHECK (ig_username ~ '^[a-z0-9._]{1,30}$'),
  phone                text NOT NULL DEFAULT '' CHECK (phone = '' OR phone ~ '^\+[1-9][0-9]{7,14}$'),
  marketing_consent    boolean NOT NULL DEFAULT false,
  marketing_consent_at timestamptz,
  -- When the consent was last withdrawn (ticked, then sent again unticked): a withdrawal leaves this trace, never silence.
  marketing_consent_withdrawn_at timestamptz,
  status               text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'tester_added')),
  tester_added_at      timestamptz,
  tester_added_by      text NOT NULL DEFAULT '',
  -- The "you were added" email: '' not yet, queued (handed to the notifications service, ctx.notify), or not_configured
  -- (Bhava's email is not set up, so the mark is only recorded), or failed (handing it over failed after the mark was saved;
  -- the console's Send again tries it again).
  notified             text NOT NULL DEFAULT '' CHECK (notified IN ('', 'queued', 'not_configured', 'failed')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (marketing_consent = (marketing_consent_at IS NOT NULL)),
  CHECK ((status = 'tester_added') = (tester_added_at IS NOT NULL))
);
-- A business may read its own request; only the platform path (db.platform) writes.
SELECT fence_tenant_table('instagram_beta_requests', 'SELECT');
