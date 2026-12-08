import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      ALTER TABLE candidates_interviews.recovery_uploads
        ALTER COLUMN uploaded_by_user_id DROP NOT NULL;
    `);
    await client.query("COMMIT");
    console.log("Anonymous candidate recovery uploads are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Could not allow anonymous candidate recovery uploads:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
