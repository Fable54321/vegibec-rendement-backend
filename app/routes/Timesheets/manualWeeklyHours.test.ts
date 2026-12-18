import assert from "node:assert/strict";
import test from "node:test";
import express, { type RequestHandler } from "express";
import request from "supertest";
import type { Pool } from "pg";
import { createManualWeeklyHoursRouter } from "./manualWeeklyHours";

const authorize: RequestHandler = (req, _res, next) => {
  req.user = { id: 99, username: "admin" };
  next();
};

const setup = (
  options: { current?: number; missing?: boolean; failChoice?: boolean } = {},
) => {
  const calls: { sql: string; values?: unknown[] }[] = [];
  let savedHours: number | null = null;
  let released = false;
  const query = async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values });
    if (sql.includes("SELECT id FROM public.users"))
      return { rowCount: options.missing ? 0 : 1, rows: [{ id: 1 }] };
    if (sql.includes("WITH daily"))
      return {
        rows: options.missing
          ? []
          : [
              {
                calculated_minutes: options.current ?? 2400,
                imported_minutes:
                  savedHours === null ? 0 : Math.round(savedHours * 60),
                has_imported_hours: savedHours !== null,
                source: savedHours === null ? null : "imported",
              },
            ],
      };
    if (sql.includes("INSERT INTO timesheets.imported_weekly_hours"))
      savedHours = Number(values?.[2]);
    if (
      sql.includes("INSERT INTO timesheets.weekly_hours_source_choices") &&
      options.failChoice
    )
      throw new Error("Source write failed");
    return { rows: [], rowCount: 1 };
  };
  const database = {
    query,
    connect: async () => ({
      query,
      release: () => {
        released = true;
      },
    }),
  } as unknown as Pick<Pool, "query" | "connect">;
  const app = express();
  app.use(express.json());
  app.use(
    "/weekly-hours/users",
    createManualWeeklyHoursRouter(database, authorize),
  );
  return { app, calls, released: () => released };
};

test("manual weekly hours require authentication", async () => {
  const app = express();
  app.use(express.json());
  app.use(createManualWeeklyHoursRouter());
  assert.equal((await request(app).get("/1?week_end=2026-12-13")).status, 401);
  assert.equal((await request(app).put("/1").send({})).status, 401);
});

test("reads the selected employee's current weekly hours", async () => {
  const { app, calls } = setup();
  const response = await request(app).get(
    "/weekly-hours/users/1?week_end=2026-12-13",
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.hours.realMinutes, 2400);
  assert.deepEqual(calls[0].values, [1, "2026-12-13"]);
});

test("rejects invalid weeks and hour values before opening a transaction", async () => {
  const { app, calls } = setup();
  for (const body of [
    { week_end: "2026-12-14", total_hours: 40 },
    { week_end: "2026-02-31", total_hours: 40 },
    { week_end: "2026-12-13", total_hours: -1 },
    { week_end: "2026-12-13", total_hours: 169 },
    { week_end: "2026-12-13", total_hours: "40" },
    { week_end: "2026-12-13", total_hours: null },
  ]) {
    const response = await request(app)
      .put("/weekly-hours/users/1")
      .send({ ...body, expected_minutes: 2400 });
    assert.equal(response.status, 400);
  }
  assert.equal(calls.length, 0);
});

test("replaces the weekly total and selects it without editing punches", async () => {
  const { app, calls, released } = setup();
  const response = await request(app)
    .put("/weekly-hours/users/1")
    .send({
      week_end: "2026-12-13",
      total_hours: 37.5,
      expected_minutes: 2400,
    });
  assert.equal(response.status, 200);
  assert.equal(response.body.hours.realMinutes, 2250);
  const imported = calls.find((call) =>
    call.sql.includes("INSERT INTO timesheets.imported_weekly_hours"),
  );
  assert.deepEqual(imported?.values, [1, "2026-12-13", 37.5, 99]);
  assert.ok(
    imported?.sql.includes("ON CONFLICT (user_id, week_end) DO UPDATE"),
  );
  const choice = calls.find((call) =>
    call.sql.includes("INSERT INTO timesheets.weekly_hours_source_choices"),
  );
  assert.deepEqual(choice?.values, [1, "2026-12-13", 99]);
  assert.equal(calls.at(-1)?.sql, "COMMIT");
  assert.ok(
    !calls.some((call) =>
      /(?:UPDATE|INSERT INTO|DELETE FROM) timesheets\.work_sessions/.test(
        call.sql,
      ),
    ),
  );
  assert.equal(released(), true);
});

test("saving zero overrides positive calculated hours", async () => {
  const { app } = setup();
  const response = await request(app)
    .put("/weekly-hours/users/1")
    .send({ week_end: "2026-12-13", total_hours: 0, expected_minutes: 2400 });
  assert.equal(response.status, 200);
  assert.equal(response.body.hours.calculatedMinutes, 2400);
  assert.equal(response.body.hours.realMinutes, 0);
  assert.equal(response.body.hours.hasImportedHours, true);
});

test("stale edits are rejected without writing a new total", async () => {
  const { app, calls, released } = setup({ current: 1800 });
  const response = await request(app)
    .put("/weekly-hours/users/1")
    .send({
      week_end: "2026-12-13",
      total_hours: 37.5,
      expected_minutes: 2400,
    });
  assert.equal(response.status, 409);
  assert.ok(!calls.some((call) => call.sql.includes("INSERT INTO")));
  assert.equal(calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(released(), true);
});

test("missing employees and failed writes roll back and release the connection", async () => {
  const missing = setup({ missing: true });
  const missingResponse = await request(missing.app)
    .put("/weekly-hours/users/1")
    .send({ week_end: "2026-12-13", total_hours: 35, expected_minutes: 2400 });
  assert.equal(missingResponse.status, 404);
  assert.equal(missing.calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(missing.released(), true);

  const failed = setup({ failChoice: true });
  const response = await request(failed.app)
    .put("/weekly-hours/users/1")
    .send({ week_end: "2026-12-13", total_hours: 35, expected_minutes: 2400 });
  assert.equal(response.status, 500);
  assert.equal(failed.calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(failed.released(), true);
});
