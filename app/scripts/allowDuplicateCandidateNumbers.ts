import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      CREATE TABLE IF NOT EXISTS candidates_interviews.candidate_shared_notes (
        candidate_id integer
          REFERENCES candidates_interviews.candidates_info(id) ON DELETE CASCADE,
        candidate_number varchar(20) NOT NULL,
        note text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (char_length(note) <= 10000)
      );

      ALTER TABLE candidates_interviews.candidate_shared_notes
        ADD COLUMN IF NOT EXISTS candidate_id integer
          REFERENCES candidates_interviews.candidates_info(id) ON DELETE CASCADE;

      UPDATE candidates_interviews.candidate_shared_notes note
      SET candidate_id = candidate.id
      FROM (
        SELECT candidate_number, min(id) AS id
        FROM candidates_interviews.candidates_info
        WHERE candidate_number IS NOT NULL
        GROUP BY candidate_number
      ) candidate
      WHERE note.candidate_id IS NULL
        AND candidate.candidate_number = note.candidate_number;

      ALTER TABLE candidates_interviews.candidate_shared_notes
        DROP CONSTRAINT IF EXISTS candidate_shared_notes_pkey;

      ALTER TABLE candidates_interviews.candidate_shared_notes
        DROP CONSTRAINT IF EXISTS candidate_shared_notes_candidate_id_key;
      DROP INDEX IF EXISTS candidates_interviews.candidate_shared_notes_candidate_id_key;
      CREATE UNIQUE INDEX candidate_shared_notes_candidate_id_key
        ON candidates_interviews.candidate_shared_notes (candidate_id);

      DO $$
      BEGIN
        IF to_regclass('candidates_interviews.candidate_notes') IS NOT NULL THEN
          INSERT INTO candidates_interviews.candidate_shared_notes (
            candidate_id,
            candidate_number,
            note,
            updated_at
          )
          SELECT DISTINCT ON (candidate.id)
            candidate.id,
            legacy_note.candidate_number,
            legacy_note.note,
            legacy_note.updated_at
          FROM candidates_interviews.candidate_notes legacy_note
          JOIN candidates_interviews.candidates_info candidate
            ON candidate.candidate_number = legacy_note.candidate_number
          ORDER BY candidate.id, legacy_note.updated_at DESC
          ON CONFLICT (candidate_id) DO NOTHING;
        END IF;
      END $$;

      ALTER TABLE candidates_interviews.candidates_info
        DROP CONSTRAINT IF EXISTS candidates_info_candidate_number_key;
      DROP INDEX IF EXISTS candidates_interviews.candidates_info_candidate_number_key;
      CREATE INDEX IF NOT EXISTS candidates_info_candidate_number_idx
        ON candidates_interviews.candidates_info (candidate_number)
        WHERE candidate_number IS NOT NULL;

      UPDATE candidates_interviews.candidate_pictures picture
      SET candidate_id = picture.submitted_candidate_id,
          assignment_issue = NULL
      FROM candidates_interviews.candidates_info candidate
      WHERE picture.candidate_id IS NULL
        AND picture.submitted_candidate_id = candidate.id;
    `);
    await client.query("COMMIT");
    console.log("Duplicate candidate numbers are now allowed.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Could not allow duplicate candidate numbers:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
