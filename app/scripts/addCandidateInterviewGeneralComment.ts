import { pool } from "../db";

async function migrate(): Promise<void> {
  try {
    await pool.query(`
      ALTER TABLE candidates_interviews.candidates_interviews
        ADD COLUMN IF NOT EXISTS general_information_comment text
    `);
    console.log("Candidate interview general information comments are ready.");
  } finally {
    await pool.end();
  }
}

void migrate().catch((error) => {
  console.error("Candidate interview general information comment migration failed:", error);
  process.exitCode = 1;
});
