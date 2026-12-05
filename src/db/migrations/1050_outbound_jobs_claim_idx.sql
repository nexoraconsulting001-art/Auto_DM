-- The send engine claims a stream's next job in (run_at, id) order (compliance send.js claimOne). outbound_jobs_ready_idx
-- holds run_at only, so jobs that share a run_at (a burst of comments made in the same instant) were all read and sorted
-- for each claim: 12-14 ms a claim with 3,000 queued (R18-C09-4). Add-only: one partial index in the claim's own order.
CREATE INDEX outbound_jobs_claim_idx ON outbound_jobs (run_at, id) WHERE status = 'queued';

-- The breaker's error-rate sample (compliance breaker.js shouldTrip) reads a channel's send rows of the log: whether 50 were
-- logged since the breaker last opened, then the newest 50 by id. Without an index on those rows it read every row of the
-- business's log (R18-C09-5). Add-only: two partial indexes on the send rows, in the two orders the sample reads them.
CREATE INDEX compliance_events_sends_id_idx ON compliance_events (tenant_id, channel, id)
  WHERE kind IN ('private_reply', 'dm', 'public_reply') AND decision IN ('sent', 'sent_fallback', 'unknown', 'failed');
CREATE INDEX compliance_events_sends_at_idx ON compliance_events (tenant_id, channel, created_at)
  WHERE kind IN ('private_reply', 'dm', 'public_reply') AND decision IN ('sent', 'sent_fallback', 'unknown', 'failed');
