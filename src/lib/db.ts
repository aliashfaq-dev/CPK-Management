import { neon } from "@neondatabase/serverless";

const databaseUrl = process.env.DATABASE_URL;

// Do not crash at import time when DATABASE_URL is missing (e.g. a preview
// deployment without env): pages that need the database fail on query, and
// callers such as the live-camera page can fall back gracefully so the
// client-side live detection still works.
export const sql = (
  databaseUrl
    ? neon<false, false>(databaseUrl)
    : () => {
        throw new Error("DATABASE_URL is not configured.");
      }
) as unknown as ReturnType<typeof neon<false, false>>;
