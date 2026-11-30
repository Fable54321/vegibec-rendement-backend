import { pool } from "../db";

async function migrate(): Promise<void> {
  try {
    await pool.query(`
      ALTER TABLE candidates_interviews.candidate_pictures
        ADD COLUMN IF NOT EXISTS is_additional boolean NOT NULL DEFAULT false
    `);
    console.log("Additional candidate photos are ready.");
  } finally {
    await pool.end();
  }
}

void migrate().catch((error) => {
  console.error("Additional candidate photos migration failed:", error);
  process.exitCode = 1;
});
