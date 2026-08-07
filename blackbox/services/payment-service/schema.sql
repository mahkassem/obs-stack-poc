-- ponytail: boot-time migrate, use a real migration tool if schema churns.
CREATE TABLE IF NOT EXISTS payments (
  id           SERIAL PRIMARY KEY,
  order_id     INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ponytail: idempotent in-place migration for pre-lifecycle DBs; a real tool if this churns.
ALTER TABLE payments ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('pending', 'succeeded', 'failed'));

-- Same shape as the orders index: GET /payments is per-user, newest first.
CREATE INDEX IF NOT EXISTS payments_user_id_id_idx ON payments (user_id, id DESC);
-- POST /payments checks for an existing payment on the order before creating
-- one (the duplicate-charge guard), so that lookup is on the write path.
CREATE INDEX IF NOT EXISTS payments_order_id_idx ON payments (order_id);
