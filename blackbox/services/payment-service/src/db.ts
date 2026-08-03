import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ponytail: boot-time CREATE TABLE IF NOT EXISTS instead of a migration tool.
export async function initDb(): Promise<void> {
  const schema = fs.readFileSync(path.resolve(process.cwd(), "schema.sql"), "utf8");
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(schema);
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`db not ready (attempt ${attempt}), retrying in 1s...`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
