-- The send engine claims a stream's next job in (run_at, id) order (compliance send.js claimOne). outbound_jobs_ready_idx
-- holds run_at only, so jobs that share a run_at (a burst of comments made in the same instant) were all read and sorted
-- for each claim: 12-14 ms a claim with 3,000 queued (R18-C09-4). Add-only: one partial index in the claim's own order.
CREATE INDEX outbound_jobs_claim_idx ON outbound_jobs (run_at, id) WHERE status = 'queued';
