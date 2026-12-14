-- Where a vendor order is after it was sent. NULL until the order is sent.
ALTER TABLE vendor_orders ADD COLUMN shipment TEXT;          -- ordered | confirmed | shipped | delivered
ALTER TABLE vendor_orders ADD COLUMN carrier TEXT;
ALTER TABLE vendor_orders ADD COLUMN tracking_number TEXT;
ALTER TABLE vendor_orders ADD COLUMN eta INTEGER;            -- expected delivery, ms
ALTER TABLE vendor_orders ADD COLUMN eta_source TEXT;        -- lead-time (our estimate) | vendor (their date)
ALTER TABLE vendor_orders ADD COLUMN sent_at INTEGER;
ALTER TABLE vendor_orders ADD COLUMN delivered_at INTEGER;
ALTER TABLE vendor_orders ADD COLUMN updated_at INTEGER;
