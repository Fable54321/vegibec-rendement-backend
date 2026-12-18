import { pool } from "../../db"
import Router from "express"
import { requireAppRole } from "../../middleware/auth";
import manualWeeklyHoursRouter from "./manualWeeklyHours";

const router = Router();
router.use("/weekly-hours/users", manualWeeklyHoursRouter);


const parseDateInput = (value: unknown): Date | null => {
  if (typeof value !== "string" && !(value instanceof Date)) {
    return null;
  }

  const parsed = new Date(value);

  return isNaN(parsed.getTime()) ? null : parsed;
};



router.get(
  "/users/with-worksheet",
  requireAppRole("time", ["admin", "user", "guest", "dev"]),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT 
          u.id,
          u.username,
          u.email,
          u.name,
          u.surname,
          u.is_active,
          u.is_temporary_worker,
          u.uses_worksheet,
          u.employee_number,
          fwi.matricula,
          COALESCE(
            NULLIF(TRIM(u.employee_number), ''),
            NULLIF(TRIM(fwi.matricula), '')
          ) AS payroll_number,
          COALESCE(
            json_agg(
              json_build_object(
                'app_id', a.id,
                'slug', a.slug,
                'role', uar.role
              )
            ) FILTER (WHERE a.id IS NOT NULL),
            '[]'
          ) AS app_roles
        FROM users u
        LEFT JOIN public.foreign_workers_info fwi ON u.id = fwi.user_id
        LEFT JOIN user_app_roles uar ON u.id = uar.user_id
        LEFT JOIN apps a ON uar.app_id = a.id
        WHERE u.uses_worksheet = TRUE
        GROUP BY u.id, fwi.matricula
        ORDER BY u.surname, u.name
      `);

      return res.json({
        success: true,
        users: result.rows,
      });
    } catch (err) {
      console.error("Error fetching users with worksheet:", err);

      return res.status(500).json({
        success: false,
        message: "Server error",
      });
    }
  }
);


router.get(
  "/blocks/by-user",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "Non autorisé" });
      }

      const userId = Number(req.query.user_id);
      const date = typeof req.query.date === "string" ? req.query.date : null;

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "user_id invalide" });
      }

      if (!date) {
        return res.status(400).json({ error: "La date est requise" });
      }

      const sessionsResult = await pool.query(
        `
        SELECT
          ws.id,
          ws.user_id,
          ws.start_time,
          ws.end_time,
          ws.lunch_duration,
          ws.created_at,
          ws.updated_at,
          ws.is_modified,
          ws.modified_at,
          ROUND(EXTRACT(EPOCH FROM (ws.end_time - ws.start_time)) / 60) AS total_minutes
        FROM timesheets.work_sessions ws
        WHERE ws.user_id = $1
          AND ws.end_time IS NOT NULL
          AND (ws.start_time AT TIME ZONE 'America/Toronto')::date = $2::date
        ORDER BY ws.start_time DESC
        `,
        [userId, date],
      );

      const sessions = sessionsResult.rows;

      if (sessions.length === 0) {
        return res.json({
          date,
          has_unapproved_edits: false,
          unapproved_blocks_count: 0,
          blocks: [],
        });
      }

      const sessionIds = sessions.map((s) => Number(s.id));

      const notesResult = await pool.query(
        `
        SELECT
          id,
          work_session_id,
          note,
          created_at
        FROM timesheets.work_session_notes
        WHERE work_session_id = ANY($1::int[])
        ORDER BY created_at ASC
        `,
        [sessionIds],
      );

      const notesBySession = new Map<number, typeof notesResult.rows>();

      for (const note of notesResult.rows) {
        const workSessionId = Number(note.work_session_id);
        const arr = notesBySession.get(workSessionId) || [];
        arr.push(note);
        notesBySession.set(workSessionId, arr);
      }

      const editsSummaryResult = await pool.query(
        `
        SELECT
          work_session_id,
          COUNT(*)::int AS edits_count,
          COUNT(*) FILTER (WHERE is_approved = false)::int AS unapproved_edits_count
        FROM timesheets.work_session_edits
        WHERE work_session_id = ANY($1::int[])
        GROUP BY work_session_id
        `,
        [sessionIds],
      );

      const editsSummaryBySession = new Map<
        number,
        { edits_count: number; unapproved_edits_count: number }
      >();

      for (const row of editsSummaryResult.rows) {
        editsSummaryBySession.set(Number(row.work_session_id), {
          edits_count: Number(row.edits_count),
          unapproved_edits_count: Number(row.unapproved_edits_count),
        });
      }

      const blocks = sessions.map((session) => {
        const summary = editsSummaryBySession.get(Number(session.id));

        const unapprovedEditsCount = summary?.unapproved_edits_count ?? 0;

        return {
          ...session,
          notes: notesBySession.get(Number(session.id)) || [],
          edits_count: summary?.edits_count ?? 0,
          unapproved_edits_count: unapprovedEditsCount,
          has_unapproved_edits: unapprovedEditsCount > 0,
        };
      });

      const unapprovedBlocksCount = blocks.filter(
        (block) => block.has_unapproved_edits,
      ).length;

      res.json({
        date,
        has_unapproved_edits: unapprovedBlocksCount > 0,
        unapproved_blocks_count: unapprovedBlocksCount,
        blocks,
      });
    } catch (err) {
      console.error("Error fetching work blocks by user:", err);
      res.status(500).json({ error: "Erreur serveur" });
    }
  },
);




router.post(
  "/blocks/users/:userId",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    const client = await pool.connect();

    try {
      if (!req.user) {
        return res.status(401).json({ error: "Non autorise" });
      }

      const userId = Number(req.params.userId);
      const startTime = parseDateInput(req.body.start_time);
      const endTime = parseDateInput(req.body.end_time);
      const lunchDuration = Number(req.body.lunch_duration ?? 0);

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      if (!startTime || !endTime) {
        return res.status(400).json({ error: "Les heures de debut et de fin sont requises" });
      }

      if (startTime >= endTime) {
        return res.status(400).json({ error: "L'heure de fin doit etre apres l'heure de debut" });
      }

      const sameLocalDay =
        startTime.toLocaleDateString("en-CA", { timeZone: "America/Toronto" }) ===
        endTime.toLocaleDateString("en-CA", { timeZone: "America/Toronto" });

      if (!sameLocalDay) {
        return res.status(400).json({
          error: "L'heure de debut et l'heure de fin doivent etre dans la meme journee",
        });
      }

      const grossMinutes = Math.round(
        (endTime.getTime() - startTime.getTime()) / 1000 / 60,
      );

      if (
        !Number.isInteger(lunchDuration) ||
        lunchDuration < 0 ||
        lunchDuration > grossMinutes
      ) {
        return res.status(400).json({ error: "Duree du diner invalide" });
      }

      await client.query("BEGIN");

      const userResult = await client.query(
        `SELECT id FROM users WHERE id = $1 AND uses_worksheet = TRUE`,
        [userId],
      );

      if (userResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Utilisateur introuvable" });
      }

      const insertResult = await client.query(
        `
        INSERT INTO timesheets.work_sessions (user_id, start_time, end_time, lunch_duration)
        VALUES ($1, $2, $3, $4)
        RETURNING *
        `,
        [userId, startTime, endTime, lunchDuration],
      );

      await client.query("COMMIT");

      return res.status(201).json({
        session: insertResult.rows[0],
        totalMinutes: grossMinutes,
      });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error creating admin work block:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    } finally {
      client.release();
    }
  },
);

//EXCEL IMPORT SECTION

const isValidWeekEnd = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    date.getUTCDay() === 0;
};


router.get(
  "/weekly-hours/imported/users/:userId",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      const userId = Number(req.params.userId);
      const weekEnd = req.query.week_end;

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({
          error: "ID utilisateur invalide",
        });
      }

      if (
        weekEnd !== undefined && !isValidWeekEnd(weekEnd)
      ) {
        return res.status(400).json({
          error: "Date de fin de semaine invalide",
        });
      }

      const result = await pool.query(
        `
        SELECT
          imported.id,
          imported.user_id,
          imported.week_end::text AS week_end,
          imported.total_hours::float AS total_hours,
          imported.imported_by_user_id,
          imported.created_at,
          imported.updated_at
        FROM timesheets.imported_weekly_hours imported
        WHERE imported.user_id = $1
          AND ($2::date IS NULL OR imported.week_end = $2::date)
        ORDER BY imported.week_end DESC
        `,
        [userId, weekEnd ?? null],
      );

      return res.json({
        success: true,
        user_id: userId,
        entries: result.rows,
      });
    } catch (err) {
      console.error("Error fetching imported weekly hours by user:", err);

      return res.status(500).json({
        error: "Impossible de récupérer les heures hebdomadaires",
      });
    }
  },
);


router.get(
  "/weekly-hours/imported",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      const weekEnd = req.query.week_end;

      if (
        !isValidWeekEnd(weekEnd)
      ) {
        return res.status(400).json({
          error: "Date de fin de semaine invalide",
        });
      }

      const result = await pool.query(
        `
        SELECT
          imported.user_id,
          imported.week_end,
          imported.total_hours::float AS total_hours,
          imported.created_at,
          imported.updated_at
        FROM timesheets.imported_weekly_hours imported
        WHERE imported.week_end = $1::date
        `,
        [weekEnd],
      );

      return res.json({
        success: true,
        entries: result.rows,
      });

    } catch (err) {
      console.error("Error fetching imported weekly hours:", err);

      return res.status(500).json({
        error: "Erreur serveur",
      });
    }
  },
);

router.get(
  "/weekly-hours/source-choice/users/:userId",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      const userId = Number(req.params.userId);
      const weekEnd = req.query.week_end;

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      if (!isValidWeekEnd(weekEnd)) {
        return res.status(400).json({
          error: "Date de fin de semaine invalide",
        });
      }

      const result = await pool.query(
        `
        SELECT choice.source
        FROM timesheets.weekly_hours_source_choices choice
        WHERE choice.user_id = $1
          AND choice.week_start = date_trunc('week', $2::date)::date
        `,
        [userId, weekEnd],
      );

      return res.json({
        user_id: userId,
        week_end: weekEnd,
        source: result.rows[0]?.source ?? null,
      });
    } catch (err) {
      console.error("Error fetching weekly hours source choice:", err);
      return res.status(500).json({
        error: "Impossible de récupérer la source des heures",
      });
    }
  },
);

router.put(
  "/weekly-hours/source-choice/users/:userId",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    const client = await pool.connect();

    try {
      if (!req.user) {
        return res.status(401).json({ error: "Non autorisé" });
      }

      const userId = Number(req.params.userId);
      const { week_end: weekEnd, source } = req.body;

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      if (!isValidWeekEnd(weekEnd)) {
        return res.status(400).json({
          error: "Date de fin de semaine invalide",
        });
      }

      if (source !== "sessions" && source !== "imported") {
        return res.status(400).json({ error: "Source d'heures invalide" });
      }

      await client.query("BEGIN");

      const totals = await client.query(
        `
        SELECT
          GREATEST(0, COALESCE((
            SELECT SUM(
              COALESCE(
                ws.duration_minutes,
                ROUND(EXTRACT(EPOCH FROM ws.end_time - ws.start_time) / 60)
              ) - COALESCE(ws.lunch_duration, 0)
            )
            FROM timesheets.work_sessions ws
            WHERE ws.user_id = $1
              AND ws.end_time IS NOT NULL
              AND date_trunc(
                'week',
                ws.start_time AT TIME ZONE 'America/Toronto'
              )::date = date_trunc('week', $2::date)::date
          ), 0))::bigint AS session_minutes,
          COALESCE((
            SELECT ROUND(SUM(imported.total_hours) * 60)
            FROM timesheets.imported_weekly_hours imported
            WHERE imported.user_id = $1
              AND date_trunc('week', imported.week_end)::date =
                date_trunc('week', $2::date)::date
          ), 0)::bigint AS imported_minutes
        `,
        [userId, weekEnd],
      );

      const sessionMinutes = Number(totals.rows[0]?.session_minutes ?? 0);
      const importedMinutes = Number(totals.rows[0]?.imported_minutes ?? 0);

      if (sessionMinutes <= 0 || importedMinutes <= 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "Les deux sources doivent contenir des heures",
        });
      }

      await client.query(
        `
        INSERT INTO timesheets.weekly_hours_source_choices (
          user_id,
          week_start,
          source,
          selected_by_user_id,
          updated_at
        )
        VALUES (
          $1,
          date_trunc('week', $2::date)::date,
          $3,
          $4,
          NOW()
        )
        ON CONFLICT (user_id, week_start)
        DO UPDATE SET
          source = EXCLUDED.source,
          selected_by_user_id = EXCLUDED.selected_by_user_id,
          updated_at = NOW()
        `,
        [userId, weekEnd, source, req.user.id],
      );

      await client.query("COMMIT");

      return res.json({
        user_id: userId,
        week_end: weekEnd,
        source,
        session_minutes: sessionMinutes,
        imported_minutes: importedMinutes,
      });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error saving weekly hours source choice:", err);
      return res.status(500).json({
        error: "Impossible d'enregistrer la source des heures",
      });
    } finally {
      client.release();
    }
  },
);

router.post(
  "/weekly-hours/import",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          error: "Non autorisé",
        });
      }

      const { entries } = req.body;

      if (!Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({
          error: "Aucune donnée à importer",
        });
      }

      for (const entry of entries) {
        if (
          !entry ||
          typeof entry.payroll_number !== "string" ||
          !/^\d+$/.test(entry.payroll_number.trim()) ||
          !isValidWeekEnd(entry.week_end) ||
          typeof entry.total_hours !== "number" ||
          !Number.isFinite(entry.total_hours) ||
          entry.total_hours < 0 ||
          entry.total_hours > 168
        ) {
          return res.status(400).json({
            error: "Données d'importation invalides",
          });
        }
      }

      const result = await pool.query(
        `
        WITH imported AS (
          SELECT *
          FROM jsonb_to_recordset($1::jsonb) AS x(
            payroll_number TEXT,
            week_end DATE,
            total_hours NUMERIC
          )
        ),
        payroll_users AS (
          SELECT
            u.id AS user_id,
            NULLIF(LTRIM(COALESCE(
              NULLIF(TRIM(u.employee_number), ''),
              NULLIF(TRIM(fwi.matricula), '')
            ), '0'), '') AS payroll_number
          FROM public.users u
          LEFT JOIN public.foreign_workers_info fwi
            ON fwi.user_id = u.id
        ),
        unique_payroll_users AS (
          SELECT payroll_number, MIN(user_id) AS user_id
          FROM payroll_users
          WHERE payroll_number IS NOT NULL
          GROUP BY payroll_number
          HAVING COUNT(DISTINCT user_id) = 1
        ),
        matched AS (
          SELECT DISTINCT
            p.user_id,
            i.week_end,
            i.total_hours
          FROM imported i
          JOIN unique_payroll_users p
            ON p.payroll_number = LTRIM(TRIM(i.payroll_number), '0')
        )
        INSERT INTO timesheets.imported_weekly_hours (
          user_id,
          week_end,
          total_hours,
          imported_by_user_id
        )
        SELECT
          m.user_id,
          m.week_end,
          m.total_hours,
          $2
        FROM matched m
        ON CONFLICT (user_id, week_end)
        DO NOTHING
        RETURNING *
        `,
        [JSON.stringify(entries), req.user.id],
      );

      const conflicts = await pool.query(
        `
        WITH incoming AS (
          SELECT *
          FROM jsonb_to_recordset($1::jsonb) AS x(
            payroll_number TEXT,
            week_end DATE,
            total_hours NUMERIC
          )
        ),
        payroll_users AS (
          SELECT
            u.id AS user_id,
            NULLIF(LTRIM(COALESCE(
              NULLIF(TRIM(u.employee_number), ''),
              NULLIF(TRIM(fwi.matricula), '')
            ), '0'), '') AS payroll_number
          FROM public.users u
          LEFT JOIN public.foreign_workers_info fwi
            ON fwi.user_id = u.id
        ),
        unique_payroll_users AS (
          SELECT payroll_number, MIN(user_id) AS user_id
          FROM payroll_users
          WHERE payroll_number IS NOT NULL
          GROUP BY payroll_number
          HAVING COUNT(DISTINCT user_id) = 1
        ),
        matched AS (
          SELECT DISTINCT
            payroll_user.user_id,
            incoming.payroll_number,
            incoming.week_end
          FROM incoming
          JOIN unique_payroll_users payroll_user
            ON payroll_user.payroll_number =
              LTRIM(TRIM(incoming.payroll_number), '0')
        )
        SELECT
          matched.user_id,
          users.name,
          users.surname,
          matched.payroll_number,
          matched.week_end::text AS week_end,
          sessions.session_minutes,
          ROUND(imported.total_hours * 60)::bigint AS imported_minutes
        FROM matched
        JOIN public.users users ON users.id = matched.user_id
        JOIN timesheets.imported_weekly_hours imported
          ON imported.user_id = matched.user_id
          AND imported.week_end = matched.week_end
        CROSS JOIN LATERAL (
          SELECT GREATEST(
            0,
            COALESCE(SUM(
              COALESCE(
                ws.duration_minutes,
                ROUND(EXTRACT(EPOCH FROM ws.end_time - ws.start_time) / 60)
              ) - COALESCE(ws.lunch_duration, 0)
            ), 0)
          )::bigint AS session_minutes
          FROM timesheets.work_sessions ws
          WHERE ws.user_id = matched.user_id
            AND ws.end_time IS NOT NULL
            AND (ws.start_time AT TIME ZONE 'America/Toronto')::date
              BETWEEN matched.week_end - 6 AND matched.week_end
        ) sessions
        LEFT JOIN timesheets.weekly_hours_source_choices choice
          ON choice.user_id = matched.user_id
          AND choice.week_start = date_trunc(
            'week',
            matched.week_end
          )::date
        WHERE sessions.session_minutes > 0
          AND imported.total_hours > 0
          AND choice.source IS NULL
        ORDER BY matched.week_end DESC, users.surname, users.name
        `,
        [JSON.stringify(entries)],
      );

      return res.json({
        success: true,
        received_count: entries.length,
        imported_count: result.rowCount,
        skipped_count: entries.length - (result.rowCount ?? 0),
        imported: result.rows,
        source_conflicts: conflicts.rows,
      });

    } catch (err) {
      console.error("Error importing weekly hours:", err);

      return res.status(500).json({
        error: "Erreur lors de l'importation des heures",
      });
    }
  },
);


router.patch(
  "/blocks/:blockId/users/:userId",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    const client = await pool.connect();

    try {
      if (!req.user) {
        return res.status(401).json({ error: "Non autorisé" });
      }

      const blockId = Number(req.params.blockId);
      const userId = Number(req.params.userId);
      const { start_time, end_time, reason, lunch_duration } = req.body;

      if (!Number.isInteger(blockId) || blockId <= 0) {
        return res.status(400).json({ error: "ID de bloc invalide" });
      }

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      if (
        start_time === undefined &&
        end_time === undefined &&
        lunch_duration === undefined
      ) {
        return res.status(400).json({ error: "Aucune modification fournie" });
      }

      await client.query("BEGIN");

      const ownershipResult = await client.query(
        `
        SELECT id, user_id, start_time, end_time, lunch_duration
        FROM timesheets.work_sessions
        WHERE id = $1
          AND user_id = $2
        FOR UPDATE
        `,
        [blockId, userId],
      );

      if (ownershipResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Bloc introuvable pour cet utilisateur" });
      }

      const existingSession = ownershipResult.rows[0];

      const existingStartTime = new Date(existingSession.start_time);
      const existingEndTime = existingSession.end_time
        ? new Date(existingSession.end_time)
        : null;
      const existingLunchDuration = Number(existingSession.lunch_duration ?? 0);

      let newStartTime = existingStartTime;
      let newEndTime = existingEndTime;
      let newLunchDuration = existingLunchDuration;

      if (start_time !== undefined) {
        const parsedStartTime = parseDateInput(start_time);

        if (!parsedStartTime) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Heure de début invalide" });
        }

        newStartTime = parsedStartTime;
      }

      if (end_time !== undefined) {
        if (end_time === null || end_time === "") {
          newEndTime = null;
        } else {
          const parsedEndTime = parseDateInput(end_time);

          if (!parsedEndTime) {
            await client.query("ROLLBACK");
            return res.status(400).json({ error: "Heure de fin invalide" });
          }

          newEndTime = parsedEndTime;
        }
      }

      if (lunch_duration !== undefined) {
        const parsedLunchDuration = Number(lunch_duration);

        if (
          !Number.isInteger(parsedLunchDuration) ||
          parsedLunchDuration < 0
        ) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Durée du dîner invalide" });
        }

        newLunchDuration = parsedLunchDuration;
      }

      if (newEndTime && newStartTime >= newEndTime) {
        await client.query("ROLLBACK");
        return res
          .status(400)
          .json({ error: "L'heure de fin doit être après l'heure de début" });
      }

      const hasTimeChanged =
        existingStartTime.getTime() !== newStartTime.getTime() ||
        (existingEndTime === null ? null : existingEndTime.getTime()) !==
          (newEndTime === null ? null : newEndTime.getTime());

      const hasLunchChanged = existingLunchDuration !== newLunchDuration;

      if (!hasTimeChanged && !hasLunchChanged) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Aucune modification détectée" });
      }

      const editResult = await client.query(
        `
        INSERT INTO timesheets.work_session_edits (
          work_session_id,
          previous_start_time,
          previous_end_time,
          new_start_time,
          new_end_time,
          previous_lunch_duration,
          new_lunch_duration,
          reason,
          edited_by_user_id,
          is_approved
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
        RETURNING *
        `,
        [
          blockId,
          existingStartTime,
          existingEndTime,
          newStartTime,
          newEndTime,
          existingLunchDuration,
          newLunchDuration,
          typeof reason === "string" ? reason.trim() || null : null,
          req.user.id,
        ],
      );

      const updateResult = await client.query(
        `
        UPDATE timesheets.work_sessions
        SET start_time = $1,
            end_time = $2,
            lunch_duration = $3,
            updated_at = NOW(),
            is_modified = true,
            modified_at = NOW()
        WHERE id = $4
        RETURNING
          *,
          CASE
            WHEN end_time IS NULL THEN NULL
            ELSE ROUND(EXTRACT(EPOCH FROM (end_time - start_time)) / 60)
          END AS total_minutes
        `,
        [newStartTime, newEndTime, newLunchDuration, blockId],
      );

      await client.query("COMMIT");

      res.json({
        block: updateResult.rows[0],
        edit: editResult.rows[0],
      });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error updating admin work block:", err);
      res.status(500).json({ error: "Erreur serveur" });
    } finally {
      client.release();
    }
  },
);


router.get("/blocks/:blockId/users/:userId/edits", requireAppRole("time", ["admin", "dev"]) , async (req, res) => {
  try {

    
    if (!req.user) {
      return res.status(401).json({ error: "Non autorisé" });
    }

  

    const blockId = Number(req.params.blockId);
    const userId = Number(req.params.userId);

    if (!Number.isInteger(blockId) || blockId <= 0) {
      return res.status(400).json({ error: "ID de bloc invalide" });
    }

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: "ID utilisateur invalide" });
    }

    const ownershipResult = await pool.query(
      `
      SELECT id
      FROM timesheets.work_sessions
      WHERE id = $1
        AND user_id = $2
      `,
      [blockId, userId],
    );

    if (ownershipResult.rows.length === 0) {
      return res.status(404).json({ error: "Bloc introuvable pour cet utilisateur" });
    }

    const editsResult = await pool.query(
      `
      SELECT
        id,
        work_session_id,
        previous_start_time,
        previous_end_time,
        new_start_time,
        new_end_time,
        previous_duration_minutes,
        new_duration_minutes,
        reason,
        edited_by_user_id,
        created_at,
        is_approved
      FROM timesheets.work_session_edits
      WHERE work_session_id = $1
      ORDER BY created_at DESC
      `,
      [blockId],
    );

    res.json({
      blockId,
      userId,
      edits: editsResult.rows,
    });
  } catch (err) {
    console.error("Error fetching admin block edits:", err);
    res.status(500).json({ error: "Erreur serveur" });
  }
});


router.patch(
  "/edits/:editId/approval",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "Non autorisé" });
      }

      const editId = Number(req.params.editId);
      const { isApproved } = req.body;

      if (!Number.isInteger(editId) || editId <= 0) {
        return res.status(400).json({ error: "ID de modification invalide" });
      }

      if (typeof isApproved !== "boolean") {
        return res.status(400).json({ error: "isApproved doit être un booléen" });
      }

      const result = await pool.query(
        `
        UPDATE timesheets.work_session_edits
        SET is_approved = $2
        WHERE id = $1
        RETURNING
          id,
          work_session_id,
          previous_start_time,
          previous_end_time,
          new_start_time,
          new_end_time,
          previous_duration_minutes,
          new_duration_minutes,
          reason,
          edited_by_user_id,
          created_at,
          is_approved
        `,
        [editId, isApproved],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Modification introuvable" });
      }

      res.json({
        message: isApproved
          ? "Modification approuvée avec succès"
          : "Approbation retirée avec succès",
        edit: result.rows[0],
      });
    } catch (err) {
      console.error("Error updating work session edit approval:", err);
      res.status(500).json({ error: "Erreur serveur" });
    }
  },
);

export default router;
