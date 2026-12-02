import { pool } from "../db";

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidates_interviews
        ADD COLUMN IF NOT EXISTS section_code text;

      WITH inferred AS (
        SELECT
          interview.id,
          min(section.code) AS section_code
        FROM candidates_interviews.candidates_interviews interview
        JOIN candidates_interviews.answers answer ON answer.interview_id = interview.id
        LEFT JOIN candidates_interviews.questions question ON question.id = answer.question_id
        LEFT JOIN candidates_interviews.practical_tasks task ON task.id = answer.practical_task_id
        JOIN candidates_interviews.sections section
          ON section.id = COALESCE(question.section_id, task.section_id)
        GROUP BY interview.id
        HAVING count(DISTINCT section.code) = 1
      )
      UPDATE candidates_interviews.candidates_interviews interview
      SET section_code = inferred.section_code
      FROM inferred
      WHERE interview.id = inferred.id AND interview.section_code IS NULL;

      CREATE INDEX IF NOT EXISTS candidates_interviews_candidate_section_idx
        ON candidates_interviews.candidates_interviews (candidate_id, section_code, id DESC);
    `);
    await client.query("COMMIT");
    console.log("Candidate interview sections are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Candidate interview section migration failed:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
