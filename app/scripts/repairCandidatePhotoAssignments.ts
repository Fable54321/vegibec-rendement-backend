import { pool } from "../db";

async function repair(): Promise<void> {
  try {
    const result = await pool.query<{ id: number }>(`
      UPDATE candidates_interviews.candidate_pictures picture
      SET candidate_id = picture.submitted_candidate_id,
          assignment_issue = NULL
      FROM candidates_interviews.candidates_info candidate
      WHERE picture.candidate_id IS NULL
        AND picture.submitted_candidate_id = candidate.id
      RETURNING picture.id
    `);
    console.log(`Reattached ${result.rowCount ?? 0} candidate photo(s).`);
  } finally {
    await pool.end();
  }
}

void repair();
