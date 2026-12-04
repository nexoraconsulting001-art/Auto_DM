-- The housekeeping pass that logs followup.no_response (C-20, provisional decision 2026-12-04) reads the automations'
-- first DMs sent in the last 24 hours across businesses. Add-only: one partial index.
CREATE INDEX outbound_jobs_trigger_sent_idx ON outbound_jobs (sent_at) WHERE purpose = 'trigger' AND status IN ('sent', 'sent_fallback');
