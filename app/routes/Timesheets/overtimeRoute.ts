import { Router } from "express";
import { pool } from "../../db";
import { requireAppRole } from "../../middleware/auth";

const router = Router();

type OvertimeQuery = {
  start?: unknown;
  end?: unknown;
};

const getDateFilter = (query: OvertimeQuery, userId: number) => {
  const start = typeof query.start === "string" ? query.start : null;
  const end = typeof query.end === "string" ? query.end : null;

  if (start && isNaN(Date.parse(start))) {
    return { error: "Date de début invalide" };
  }

  if (end && isNaN(Date.parse(end))) {
    return { error: "Date de fin invalide" };
  }

  const values: Array<number | string> = [userId];
  const whereClauses = ["ow.user_id = $1"];

  if (start) {
    values.push(start);
    whereClauses.push(
      `ow.week_start >= date_trunc('week', $${values.length}::date)::date`,
    );
  }

  if (end) {
    values.push(end);
    whereClauses.push(
      `ow.week_start <= date_trunc('week', $${values.length}::date)::date`,
    );
  }

  return { values, whereClauses };
};

const getOvertime = async (userId: number, query: OvertimeQuery) => {
  const filter = getDateFilter(query, userId);

  if ("error" in filter) {
    return filter;
  }

  const result = await pool.query(
    `
      SELECT
        ow.week_start,
        ow.week_start + 6 AS week_end,
        ow.worked_minutes,
        ow.holiday_minutes,
        ow.total_minutes,
        ow.total_minutes AS qualifying_minutes,
        ow.total_minutes / 60.0 AS total_hours,
        ow.banked_minutes,
        ow.banked_minutes / 60.0 AS banked_hours
      FROM timesheets.user_overtime_weeks ow
      WHERE ${filter.whereClauses.join(" AND ")}
      ORDER BY ow.week_start DESC
    `,
    filter.values,
  );

  const hasDateFilter =
    typeof query.start === "string" || typeof query.end === "string";
  let calculatedBankedMinutes: number;
  let manualAdjustmentMinutes = 0;

  if (hasDateFilter) {
    calculatedBankedMinutes = result.rows.reduce(
      (total, week) => total + Number(week.banked_minutes),
      0,
    );
  } else {
    const totalResult = await pool.query(
      `
        SELECT
          COALESCE((
            SELECT total_banked_minutes
            FROM timesheets.user_overtime_totals
            WHERE user_id = $1
          ), 0) AS calculated_banked_minutes,
          COALESCE((
            SELECT SUM(adjustment_minutes)
            FROM timesheets.user_overtime_adjustments
            WHERE user_id = $1
          ), 0) AS manual_adjustment_minutes
      `,
      [userId],
    );
    calculatedBankedMinutes = Number(
      totalResult.rows[0]?.calculated_banked_minutes ?? 0,
    );
    manualAdjustmentMinutes = Number(
      totalResult.rows[0]?.manual_adjustment_minutes ?? 0,
    );
  }

  const totalBankedMinutes = Math.max(
    0,
    calculatedBankedMinutes + manualAdjustmentMinutes,
  );

  return {
    weeks: result.rows,
    calculated_banked_minutes: calculatedBankedMinutes,
    manual_adjustment_minutes: manualAdjustmentMinutes,
    total_banked_minutes: totalBankedMinutes,
    total_banked_hours: totalBankedMinutes / 60,
  };
};

router.get("/", async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Non autorisé" });
    }

    const result = await getOvertime(req.user.id, req.query);

    if ("error" in result) {
      return res.status(400).json(result);
    }

    return res.json(result);
  } catch (err) {
    console.error("Error fetching overtime:", err);
    return res.status(500).json({ error: "Erreur serveur" });
  }
});

router.get(
  "/totals",
  requireAppRole("time", ["user","admin", "dev"]),
  async (req, res) => {
    try {
      const result = await pool.query(`
        WITH adjustments AS (
          SELECT
            user_id,
            SUM(adjustment_minutes) AS adjustment_minutes
          FROM timesheets.user_overtime_adjustments
          GROUP BY user_id
        )
        SELECT
          u.id AS user_id,

          COALESCE(
            ot.total_banked_minutes, 0
          ) AS calculated_banked_minutes,

          COALESCE(
            a.adjustment_minutes, 0
          ) AS manual_adjustment_minutes,

          GREATEST(
            0,
            COALESCE(ot.total_banked_minutes, 0)
            + COALESCE(a.adjustment_minutes, 0)
          ) AS total_banked_minutes

        FROM public.users u

        LEFT JOIN timesheets.user_overtime_totals ot
          ON ot.user_id = u.id

        LEFT JOIN adjustments a
          ON a.user_id = u.id
      `);

      const users = result.rows.map((row) => ({
        user_id: Number(row.user_id),
        calculated_banked_minutes: Number(
          row.calculated_banked_minutes
        ),
        manual_adjustment_minutes: Number(
          row.manual_adjustment_minutes
        ),
        total_banked_minutes: Number(
          row.total_banked_minutes
        ),
        total_banked_hours:
          Number(row.total_banked_minutes) / 60,
      }));

      const grandTotalMinutes = users.reduce(
        (total, user) => total + user.total_banked_minutes,
        0,
      );

      return res.json({
        users,
        grand_total_banked_minutes: grandTotalMinutes,
        grand_total_banked_hours: grandTotalMinutes / 60,
      });

    } catch (err) {
      console.error("Error fetching overtime totals:", err);

      return res.status(500).json({
        error: "Erreur serveur",
      });
    }
  },
);

