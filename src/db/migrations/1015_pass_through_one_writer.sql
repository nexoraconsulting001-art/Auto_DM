-- R10-STMT follow-up: the gateway fees and courier charges a payout took (pass_through_charges, collected_by 'payout') had
-- two writers: billing's monthly statement job wrote one row per kind and month ('month:YYYY-MM'), and the usage track's
-- passThrough.collect one per payment or shipment ('payment:<id>', 'shipment:<id>'), so a month both ran for was recorded
-- twice. collect is now the one writer. A month already recorded by both keeps collect's rows; billing's row for it goes.
-- A month only billing recorded keeps its row (it is that month's only record). Payout rows are never billed, so no bill
-- or invoice refers to them; a row a bill has claimed is never touched.
DELETE FROM pass_through_charges m
WHERE m.collected_by = 'payout' AND m.source_ref LIKE 'month:%' AND m.invoice_id IS NULL AND m.queued_at IS NULL
  AND EXISTS (
    SELECT 1 FROM pass_through_charges x
    WHERE x.tenant_id = m.tenant_id AND x.kind = m.kind AND x.period = m.period AND x.collected_by = 'payout' AND x.source_ref NOT LIKE 'month:%'
  );
