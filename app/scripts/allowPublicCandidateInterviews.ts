import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidate_pictures
        ALTER COLUMN user_id DROP NOT NULL;

      ALTER TABLE candidates_interviews.practical_tasks
        ALTER COLUMN created_by DROP NOT NULL;

      CREATE TABLE IF NOT EXISTS candidates_interviews.candidate_shared_notes (
        candidate_id integer UNIQUE
          REFERENCES candidates_interviews.candidates_info(id) ON DELETE CASCADE,
        candidate_number varchar(20) NOT NULL,
        note text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (char_length(note) <= 10000)
      );

      INSERT INTO candidates_interviews.candidate_shared_notes (
        candidate_id,
        candidate_number,
        note,
        updated_at
      )
      SELECT DISTINCT ON (candidate.id)
        candidate.id,
        note.candidate_number,
        note.note,
        note.updated_at
      FROM candidates_interviews.candidate_notes note
      JOIN candidates_interviews.candidates_info candidate
        ON candidate.candidate_number = note.candidate_number
      ORDER BY candidate.id, note.updated_at DESC
      ON CONFLICT (candidate_id) DO NOTHING;
    `);
    await client.query("COMMIT");
    console.log("Public candidate interview storage is ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Could not enable public candidate interviews:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
