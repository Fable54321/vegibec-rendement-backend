import { pool } from "../db";

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
      CREATE TABLE IF NOT EXISTS candidates_interviews.recovery_uploads (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        client_upload_id uuid NOT NULL UNIQUE,
        uploaded_by_user_id integer NOT NULL REFERENCES public.users(id),
        tablet_label varchar(100),
        filename varchar(200) NOT NULL,
        s3_key text NOT NULL UNIQUE,
        file_size bigint NOT NULL CHECK (file_size > 0),
        file_count integer NOT NULL CHECK (file_count > 0),
        status varchar(20) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'ready')),
        created_at timestamptz NOT NULL DEFAULT now(),
        uploaded_at timestamptz
      );

      CREATE INDEX IF NOT EXISTS recovery_uploads_ready_created_idx
        ON candidates_interviews.recovery_uploads (created_at DESC)
        WHERE status = 'ready';
    `);
    await client.query("COMMIT");
    console.log("Candidate recovery uploads are ready.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void migrate()
  .catch((error) => {
    console.error("Could not create candidate recovery uploads:", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
