import { Router } from "express";
import { pool } from "../../../db";

const router = Router();

// ==============================
// CATEGORIES
// ==============================

router.get("/categories", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT *
      FROM inventory.general_use_categories
      ORDER BY description ASC
    `);

    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching categories:", error);
    res.status(500).json({ error: "Failed to fetch categories" });
  }
});

router.post("/categories", async (req, res) => {
  try {
    const { description } = req.body;

    if (typeof description !== "string" || !description.trim()) {
      res.status(400).json({ error: "Description is required" });
      return;
    }

    const result = await pool.query(
      `INSERT INTO inventory.general_use_categories (description)
       VALUES ($1)
       RETURNING *`,
      [description.trim()]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error("Error creating category:", error);
    res.status(500).json({ error: "Failed to create category" });
  }
});

// ==============================
// TAGS
// ==============================

router.get("/tags", async (req, res) => {
  try {
    const { category_id } = req.query;

    const result = await pool.query(
      `SELECT
         t.*,
         c.description AS category_description
       FROM inventory.general_use_tags t
       JOIN inventory.general_use_categories c
         ON c.id = t.category_id
       WHERE ($1::integer IS NULL OR t.category_id = $1)
       ORDER BY t.description ASC`,
      [category_id ?? null]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching tags:", error);
    res.status(500).json({ error: "Failed to fetch tags" });
  }
});

router.post("/tags", async (req, res) => {
  try {
    const { category_id, description } = req.body;

    if (
      !Number.isInteger(category_id) ||
      category_id <= 0 ||
      typeof description !== "string" ||
      !description.trim()
    ) {
      res.status(400).json({
        error: "Valid category_id and description are required",
      });
      return;
    }

    const result = await pool.query(
      `INSERT INTO inventory.general_use_tags (
         category_id,
         description
       )
       SELECT id, $2
       FROM inventory.general_use_categories
       WHERE id = $1
       RETURNING *`,
      [category_id, description.trim()]
    );

    if (!result.rowCount) {
      res.status(400).json({ error: "Invalid category_id" });
      return;
    }

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error("Error creating tag:", error);
    res.status(500).json({ error: "Failed to create tag" });
  }
});

// ==============================
// ITEMS
// ==============================

router.get("/items", async (req, res) => {
  try {
    const { category_id, tag_id } = req.query;

    const result = await pool.query(
      `SELECT
         i.*,
         c.description AS category_description,
         t.description AS tag_description
       FROM inventory.general_use_items i
       JOIN inventory.general_use_categories c
         ON c.id = i.category_id
       LEFT JOIN inventory.general_use_tags t
         ON t.id = i.tag_id
       WHERE ($1::integer IS NULL OR i.category_id = $1)
         AND ($2::integer IS NULL OR i.tag_id = $2)
       ORDER BY i.description ASC`,
      [category_id ?? null, tag_id ?? null]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching items:", error);
    res.status(500).json({ error: "Failed to fetch items" });
  }
});

router.post("/items", async (req, res) => {
  try {
    const {
      category_id,
      tag_id = null,
      description,
    } = req.body;

    if (
      !Number.isInteger(category_id) ||
      category_id <= 0 ||
      typeof description !== "string" ||
      !description.trim()
    ) {
      res.status(400).json({
        error: "Valid category_id and description are required",
      });
      return;
    }

    if (
      tag_id !== null &&
      (!Number.isInteger(tag_id) || tag_id <= 0)
    ) {
      res.status(400).json({ error: "Invalid tag_id" });
      return;
    }

    const result = await pool.query(
      `INSERT INTO inventory.general_use_items (
         category_id,
         tag_id,
         description
       )
       SELECT c.id, $2::integer, $3
       FROM inventory.general_use_categories c
       WHERE c.id = $1
         AND (
           $2::integer IS NULL
           OR EXISTS (
             SELECT 1
             FROM inventory.general_use_tags t
             WHERE t.id = $2
               AND t.category_id = c.id
           )
         )
       RETURNING *`,
      [category_id, tag_id, description.trim()]
    );

    if (!result.rowCount) {
      res.status(400).json({
        error: "Invalid category or tag does not belong to category",
      });
      return;
    }

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error("Error creating item:", error);
    res.status(500).json({ error: "Failed to create item" });
  }
});

export default router;