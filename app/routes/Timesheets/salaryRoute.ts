import { Router } from "express";
import { pool } from "../../db";
import { requireAppRole } from "../../middleware/auth";
import { adjustBankForSalaryChange } from "./salaryCalculations";

const router = Router();

const isDateOnly = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
};

router.use(requireAppRole("time", ["admin", "dev"]));

router.get("/:userId", async (req, res) => {
  try {
    const userId = Number(req.params.userId);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: "ID utilisateur invalide" });
    }

    const [userResult, salaryResult] = await Promise.all([
      pool.query(`SELECT id FROM public.users WHERE id = $1`, [userId]),
      pool.query(
        `
          SELECT
            id,
            user_id,
            hourly_wage::float AS hourly_wage,
            effective_from::text AS effective_from,
            created_at,
            updated_at
          FROM timesheets.salaries
          WHERE user_id = $1
          ORDER BY effective_from DESC, id DESC
        `,
        [userId],
      ),
    ]);

    if (userResult.rowCount === 0) {
      return res.status(404).json({ error: "Utilisateur introuvable" });
    }

    const currentSalary = salaryResult.rows.find(
      (salary) => salary.effective_from <= new Date().toISOString().slice(0, 10),
    ) ?? null;

    return res.json({
      current_salary: currentSalary,
      salaries: salaryResult.rows,
    });
  } catch (err) {
    console.error("Error fetching salary history:", err);
    return res.status(500).json({ error: "Erreur serveur" });
  }
});

router.post("/:userId", async (req, res) => {
  const client = await pool.connect();

  try {
    if (!req.user) {
      return res.status(401).json({ error: "Non autorisé" });
    }

    const userId = Number(req.params.userId);
    const hourlyWage = Number(req.body.hourly_wage);
    const effectiveFrom = req.body.effective_from;
    const adjustBankedHours = req.body.adjust_banked_hours;

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: "ID utilisateur invalide" });
    }

    if (!Number.isFinite(hourlyWage) || hourlyWage <= 0 || hourlyWage > 10000) {
      return res.status(400).json({ error: "Salaire horaire invalide" });
    }

    if (!isDateOnly(effectiveFrom)) {
      return res.status(400).json({ error: "Date d'entrée en vigueur invalide" });
    }

    if (typeof adjustBankedHours !== "boolean") {
      return res.status(400).json({
        error: "La décision concernant la banque d'heures est requise",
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

    const previousSalaryResult = await client.query(
      `
        SELECT id, hourly_wage::float AS hourly_wage, effective_from
        FROM timesheets.salaries
        WHERE user_id = $1
          AND effective_from <= $2::date
        ORDER BY effective_from DESC, id DESC
        LIMIT 1
        FOR UPDATE
      `,
      [userId, effectiveFrom],
    );
    const previousHourlyWage = previousSalaryResult.rows[0]
      ? Number(previousSalaryResult.rows[0].hourly_wage)
      : null;

    if (adjustBankedHours && (!previousHourlyWage || previousHourlyWage <= 0)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Aucun salaire précédent ne permet d'ajuster la banque",
      });
    }

    const salaryResult = await client.query(
      `
        INSERT INTO timesheets.salaries (
          user_id,
          hourly_wage,
          effective_from
        )
        VALUES ($1, $2, $3::date)
        ON CONFLICT (user_id, effective_from)
        DO UPDATE SET
          hourly_wage = EXCLUDED.hourly_wage,
          updated_at = NOW()
        RETURNING
          id,
          user_id,
          hourly_wage::float AS hourly_wage,
          effective_from::text AS effective_from,
          created_at,
          updated_at
      `,
      [userId, hourlyWage, effectiveFrom],
    );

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
    const previousBankedMinutes = Math.max(
      0,
      Number(balanceResult.rows[0]?.total_banked_minutes ?? 0),
    );

    let newBankedMinutes = previousBankedMinutes;
    let bankAdjustmentMinutes = 0;

    if (adjustBankedHours && previousHourlyWage) {
      newBankedMinutes = adjustBankForSalaryChange(
        previousBankedMinutes,
        previousHourlyWage,
        hourlyWage,
      );
      bankAdjustmentMinutes = newBankedMinutes - previousBankedMinutes;

      if (bankAdjustmentMinutes !== 0) {
        await client.query(
          `
            INSERT INTO timesheets.user_overtime_adjustments (
              user_id,
              adjustment_minutes,
              reason,
              adjusted_by_user_id
            )
            VALUES ($1, $2, $3, $4)
          `,
          [
            userId,
            bankAdjustmentMinutes,
            "Ajustement suivant une modification salariale",
            req.user.id,
          ],
        );
      }
    }

    const currentSalaryResult = await client.query(
      `
        SELECT
          id,
          user_id,
          hourly_wage::float AS hourly_wage,
          effective_from::text AS effective_from,
          created_at,
          updated_at
        FROM timesheets.salaries
        WHERE user_id = $1
          AND effective_from <= CURRENT_DATE
        ORDER BY effective_from DESC, id DESC
        LIMIT 1
      `,
      [userId],
    );

    await client.query("COMMIT");

    return res.status(201).json({
      salary: salaryResult.rows[0],
      current_salary: currentSalaryResult.rows[0] ?? null,
      previous_hourly_wage: previousHourlyWage,
      salary_factor: previousHourlyWage
        ? hourlyWage / previousHourlyWage
        : null,
      bank_adjusted: adjustBankedHours,
      previous_banked_minutes: previousBankedMinutes,
      bank_adjustment_minutes: bankAdjustmentMinutes,
      total_banked_minutes: newBankedMinutes,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error updating salary:", err);
    return res.status(500).json({ error: "Erreur serveur" });
  } finally {
    client.release();
  }
});

export default router;
