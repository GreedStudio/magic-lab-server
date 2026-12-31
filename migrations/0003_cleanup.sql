CREATE UNIQUE INDEX idx_one_processing ON spell_requests(user_id) WHERE status = 'processing';
CREATE INDEX idx_orders_expiration ON orders(status,expires_at);
CREATE INDEX idx_rates_cleanup ON rate_limits(window_start);
CREATE INDEX idx_ledger_cleanup ON credit_ledger(created_at);
CREATE INDEX idx_spells_cleanup ON spell_requests(updated_at) WHERE status != 'processing';
CREATE INDEX idx_orders_cleanup ON orders(created_at) WHERE status != 'pending';
