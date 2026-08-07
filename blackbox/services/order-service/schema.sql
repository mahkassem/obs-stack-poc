-- ponytail: boot-time migrate, use a real migration tool if schema churns.
CREATE TABLE IF NOT EXISTS orders (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  product_id   INTEGER NOT NULL,
  qty          INTEGER NOT NULL CHECK (qty > 0),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Inbox: dedupes internal events (x-event-id) so redelivered jobs are no-ops.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id     UUID PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- GET /orders filters by user_id and sorts by id DESC, and the UI polls it
-- while waiting for a purchase to settle — so this is the hottest read in the
-- system. Without the index it is a sequential scan whose cost grows with the
-- whole table, not with one user's orders. Measured at 187k rows: 35.1ms per
-- call and order-db burning 3.6 CPU cores; with the index, 0.049ms. The table
-- was small enough for this not to matter for a long time, which is exactly
-- what makes it dangerous — it degrades quietly as the data grows.
CREATE INDEX IF NOT EXISTS orders_user_id_id_idx ON orders (user_id, id DESC);
