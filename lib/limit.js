import { db } from './db.js';

// Fixed-window counter in Postgres. Returns false once the caller is over the limit.
export async function allow(key, limit, windowSec, by = 1) {
  const q = await db();
  const r = await q(
    `INSERT INTO rate(k, n, reset_at) VALUES($1, $2, now() + ($3 || ' seconds')::interval)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN rate.reset_at < now() THEN $2 ELSE rate.n + $2 END,
       reset_at = CASE WHEN rate.reset_at < now() THEN now() + ($3 || ' seconds')::interval ELSE rate.reset_at END
     RETURNING n`,
    [key, by, String(windowSec)],
  );
  return r.rows[0].n <= limit;
}

export const LIMITS = {
  signupsPerIpPerDay: 20, // counts every attempt, so invite codes can't be guessed in bulk
  requestsPerMinute: 120,
  savesPerDay: 500,
  memoriesPerAccount: 5000,
};
