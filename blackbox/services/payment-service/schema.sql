-- ponytail: boot-time migrate, use a real migration tool if schema churns.
CREATE TABLE IF NOT EXISTS payments (
  id           SERIAL PRIMARY KEY,
  order_id     INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  status       TEXT NOT NULL DEFAULT 'succeeded' CHECK (status IN ('succeeded')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
