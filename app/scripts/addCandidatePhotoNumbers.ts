import { pool } from "../db";

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidates_info
        ADD COLUMN IF NOT EXISTS candidate_number varchar(20);

      ALTER TABLE candidates_interviews.candidates_info
        DROP CONSTRAINT IF EXISTS candidates_info_candidate_number_key;
      DROP INDEX IF EXISTS candidates_interviews.candidates_info_candidate_number_key;
      CREATE INDEX IF NOT EXISTS candidates_info_candidate_number_idx
        ON candidates_interviews.candidates_info (candidate_number)
        WHERE candidate_number IS NOT NULL;

      ALTER TABLE candidates_interviews.candidate_pictures
        ADD COLUMN IF NOT EXISTS candidate_id integer
          REFERENCES candidates_interviews.candidates_info(id),
        ADD COLUMN IF NOT EXISTS client_submission_id uuid,
        ADD COLUMN IF NOT EXISTS display_order smallint CHECK (display_order BETWEEN 1 AND 4);

      CREATE UNIQUE INDEX IF NOT EXISTS candidate_pictures_submission_order_key
        ON candidates_interviews.candidate_pictures (client_submission_id, display_order)
        WHERE client_submission_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS candidate_pictures_candidate_latest_idx
        ON candidates_interviews.candidate_pictures (candidate_id, id DESC)
        WHERE candidate_id IS NOT NULL;
    `);
    await client.query("COMMIT");
    console.log("Candidate photo numbers and roster picture links are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate().catch((error) => {
  console.error("Could not migrate candidate photo numbers:", error);
  process.exitCode = 1;
}).finally(() => pool.end());
