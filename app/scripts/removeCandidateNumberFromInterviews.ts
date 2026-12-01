import { pool } from "../db";

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");

    const invalidLinks = await client.query<{ count: number }>(`
      SELECT count(*)::integer AS count
      FROM candidates_interviews.candidates_interviews interview
      LEFT JOIN candidates_interviews.candidates_info candidate
        ON candidate.id = interview.candidate_id
      WHERE interview.candidate_id IS NULL OR candidate.id IS NULL
    `);
    if (invalidLinks.rows[0].count > 0) {
      throw new Error(
        `Cannot remove candidate_number: ${invalidLinks.rows[0].count} interview(s) do not have a valid candidate_id.`,
      );
    }

    await client.query(`
      CREATE INDEX IF NOT EXISTS candidates_interviews_candidate_latest_idx
        ON candidates_interviews.candidates_interviews (candidate_id, id DESC);

      ALTER TABLE candidates_interviews.candidates_interviews
        DROP COLUMN IF EXISTS candidate_number;
    `);

    const remainingColumn = await client.query(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'candidates_interviews'
        AND table_name = 'candidates_interviews'
        AND column_name = 'candidate_number'
    `);
    if (remainingColumn.rowCount) {
      throw new Error("candidate_number still exists after the migration.");
    }

    await client.query("COMMIT");
    console.log("Candidate interviews now link to candidates exclusively through candidate_id.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Candidate interview candidate_id migration failed:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
