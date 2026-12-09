import { Request, Response, NextFunction } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { pool } from "../db";
import crypto from "crypto";

const JWT_SECRET = process.env.JWT_SECRET || "super_secret";

declare global {
  namespace Express {
    interface Request {
      user?: { id: number; username: string; role?: string };
      appRole?: string;
    }
  }
}

export function isPublicRecoveryUploadRequest(method: string, originalUrl: string) {
  const path = originalUrl.split("?")[0];
  return method === "POST" && (
    path === "/candidate-interviews/recovery-uploads/prepare" ||
    /^\/candidate-interviews\/recovery-uploads\/\d+\/complete$/.test(path)
  );
}

export function isPublicCandidateResultsRequest(
  method: string,
  originalUrl: string,
) {
  if (method !== "GET") return false;

  const url = new URL(originalUrl, "http://localhost");
  const path = url.pathname.replace(/\/$/, "") || "/";

  return path === "/candidate-interviews" ||
    path === "/candidate-interviews/incomplete" ||
    /^\/candidate-interviews\/incomplete\/incomplete-\d+$/.test(path) ||
    /^\/candidate-interviews\/results\/candidate-\d+$/.test(path) ||
    /^\/candidate-interviews\/\d+$/.test(path) ||
    (path === "/candidate-interviews/roster" &&
      url.searchParams.get("view") === "results");
}

export const authMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const isPublicRecoveryUpload = isPublicRecoveryUploadRequest(
    req.method,
    req.originalUrl,
  );
  const isPublicCandidateResults = isPublicCandidateResultsRequest(
    req.method,
    req.originalUrl,
  );
  const publicPaths = [
    "/api/vegReports",
    "/auth",
    "/visitors/plan-access",
    "/sales/outlook/callback",
    "/transport/public-scan",
  ];

  if (
    isPublicRecoveryUpload ||
    isPublicCandidateResults ||
    publicPaths.some((path) => req.originalUrl.startsWith(path))
  ) {
    return next();
  }

  if (req.method === "OPTIONS") {
    return next();
  }

  // =========================
  // 1. NORMAL ACCESS TOKEN
  // =========================

  const accessToken = req.cookies.accessToken;

  if (accessToken) {
    try {
      const decoded = jwt.verify(accessToken, JWT_SECRET) as JwtPayload & {
        id: number;
        username: string;
        role?: string;
      };

      req.user = {
        id: decoded.id,
        username: decoded.username,
        role: decoded.role,
      };

      return next();
    } catch (err: any) {
      // Ignore expired/invalid token
      // We will try the device token fallback
    }
  }

  // =========================
  // 2. TOOLBOX DEVICE TOKEN
  // =========================

  const deviceToken = req.cookies.toolboxDeviceToken;

  if (!deviceToken) {
    return res
      .status(401)
      .json({ message: "Jeton d'authentification manquant" });
  }

  try {
    const tokenHash = crypto
      .createHash("sha256")
      .update(deviceToken)
      .digest("hex");

    const result = await pool.query(
      `
      SELECT
        ds.user_id,
        ds.expires_at,
        ds.revoked_at,
        u.username
      FROM auth.device_sessions ds
      JOIN users u ON u.id = ds.user_id
      WHERE ds.token_hash = $1
      LIMIT 1
      `,
      [tokenHash],
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ message: "Jeton d'appareil invalide" });
    }

    const session = result.rows[0];

    if (session.revoked_at) {
      return res.status(401).json({ message: "Session de l'appareil révoquée" });
    }

    if (new Date(session.expires_at) < new Date()) {
      return res.status(401).json({ message: "Session de l'appareil expirée" });
    }

    req.user = {
      id: session.user_id,
      username: session.username,
    };

    await pool.query(
      `
      UPDATE auth.device_sessions
      SET last_used_at = NOW()
      WHERE token_hash = $1
      `,
      [tokenHash],
    );

    return next();
  } catch (error) {
    console.error("authMiddleware device session error:", error);

    return res.status(500).json({
      message: "Erreur du serveur",
    });
  }
};

export const requireAppRole = (appSlug: string, allowedRoles: string[]) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Non authentifié" });
      }

      const result = await pool.query(
        `
        SELECT uar.role
        FROM user_app_roles uar
        JOIN apps a ON a.id = uar.app_id
        WHERE uar.user_id = $1
          AND a.slug = $2
        LIMIT 1
        `,
        [req.user.id, appSlug],
      );

      if (result.rows.length === 0) {
        return res.status(403).json({ message: "Accès refusé" });
      }

      const appRole = result.rows[0].role;

      if (!allowedRoles.includes(appRole)) {
        return res.status(403).json({ message: "Accès refusé" });
      }

      req.appRole = appRole;
      next();
    } catch (error) {
      console.error("requireAppRole error:", error);
      return res.status(500).json({ message: "Erreur du serveur" });
    }
  };
};

export const requireAnyAppRole = (
  rules: Array<{ appSlug: string; allowedRoles: string[] }>,
) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user)
        return res.status(401).json({ message: "Non authentifié" });

      const slugs = rules.map((rule) => rule.appSlug);
      const result = await pool.query<{ slug: string; role: string }>(
        `SELECT a.slug, uar.role
         FROM user_app_roles uar
         JOIN apps a ON a.id = uar.app_id
         WHERE uar.user_id = $1 AND a.slug = ANY($2::text[])`,
        [req.user.id, slugs],
      );
      const granted = result.rows.find((access) =>
        rules.some((rule) => rule.appSlug === access.slug && rule.allowedRoles.includes(access.role)),
      );
      if (!granted)
        return res.status(403).json({ message: "Accès refusé" });

      req.appRole = granted.role;
      return next();
    } catch (error) {
      console.error("requireAnyAppRole error:", error);
      return res.status(500).json({ message: "Erreur du serveur" });
    }
  };
};
