import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidates_info
        ADD COLUMN IF NOT EXISTS is_manual_entry boolean NOT NULL DEFAULT false;

      ALTER TABLE candidates_interviews.candidates_info
        DROP CONSTRAINT IF EXISTS candidates_info_candidate_number_key;
      DROP INDEX IF EXISTS candidates_interviews.candidates_info_candidate_number_key;
      CREATE INDEX IF NOT EXISTS candidates_info_candidate_number_idx
        ON candidates_interviews.candidates_info (candidate_number)
        WHERE candidate_number IS NOT NULL;
    `);
    await client.query("COMMIT");
    console.log("Manual candidate entries are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Manual candidate entry migration failed:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
