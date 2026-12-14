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

router.get("/unattributed-purchase-items", async (req, res) => {
  try {
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";

    const requestedLimit = Number(req.query.limit);
    const requestedOffset = Number(req.query.offset);

    const limit =
      Number.isInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 100)
        : 50;

    const offset =
      Number.isInteger(requestedOffset) && requestedOffset >= 0
        ? requestedOffset
        : 0;

    const sort =
      typeof req.query.sort === "string"
        ? req.query.sort
        : "alphabetical";

    const orderBy =
      sort === "newest"
        ? "pr.requested_at DESC NULLS LAST, pri.id DESC"
        : sort === "oldest"
          ? "pr.requested_at ASC NULLS LAST, pri.id ASC"
          : "LOWER(pri.description) ASC, pri.id ASC";

    const parameters = [search || null];

    const whereClause = `
      pri.item_id IS NULL
      AND (
        $1::text IS NULL
        OR pri.description ILIKE '%' || $1 || '%'
        OR pr.request_reference ILIKE '%' || $1 || '%'
      )
      AND EXISTS (
        SELECT 1
        FROM portal.purchase_order_items poi
        INNER JOIN portal.purchase_orders po
          ON po.id = poi.purchase_order_id
        WHERE poi.purchase_request_item_id = pri.id
          AND po.status <> 'cancelled'
          AND po.purchased_at IS NOT NULL
      )`;

    const [itemsResult, countResult] = await Promise.all([
      pool.query(
        `SELECT
           pri.id AS request_item_id,
           pri.purchase_request_id,
           pr.request_reference,
           pr.requested_at,
           pri.description,
           pri.quantity,
           pri.quantity_format
         FROM portal.purchase_request_items pri
         INNER JOIN portal.purchase_requests pr
           ON pr.id = pri.purchase_request_id
         WHERE ${whereClause}
         ORDER BY ${orderBy}
         LIMIT $2 OFFSET $3`,
        [...parameters, limit, offset],
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total
         FROM portal.purchase_request_items pri
         INNER JOIN portal.purchase_requests pr
           ON pr.id = pri.purchase_request_id
         WHERE ${whereClause}`,
        parameters,
      ),
    ]);

    res.json({
      items: itemsResult.rows.map((row) => ({
        requestItemId: Number(row.request_item_id),
        purchaseRequestId: Number(row.purchase_request_id),
        requestReference: row.request_reference,
        requestDate: row.requested_at,
        description: row.description ?? "Article sans description",
        quantity: row.quantity,
        quantityFormat: row.quantity_format,
      })),
      total: Number(countResult.rows[0]?.total ?? 0),
      limit,
      offset,
    });
  } catch (error) {
    console.error("Error fetching unattributed purchase items:", error);

    res.status(500).json({
      error: "Failed to fetch unattributed purchase items",
    });
  }
});

router.get("/items", async (req, res) => {
  try {
    const { category_id, tag_id } = req.query;
    const includeInactive = req.query.include_inactive === "true";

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
         AND ($3::boolean OR COALESCE(i.is_active, true))
       ORDER BY i.description ASC`,
      [category_id ?? null, tag_id ?? null, includeInactive]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching items:", error);
    res.status(500).json({ error: "Failed to fetch items" });
  }
});

router.get("/items/:id/purchase-history", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
      res.status(400).json({ error: "Invalid item ID" });
      return;
    }

    const result = await pool.query(
      `
      SELECT
        pri.item_id,
        pri.id AS purchase_request_item_id,
        pr.id AS purchase_request_id,
        pr.request_reference,

        po.id AS purchase_order_id,
        po.purchase_order_reference,
        po.purchased_at,
        po.status AS purchase_order_status,

        po.supplier_id,
        COALESCE(
          NULLIF(po.supplier_name, ''),
          NULLIF(po.supplier, '')
        ) AS supplier_name,

        poi.id AS purchase_order_item_id,
        poi.item_code,
        poi.item_description,
        poi.ordered_quantity,
        poi.ordered_unit,
        poi.final_unit_price,
        poi.final_total_price

      FROM portal.purchase_request_items pri

      JOIN portal.purchase_requests pr
        ON pr.id = pri.purchase_request_id

      JOIN portal.purchase_order_items poi
        ON poi.purchase_request_item_id = pri.id

      JOIN portal.purchase_orders po
        ON po.id = poi.purchase_order_id

      WHERE pri.item_id = $1
        AND po.status <> 'cancelled'
        AND po.purchased_at IS NOT NULL

      ORDER BY
        po.purchased_at DESC,
        poi.id DESC
      `,
      [id]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching item purchase history:", error);

    res.status(500).json({
      error: "Failed to fetch item purchase history",
    });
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

router.patch("/items/:id/active", async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { is_active } = req.body ?? {};

    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
      res.status(400).json({ error: "Invalid item ID" });
      return;
    }

    if (typeof is_active !== "boolean") {
      res.status(400).json({
        error: "is_active must be a boolean",
      });
      return;
    }

    const result = await pool.query(
      `UPDATE inventory.general_use_items
       SET is_active = $2
       WHERE id = $1
       RETURNING *`,
      [id, is_active]
    );

    if (!result.rowCount) {
      res.status(404).json({ error: "Item not found" });
      return;
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error("Error updating item status:", error);
    res.status(500).json({
      error: "Failed to update item status",
    });
  }
});

export default router;
