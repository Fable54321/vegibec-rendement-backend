import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidates_interviews
        ALTER COLUMN candidate_id DROP NOT NULL;

      CREATE INDEX IF NOT EXISTS candidates_interviews_unassigned_idx
        ON candidates_interviews.candidates_interviews (id DESC)
        WHERE candidate_id IS NULL;
    `);
    await client.query("COMMIT");
    console.log("Unassigned candidate interviews are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Could not allow unassigned candidate interviews:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
