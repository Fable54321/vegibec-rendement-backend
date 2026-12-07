import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidate_pictures
        ALTER COLUMN candidate_id DROP NOT NULL,
        ADD COLUMN IF NOT EXISTS submitted_candidate_id integer,
        ADD COLUMN IF NOT EXISTS submitted_candidate_number varchar(20),
        ADD COLUMN IF NOT EXISTS submitted_candidate_name varchar(150),
        ADD COLUMN IF NOT EXISTS assignment_issue text;

      CREATE INDEX IF NOT EXISTS candidate_pictures_unassigned_idx
        ON candidates_interviews.candidate_pictures (id DESC)
        WHERE candidate_id IS NULL;
    `);
    await client.query("COMMIT");
    console.log("Unassigned candidate photos are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Could not allow unassigned candidate photos:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
