import { pool } from "../db";

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.candidates_info
        ADD COLUMN IF NOT EXISTS is_blacklisted boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS is_taken boolean,
        ADD COLUMN IF NOT EXISTS not_taken_comment text,
        ADD COLUMN IF NOT EXISTS decision_updated_at timestamptz;

      UPDATE candidates_interviews.candidates_info
      SET decision_updated_at = now()
      WHERE decision_updated_at IS NULL
        AND (is_blacklisted OR is_taken IS NOT NULL);

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conname = 'candidates_info_interview_decision_check'
            AND conrelid = 'candidates_interviews.candidates_info'::regclass
        ) THEN
          ALTER TABLE candidates_interviews.candidates_info
            ADD CONSTRAINT candidates_info_interview_decision_check
            CHECK (
              (NOT is_blacklisted AND is_taken IS NULL AND not_taken_comment IS NULL)
              OR (NOT is_blacklisted AND is_taken IS TRUE AND not_taken_comment IS NULL)
              OR (NOT is_blacklisted AND is_taken IS FALSE AND not_taken_comment IS NOT NULL)
              OR (is_blacklisted AND is_taken IS FALSE AND not_taken_comment IS NULL)
            );
        END IF;
      END $$;

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conname = 'candidates_info_not_taken_comment_length_check'
            AND conrelid = 'candidates_interviews.candidates_info'::regclass
        ) THEN
          ALTER TABLE candidates_interviews.candidates_info
            ADD CONSTRAINT candidates_info_not_taken_comment_length_check
            CHECK (not_taken_comment IS NULL OR char_length(not_taken_comment) <= 5000);
        END IF;
      END $$;
    `);
    await client.query("COMMIT");
    console.log("Candidate interview decisions are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Candidate interview decision migration failed:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
