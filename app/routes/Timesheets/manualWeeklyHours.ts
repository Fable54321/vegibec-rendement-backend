import { Router, type RequestHandler } from "express";
import type { Pool, PoolClient } from "pg";
import { pool } from "../../db";
import { requireAppRole } from "../../middleware/auth";

const validWeekEnd = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    date.getUTCDay() === 0
  );
};

const readWeeklyHours = async (
  db: Pick<PoolClient, "query">,
  userId: number,
  weekEnd: string,
) => {
  const result = await db.query(
    `
    WITH daily AS (
      SELECT
        (ws.start_time AT TIME ZONE 'America/Toronto')::date AS day,
        GREATEST(0, SUM(COALESCE(ws.duration_minutes,
          ROUND(EXTRACT(EPOCH FROM ws.end_time - ws.start_time) / 60)
        ) - COALESCE(ws.lunch_duration, 0))) AS minutes
      FROM timesheets.work_sessions ws
      WHERE ws.user_id = $1 AND ws.end_time IS NOT NULL
        AND (ws.start_time AT TIME ZONE 'America/Toronto')::date BETWEEN $2::date - 6 AND $2::date
      GROUP BY day
    )
    SELECT u.id AS user_id,
      COALESCE((SELECT SUM(minutes) FROM daily), 0) AS calculated_minutes,
      COALESCE(ROUND(imported.total_hours * 60), 0) AS imported_minutes,
      imported.user_id IS NOT NULL AS has_imported_hours,
      choice.source
    FROM public.users u
    LEFT JOIN timesheets.imported_weekly_hours imported
      ON imported.user_id = u.id AND imported.week_end = $2::date
    LEFT JOIN timesheets.weekly_hours_source_choices choice
      ON choice.user_id = u.id AND choice.week_start = $2::date - 6
    WHERE u.id = $1
  `,
    [userId, weekEnd],
  );
  const row = result.rows[0];
  if (!row) return null;
  const calculatedMinutes = Number(row.calculated_minutes);
  const importedMinutes = Number(row.imported_minutes);
  return {
    userId,
    calculatedMinutes,
    importedMinutes,
    hasImportedHours: Boolean(row.has_imported_hours),
    realMinutes:
      row.has_imported_hours && row.source === "imported"
        ? importedMinutes
        : calculatedMinutes > 0
          ? calculatedMinutes
          : importedMinutes,
  };
};

export const createManualWeeklyHoursRouter = (
  database: Pick<Pool, "query" | "connect"> = pool,
  authorize: RequestHandler = requireAppRole("time", ["admin", "dev"]),
) => {
  const router = Router();
  router.use(authorize);

  router.get("/:userId", async (req, res) => {
    const userId = Number(req.params.userId);
    const weekEnd = req.query.week_end;
    if (
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !validWeekEnd(weekEnd)
    ) {
      return res
        .status(400)
        .json({ error: "Employé ou fin de semaine invalide" });
    }
    try {
      const hours = await readWeeklyHours(database, userId, weekEnd);
      if (!hours) return res.status(404).json({ error: "Employé introuvable" });
      return res.json({ success: true, hours });
    } catch (error) {
      console.error("Error reading manual weekly hours:", error);
      return res
        .status(500)
        .json({ error: "Impossible de charger les heures de la semaine" });
    }
  });

  router.put("/:userId", async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Non autorisé" });
    const userId = Number(req.params.userId);
    const {
      week_end: weekEnd,
      total_hours: totalHours,
      expected_minutes: expectedMinutes,
    } = req.body ?? {};
    if (
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !validWeekEnd(weekEnd) ||
      typeof totalHours !== "number" ||
      !Number.isFinite(totalHours) ||
      totalHours < 0 ||
      totalHours > 168 ||
      !Number.isSafeInteger(expectedMinutes) ||
      expectedMinutes < 0
    ) {
      return res
        .status(400)
        .json({
          error:
            "Entrez un employé, un dimanche et un total entre 0 et 168 heures",
        });
    }

    let client: PoolClient | undefined;
    try {
      client = await database.connect();
      await client.query("BEGIN");
      const user = await client.query(
        "SELECT id FROM public.users WHERE id = $1 FOR UPDATE",
        [userId],
      );
      if (user.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Employé introuvable" });
      }
      const current = await readWeeklyHours(client, userId, weekEnd);
      if (!current || current.realMinutes !== expectedMinutes) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({
            error: "Les heures ont changé. Actualisez avant d'enregistrer.",
          });
      }

      await client.query(
        `
        INSERT INTO timesheets.imported_weekly_hours (user_id, week_end, total_hours, imported_by_user_id)
        VALUES ($1, $2::date, $3, $4)
        ON CONFLICT (user_id, week_end) DO UPDATE SET
          total_hours = EXCLUDED.total_hours,
          imported_by_user_id = EXCLUDED.imported_by_user_id,
          updated_at = NOW()
      `,
        [userId, weekEnd, totalHours, req.user.id],
      );
      await client.query(
        `
        INSERT INTO timesheets.weekly_hours_source_choices
          (user_id, week_start, source, selected_by_user_id, updated_at)
        VALUES ($1, $2::date - 6, 'imported', $3, NOW())
        ON CONFLICT (user_id, week_start) DO UPDATE SET
          source = 'imported', selected_by_user_id = EXCLUDED.selected_by_user_id, updated_at = NOW()
      `,
        [userId, weekEnd, req.user.id],
      );
      const hours = await readWeeklyHours(client, userId, weekEnd);
      await client.query("COMMIT");
      return res.json({ success: true, hours });
    } catch (error) {
      if (client) await client.query("ROLLBACK");
      console.error("Error saving manual weekly hours:", error);
      return res
        .status(500)
        .json({ error: "Impossible d'enregistrer les heures de la semaine" });
    } finally {
      client?.release();
    }
  });
  return router;
};

export default createManualWeeklyHoursRouter();
