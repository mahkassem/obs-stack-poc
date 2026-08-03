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
