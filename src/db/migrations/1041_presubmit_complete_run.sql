-- P-59 (PRD 10.14): the database lets a submission into review only when the newest pre-submit run of its build holds every
-- check of PRESUBMIT_CHECKS for its store (src/contracts/apps.js presubmitChecksFor), each passed. Until now the trigger of
-- 603 read only the run's own `passed` flag, so SQL that went round the code could write a run marked passed that left
-- checks out and enter review on it. The code already works `passed` out from the checks (recordPresubmit, presubmitPassed);
-- this is the second lock doing the same. Add-only: two functions and the trigger function replaced; no row changes.

-- The checks each store's run must hold. The same lists as presubmitChecksFor(platform); test/p6/contract/tables.test.js
-- compares the two, so they cannot drift.
CREATE FUNCTION presubmit_required_checks(p_platform text) RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT CASE p_platform
    WHEN 'android' THEN ARRAY['native_screens', 'account_deletion', 'gateway_payments', 'demo_access', 'push_opt_in_out', 'target_api', 'brand_only']
    WHEN 'ios' THEN ARRAY['native_screens', 'account_deletion', 'gateway_payments', 'demo_access', 'push_opt_in_out', 'ios_sdk', 'privacy_manifest', 'brand_only']
    ELSE ARRAY[]::text[]
  END
$$;

-- True when the run is marked passed and every required check of its store is in it and passed.
CREATE FUNCTION presubmit_run_complete(p_platform text, p_passed boolean, p_checks jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT p_passed IS TRUE
     AND jsonb_typeof(p_checks) = 'array'
     AND cardinality(presubmit_required_checks(p_platform)) > 0
     AND NOT EXISTS (
       SELECT 1 FROM unnest(presubmit_required_checks(p_platform)) AS required(code)
       WHERE NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(p_checks) AS c(item)
         WHERE c.item ->> 'code' = required.code AND c.item -> 'passed' = 'true'::jsonb
       )
     )
$$;
GRANT EXECUTE ON FUNCTION presubmit_required_checks(text), presubmit_run_complete(text, boolean, jsonb) TO bhava_app;

CREATE OR REPLACE FUNCTION app_submissions_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  g text;
  ok boolean;
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.platform <> OLD.platform THEN
    RAISE EXCEPTION 'A submission never changes its business or its store' USING ERRCODE = 'check_violation', CONSTRAINT = 'app_submissions_transition';
  END IF;
  IF NEW.state = OLD.state THEN
    RETURN NEW;
  END IF;
  SELECT guard INTO g FROM app_transitions WHERE machine = 'app_submission' AND from_status = OLD.state AND to_status = NEW.state;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A submission cannot go from % to %', OLD.state, NEW.state USING ERRCODE = 'check_violation', CONSTRAINT = 'app_submissions_transition';
  END IF;
  IF g IN ('presubmit', 'presubmit_no_task') THEN
    SELECT presubmit_run_complete(r.platform, r.passed, r.checks) INTO ok FROM presubmit_runs r
    WHERE r.tenant_id = NEW.tenant_id AND r.build_id = NEW.build_id AND r.platform = NEW.platform
    ORDER BY r.id DESC LIMIT 1;
    IF ok IS NOT TRUE THEN
      RAISE EXCEPTION 'Review needs a passed pre-submit run of this build' USING ERRCODE = 'check_violation', CONSTRAINT = 'app_submissions_guard';
    END IF;
  END IF;
  IF g = 'presubmit_no_task' AND EXISTS (
    SELECT 1 FROM app_review_tasks t WHERE t.tenant_id = NEW.tenant_id AND t.platform = NEW.platform AND t.status = 'open'
  ) THEN
    RAISE EXCEPTION 'A review task is open for this app: it goes back to review once our team resolves it' USING ERRCODE = 'check_violation', CONSTRAINT = 'app_submissions_guard';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
