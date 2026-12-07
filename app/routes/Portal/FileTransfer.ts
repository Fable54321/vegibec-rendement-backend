import crypto from "crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";

import { pool } from "../../db";
import {
  getSignedUploadUrl,
  getSignedUrlForKey,
} from "../../services/s3.services";

const router = Router();
export const shortFileTransferRouter = Router();

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_LINK_SECONDS = 60 * 60 * 24 * 30;
const S3_DOWNLOAD_SECONDS = 60 * 5;
const SHORT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SHORT_CODE_LENGTH = 8;
const APK_CONTENT_TYPE = "application/vnd.android.package-archive";

let ensureTransferTablePromise: Promise<void> | null = null;

const ensureTransferTable = () => {
  if (ensureTransferTablePromise) return ensureTransferTablePromise;

  ensureTransferTablePromise = pool
    .query(
      `
      CREATE TABLE IF NOT EXISTS portal.file_transfers (
        code VARCHAR(8) PRIMARY KEY,
        transfer_id UUID NOT NULL UNIQUE,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        s3_key TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT file_transfers_code_format
          CHECK (code ~ '^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$')
      );

      CREATE INDEX IF NOT EXISTS file_transfers_expires_at_idx
        ON portal.file_transfers (expires_at);
    `,
    )
    .then(() => undefined)
    .catch((error) => {
      ensureTransferTablePromise = null;
      throw error;
    });

  return ensureTransferTablePromise;
};

const createTransferLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Trop de transferts ont été créés. Réessayez plus tard." },
});

const safeFilename = (value: string) => {
  const cleaned = value
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+/, "")
    .slice(-180);

  return cleaned || "fichier";
};

const createShortCode = () =>
  Array.from(
    crypto.randomBytes(SHORT_CODE_LENGTH),
    (byte) => SHORT_CODE_ALPHABET[byte & 31],
  ).join("");

const isApk = (filename: string, contentType: string) =>
  filename.toLowerCase().endsWith(".apk") &&
  [APK_CONTENT_TYPE, "application/octet-stream", "application/zip"].includes(
    contentType,
  );

const isSupportedFile = (filename: string, contentType: string) =>
  contentType.startsWith("video/") || isApk(filename, contentType);

const signTransfer = (value: string) => {
  const secret = process.env.JWT_SECRET;

  if (!secret) {
    throw new Error("Missing JWT_SECRET");
  }

  return crypto.createHmac("sha256", secret).update(value).digest("hex");
};

const signaturesMatch = (provided: string, expected: string) => {
  if (!/^[a-f0-9]{64}$/.test(provided)) return false;

  return crypto.timingSafeEqual(
    Buffer.from(provided, "hex"),
    Buffer.from(expected, "hex"),
  );
};

router.post("/create", createTransferLimiter, async (req, res) => {
  const filename = String(req.body.filename ?? "").trim();
  const contentType = String(req.body.contentType ?? "")
    .trim()
    .toLowerCase();
  const size = Number(req.body.size);

  if (!filename || !isSupportedFile(filename, contentType)) {
    return res.status(400).json({
      error: "Sélectionnez un fichier vidéo ou APK valide.",
    });
  }

  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_FILE_BYTES) {
    return res.status(400).json({
      error: "Le fichier doit avoir une taille maximale de 2 Go.",
    });
  }

  const normalizedFilename = safeFilename(filename);
  const transferId = crypto.randomUUID();
  const key = `temporary-file-transfers/${transferId}/${normalizedFilename}`;

  try {
    await ensureTransferTable();

    const uploadUrl = await getSignedUploadUrl({ key, contentType });
    const expires = Math.floor(Date.now() / 1000) + DOWNLOAD_LINK_SECONDS;
    let shortCode = "";

    for (let attempt = 0; attempt < 5 && !shortCode; attempt += 1) {
      const candidate = createShortCode();
      const insertResult = await pool.query(
        `
        INSERT INTO portal.file_transfers (
          code,
          transfer_id,
          filename,
          content_type,
          s3_key,
          expires_at
        )
        VALUES ($1, $2, $3, $4, $5, TO_TIMESTAMP($6))
        ON CONFLICT (code) DO NOTHING
        RETURNING code
        `,
        [candidate, transferId, normalizedFilename, contentType, key, expires],
      );

      if (insertResult.rowCount === 1) shortCode = candidate;
    }

    if (!shortCode) {
      throw new Error("Unable to allocate a short transfer code");
    }

    const configuredBaseUrl = process.env.PUBLIC_BACKEND_URL?.replace(
      /\/$/,
      "",
    );
    const baseUrl = configuredBaseUrl || `${req.protocol}://${req.get("host")}`;
    const shortUrl = `${baseUrl}/t/${shortCode}`;

    return res.status(201).json({
      uploadUrl,
      downloadUrl: shortUrl,
      shortUrl,
      shortCode,
      expiresAt: new Date(expires * 1000).toISOString(),
    });
  } catch (error) {
    console.error("Unable to create temporary file transfer:", error);
    return res.status(500).json({ error: "Impossible de créer le transfert." });
  }
});

shortFileTransferRouter.get("/:code", async (req, res) => {
  const code = String(req.params.code ?? "")
    .trim()
    .toUpperCase();
  const validShortCode = new RegExp(
    `^[${SHORT_CODE_ALPHABET}]{${SHORT_CODE_LENGTH}}$`,
  );

  if (!validShortCode.test(code)) {
    return res.status(410).json({ error: "Ce lien est invalide ou expiré." });
  }

  try {
    await ensureTransferTable();
    const result = await pool.query<{
      filename: string;
      s3_key: string;
    }>(
      `
      SELECT filename, s3_key
      FROM portal.file_transfers
      WHERE code = $1
        AND expires_at > NOW()
      `,
      [code],
    );

    const transfer = result.rows[0];

    if (!transfer) {
      return res.status(410).json({ error: "Ce lien est invalide ou expiré." });
    }

    const signedUrl = await getSignedUrlForKey(transfer.s3_key, {
      expiresIn: S3_DOWNLOAD_SECONDS,
      responseContentDisposition: `attachment; filename="${transfer.filename}"`,
    });

    return res.redirect(302, signedUrl);
  } catch (error) {
    console.error("Unable to open short file transfer:", error);
    return res.status(500).json({ error: "Impossible d’ouvrir ce transfert." });
  }
});

// Keep the original signed URLs working until all existing 30-day links expire.
router.get("/download/:transferId/:filename", async (req, res) => {
  const { transferId, filename } = req.params;
  const expires = Number(req.query.expires);
  const signature = String(req.query.signature ?? "");

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      transferId,
    ) ||
    safeFilename(filename) !== filename ||
    !Number.isSafeInteger(expires) ||
    expires <= Math.floor(Date.now() / 1000)
  ) {
    return res.status(410).json({
      error: "Ce lien de téléchargement est invalide ou expiré.",
    });
  }

  try {
    const expectedSignature = signTransfer(
      `${transferId}:${filename}:${expires}`,
    );

    if (!signaturesMatch(signature, expectedSignature)) {
      return res
        .status(403)
        .json({ error: "Lien de téléchargement invalide." });
    }

    const key = `temporary-video-transfers/${transferId}/${filename}`;
    const signedUrl = await getSignedUrlForKey(key, {
      expiresIn: S3_DOWNLOAD_SECONDS,
      responseContentDisposition: `attachment; filename="${filename}"`,
    });

    return res.redirect(302, signedUrl);
  } catch (error) {
    console.error("Unable to open temporary video transfer:", error);
    return res.status(500).json({ error: "Impossible d’ouvrir ce transfert." });
  }
});

export default router;