router.get(
  "/value",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      const result = await pool.query(`
        WITH adjustments AS (
          SELECT
            user_id,
            SUM(adjustment_minutes) AS adjustment_minutes
          FROM timesheets.user_overtime_adjustments
          GROUP BY user_id
        ),
        balances AS (
          SELECT
            u.id AS user_id,
            GREATEST(
              0,
              COALESCE(ot.total_banked_minutes, 0)
              + COALESCE(a.adjustment_minutes, 0)
            ) AS banked_minutes,
            s.hourly_wage
          FROM public.users u
          LEFT JOIN timesheets.user_overtime_totals ot
            ON ot.user_id = u.id
          LEFT JOIN adjustments a
            ON a.user_id = u.id
          LEFT JOIN timesheets.salaries s
            ON s.user_id = u.id
          WHERE u.is_active = true
        )
        SELECT
          COALESCE(SUM(banked_minutes), 0)
            AS total_banked_minutes,

          COALESCE(SUM(banked_minutes), 0) / 60.0
            AS total_banked_hours,

          ROUND(
            COALESCE(
              SUM(banked_minutes / 60.0 * hourly_wage),
              0
            ),
            2
          ) AS total_banked_value,

          COUNT(*) FILTER (
            WHERE banked_minutes > 0
              AND hourly_wage IS NULL
          ) AS employees_missing_salary,

          COALESCE(
            SUM(banked_minutes) FILTER (
              WHERE hourly_wage IS NULL
            ),
            0
          ) AS unvalued_banked_minutes

        FROM balances
        WHERE banked_minutes > 0
      `);

      const row = result.rows[0];

      return res.json({
        total_banked_minutes: Number(row.total_banked_minutes),
        total_banked_hours: Number(row.total_banked_hours),
        total_banked_value: Number(row.total_banked_value),
        employees_missing_salary: Number(row.employees_missing_salary),
        unvalued_banked_minutes: Number(row.unvalued_banked_minutes),
        currency: "CAD",
      });
    } catch (err) {
      console.error("Error fetching overtime value:", err);

      return res.status(500).json({
        error: "Impossible de calculer la valeur des heures en banque",
      });
    }
  },
);

router.get(
  "/:userId",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      const userId = Number(req.params.userId);

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      const result = await getOvertime(userId, req.query);

      if ("error" in result) {
        return res.status(400).json(result);
      }

      return res.json(result);
    } catch (err) {
      console.error("Error fetching overtime for user:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  },
);

router.get(
  "/:userId/adjustments",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    try {
      const userId = Number(req.params.userId);

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      const result = await pool.query(
        `
          SELECT
            adjustment.id,
            adjustment.user_id,
            adjustment.adjustment_minutes,
            adjustment.reason,
            adjustment.adjusted_by_user_id,
            adjustment.created_at,
            CONCAT_WS(' ', admin.surname, admin.name) AS adjusted_by_name
          FROM timesheets.user_overtime_adjustments adjustment
          LEFT JOIN public.users admin
            ON admin.id = adjustment.adjusted_by_user_id
          WHERE adjustment.user_id = $1
          ORDER BY adjustment.created_at DESC, adjustment.id DESC
          LIMIT 50
        `,
        [userId],
      );

      return res.json({ adjustments: result.rows });
    } catch (err) {
      console.error("Error fetching overtime adjustments:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  },
);

router.post(
  "/:userId/adjustments",
  requireAppRole("time", ["admin", "dev"]),
  async (req, res) => {
    const client = await pool.connect();

    try {
      if (!req.user) {
        return res.status(401).json({ error: "Non autorisé" });
      }

      const userId = Number(req.params.userId);
      const targetTotalMinutes = Number(req.body.target_total_minutes);
      const reason = typeof req.body.reason === "string"
        ? req.body.reason.trim()
        : "";

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "ID utilisateur invalide" });
      }

      if (
        !Number.isInteger(targetTotalMinutes) ||
        targetTotalMinutes < 0 ||
        targetTotalMinutes > 180000
      ) {
        return res.status(400).json({
          error: "Le nouveau solde doit être compris entre 0 et 3000 heures",
        });
      }

     

      await client.query("BEGIN");

      const userResult = await client.query(
        `SELECT id FROM public.users WHERE id = $1 FOR UPDATE`,
        [userId],
      );

      if (userResult.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Utilisateur introuvable" });
      }

      const balanceResult = await client.query(
        `
          SELECT
            COALESCE((
              SELECT total_banked_minutes
              FROM timesheets.user_overtime_totals
              WHERE user_id = $1
            ), 0) + COALESCE((
              SELECT SUM(adjustment_minutes)
              FROM timesheets.user_overtime_adjustments
              WHERE user_id = $1
            ), 0) AS total_banked_minutes
        `,
        [userId],
      );

      const currentTotal = Number(
        balanceResult.rows[0]?.total_banked_minutes ?? 0,
      );
      const adjustmentMinutes = targetTotalMinutes - currentTotal;

      if (adjustmentMinutes === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Le nouveau solde est identique au solde actuel",
        });
      }

      const insertResult = await client.query(
        `
          INSERT INTO timesheets.user_overtime_adjustments (
            user_id,
            adjustment_minutes,
            reason,
            adjusted_by_user_id
          )
          VALUES ($1, $2, $3, $4)
          RETURNING
            id,
            user_id,
            adjustment_minutes,
            reason,
            adjusted_by_user_id,
            created_at
        `,
        [userId, adjustmentMinutes, reason, req.user.id],
      );

      await client.query("COMMIT");

      return res.status(201).json({
        adjustment: insertResult.rows[0],
        total_banked_minutes: targetTotalMinutes,
      });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error creating overtime adjustment:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    } finally {
      client.release();
    }
  },
);

export default router;
