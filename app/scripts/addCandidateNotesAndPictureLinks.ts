import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS candidates_interviews.candidate_interview_pictures (
        interview_id integer NOT NULL
          REFERENCES candidates_interviews.candidates_interviews(id) ON DELETE CASCADE,
        picture_id integer NOT NULL
          REFERENCES candidates_interviews.candidate_pictures(id) ON DELETE CASCADE,
        display_order smallint NOT NULL CHECK (display_order BETWEEN 1 AND 3),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (interview_id, picture_id),
        UNIQUE (interview_id, display_order)
      )
    `);
    await client.query(`
      INSERT INTO candidates_interviews.candidate_interview_pictures (
        interview_id,
        picture_id,
        display_order
      )
      SELECT id, picture_id, 1
      FROM candidates_interviews.candidates_interviews
      WHERE picture_id IS NOT NULL
      ON CONFLICT DO NOTHING
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS candidates_interviews.candidate_notes (
        user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        candidate_number varchar(20) NOT NULL,
        note text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, candidate_number),
        CHECK (char_length(note) <= 10000)
      )
    `);
    await client.query("COMMIT");
    console.log("Candidate notes and picture links are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

void migrate().catch((error) => {
  console.error("Candidate notes and picture links migration failed:", error);
  process.exitCode = 1;
});
