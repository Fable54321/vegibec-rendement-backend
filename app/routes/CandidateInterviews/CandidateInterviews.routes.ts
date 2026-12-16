import { NextFunction, Request, Response, Router } from "express";
import { createHash } from "node:crypto";
import multer from "multer";
import { pool } from "../../db";
import {
  isPublicCandidateResultsRequest,
  requireAppRole,
} from "../../middleware/auth";
import {
  deleteObjectFromS3,
  getObjectMetadataFromS3,
  getSignedUploadUrl,
  getSignedUrlForKey,
  uploadBufferToS3,
} from "../../services/s3.services";

type AnswerType = "boolean" | "integer" | "rating" | "select" | "text";

type SectionRow = {
  id: number;
  code: string;
  name: string;
  display_order: number;
};

type QuestionRow = {
  id: number;
  section_id: number;
  section: string;
  section_code: string;
  question_text: string;
  answer_type: AnswerType;
  options: unknown;
  display_order: number;
  is_required: boolean;
};

type PracticalTaskRow = {
  id: string;
  section_id: number;
  section_code: string;
  description: string;
  display_order: number;
};

type LegacyPracticalQuestionRow = {
  question_id: number;
  practical_task_id: string;
};

type SubmittedAnswer = {
  question_id?: unknown;
  practical_task_id?: unknown;
  value: unknown;
};

type CreatedInterview = {
  id: number;
  candidate_id: number | null;
  first_name: string;
  last_name: string;
  phone_number_1: string;
  phone_number_2: string | null;
  general_information_comment: string | null;
  client_submission_id: string;
  section_code: string | null;
};

const createdInterviewColumns = `
  id, candidate_id, first_name, last_name, phone_number_1,
  phone_number_2, general_information_comment, client_submission_id, section_code
`;

const router = Router();

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CANDIDATE_PHOTOS = 4;
const MAX_RECOVERY_UPLOAD_BYTES = 250 * 1024 * 1024;
const MAX_RECOVERY_UPLOAD_FILES = 5000;
const MAX_MANUAL_CANDIDATE_NAME_LENGTH = 150;
const MANUAL_CANDIDATE_COMMENT =
  "Candidat créé depuis une saisie manuelle sur tablette.";

type RecoveryUploadRow = {
  id: string;
  client_upload_id: string;
  tablet_label: string | null;
  filename: string;
  s3_key: string;
  file_size: string | number;
  file_count: number;
  status: "pending" | "ready";
  created_at: string;
  uploaded_at: string | null;
  uploaded_by: string;
};

const safeRecoveryFilename = (value: string) => {
  const cleaned = value
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+/, "")
    .slice(-180);
  return cleaned.toLocaleLowerCase().endsWith(".zip")
    ? cleaned
    : `${cleaned || "recrutement-vegibec"}.zip`;
};

export function numberedRecoveryFilename(filename: string, suffix: number) {
  if (suffix <= 0) return filename;
  const extensionIndex = filename.toLocaleLowerCase().lastIndexOf(".zip");
  const stem =
    extensionIndex === filename.length - 4
      ? filename.slice(0, extensionIndex)
      : filename;
  const extension =
    extensionIndex === filename.length - 4
      ? filename.slice(extensionIndex)
      : "";
  return `${stem}-${suffix}${extension}`;
}

const publicRecoveryUpload = ({
  s3_key: _s3Key,
  ...row
}: RecoveryUploadRow) => ({
  ...row,
  file_size: Number(row.file_size),
});

export function manualCandidateNameColumns(candidateName: string) {
  return {
    // The tablet has one full-name field. Keeping it intact avoids guessing where
    // multi-part given names and family names should be split; it can be reviewed
    // later because the row is explicitly marked as a manual entry.
    surname: candidateName,
    name: "",
  };
}

export function normalizedCandidateName(firstName: string, lastName: string) {
  return [firstName, lastName]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase();
}

type CandidatePhotoUploadLogContext = {
  userId?: number | null;
  path?: string;
  candidateNumber?: string | null;
  candidateNumberLength?: number;
  clientSubmissionId?: string | null;
  clientSubmissionIdPresent?: boolean;
  candidateId?: number | null;
  candidateIdProvided?: boolean;
  photoCount?: number;
};

function rejectCandidatePhotoUpload(
  res: Response,
  status: number,
  reason: string,
  message: string,
  context: CandidatePhotoUploadLogContext,
) {
  console.warn("Candidate photo upload rejected", {
    event: "candidate_photo_upload_rejected",
    status,
    reason,
    ...context,
  });
  return res.status(status).json({ error: message });
}

export function conflictingCandidatePhotoSubmissionId(input: {
  clientSubmissionId: string;
  candidateId: number | null;
  candidateNumber: string;
  candidateName: string;
  files: Array<{ mimetype: string; buffer: Buffer }>;
}) {
  const digest = createHash("sha256")
    .update(input.clientSubmissionId)
    .update("\0")
    .update(input.candidateId === null ? "" : String(input.candidateId))
    .update("\0")
    .update(input.candidateNumber)
    .update("\0")
    .update(input.candidateName);

  for (const file of input.files) {
    digest.update("\0").update(file.mimetype).update("\0").update(file.buffer);
  }

  const bytes = digest.digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const candidatePhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_CANDIDATE_PHOTOS, fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (file.mimetype.startsWith("image/")) {
      callback(null, true);
      return;
    }
    callback(new Error("Le fichier doit être une image."));
  },
});

const receiveCandidatePhotos = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  candidatePhotoUpload.array("photos", MAX_CANDIDATE_PHOTOS)(
    req,
    res,
    (error) => {
      if (!error) return next();
      const message =
        error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE"
          ? "Chaque photo doit avoir une taille maximale de 12 Mo."
          : error instanceof multer.MulterError &&
              error.code === "LIMIT_FILE_COUNT"
            ? "Un maximum de quatre photos est permis."
            : error instanceof Error
              ? error.message
              : "Les photos sont invalides.";
      return rejectCandidatePhotoUpload(
        res,
        400,
        error instanceof multer.MulterError
          ? `multipart_${error.code.toLocaleLowerCase()}`
          : "invalid_multipart_photo_upload",
        message,
        {
          userId: req.user?.id ?? null,
          path: req.path,
          photoCount: Array.isArray(req.files) ? req.files.length : 0,
        },
      );
    },
  );
};

const isEmptyAnswer = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "");

const numberOption = (
  options: unknown,
  key: "min" | "max",
  fallback: number,
) => {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return fallback;
  }

  const value = (options as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
};

export function validateAnswer(
  question: QuestionRow,
  value: unknown,
): string | null {
  if (isEmptyAnswer(value)) {
    return null;
  }

  switch (question.answer_type) {
    case "boolean":
      return typeof value === "boolean"
        ? null
        : "La réponse doit être oui ou non.";

    case "integer":
      return typeof value === "number" && Number.isInteger(value) && value >= 0
        ? null
        : "La réponse doit être un nombre entier positif.";

    case "rating": {
      const min = numberOption(question.options, "min", 1);
      const max = numberOption(question.options, "max", 5);

      return typeof value === "number" &&
        Number.isInteger(value) &&
        value >= min &&
        value <= max
        ? null
        : `La note doit être comprise entre ${min} et ${max}.`;
    }

    case "select": {
      if (typeof value !== "string") return "La sélection est invalide.";

      const choices = Array.isArray(question.options)
        ? question.options.filter(
            (option): option is string => typeof option === "string",
          )
        : [];

      return choices.includes(value) ? null : "La sélection est invalide.";
    }

    case "text":
      return typeof value === "string" && value.trim().length <= 5000
        ? null
        : "La réponse doit contenir au maximum 5 000 caractères.";

    default:
      return "Ce type de question n'est pas pris en charge.";
  }
}

export function validateInterviewCandidateContact(input: {
  firstName: string;
  lastName: string;
  phoneNumber1: string;
  phoneNumber2: string;
}) {
  const errors: Record<string, string> = {};
  if (input.firstName.length > 100) {
    errors.first_name = "Le prénom est trop long.";
  }
  if (input.lastName.length > 100) {
    errors.last_name = "Le nom de famille est trop long.";
  }

  const isValidPhone = (phone: string) =>
    phone.length <= 30 && (phone.match(/\d/g)?.length ?? 0) >= 7;
  if (input.phoneNumber1 && !isValidPhone(input.phoneNumber1)) {
    errors.phone_number_1 = "Le numéro de téléphone principal est invalide.";
  }
  if (input.phoneNumber2 && !isValidPhone(input.phoneNumber2)) {
    errors.phone_number_2 = "Le deuxième numéro de téléphone est invalide.";
  }
  return errors;
}

export function validatePracticalTaskAnswer(value: unknown): string | null {
  if (isEmptyAnswer(value)) return null;

  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 5
    ? null
    : "La note doit être comprise entre 1 et 5.";
}

export function normalizePracticalTaskDescription(
  value: unknown,
): string | null {
  if (typeof value !== "string") return null;
  const description = value.trim();
  return description.length > 0 && description.length <= 300
    ? description
    : null;
}

type ParsedSubmittedAnswers =
  | {
      ok: true;
      questionAnswers: Map<number, unknown>;
      practicalTaskAnswers: Map<string, unknown>;
    }
  | { ok: false; error: string };

export function parseSubmittedAnswers(
  submittedAnswers: unknown[],
  validQuestionIds: Set<number>,
  validPracticalTaskIds: Set<string>,
): ParsedSubmittedAnswers {
  const questionAnswers = new Map<number, unknown>();
  const practicalTaskAnswers = new Map<string, unknown>();

  for (const rawAnswer of submittedAnswers) {
    if (!rawAnswer || typeof rawAnswer !== "object") {
      return { ok: false, error: "Une réponse est invalide." };
    }

    const answer = rawAnswer as SubmittedAnswer;
    const questionId = Number.isInteger(answer.question_id)
      ? (answer.question_id as number)
      : null;
    const practicalTaskId =
      typeof answer.practical_task_id === "string" &&
      UUID_PATTERN.test(answer.practical_task_id)
        ? answer.practical_task_id
        : null;

    if ((questionId === null) === (practicalTaskId === null)) {
      return {
        ok: false,
        error: "Chaque réponse doit viser une question ou une tâche pratique.",
      };
    }

    if (questionId !== null) {
      if (!validQuestionIds.has(questionId)) {
        return { ok: false, error: "Une réponse vise une question invalide." };
      }
      if (questionAnswers.has(questionId)) {
        return {
          ok: false,
          error: "Une question a été répondue plus d'une fois.",
        };
      }
      questionAnswers.set(questionId, answer.value);
      continue;
    }

    if (!practicalTaskId || !validPracticalTaskIds.has(practicalTaskId)) {
      return {
        ok: false,
        error: "Une réponse vise une tâche pratique invalide.",
      };
    }
    if (practicalTaskAnswers.has(practicalTaskId)) {
      return {
        ok: false,
        error: "Une tâche pratique a été répondue plus d'une fois.",
      };
    }
    practicalTaskAnswers.set(practicalTaskId, answer.value);
  }

  return { ok: true, questionAnswers, practicalTaskAnswers };
}

export function normalizeLegacyPracticalAnswers(
  submittedAnswers: SubmittedAnswer[],
  practicalTasksByQuestionId: Map<number, string>,
): SubmittedAnswer[] {
  return submittedAnswers.map((answer) => {
    const legacyTaskId = Number.isInteger(answer.question_id)
      ? practicalTasksByQuestionId.get(answer.question_id as number)
      : undefined;

    return legacyTaskId
      ? { practical_task_id: legacyTaskId, value: answer.value }
      : answer;
  });
}

router.get("/questions", async (_req, res) => {
  try {
    const [sectionsResult, questionsResult, practicalTasksResult] =
      await Promise.all([
        pool.query<SectionRow>(
          `
          SELECT id, code, name, display_order
          FROM candidates_interviews.sections
          WHERE is_active = TRUE
          ORDER BY display_order, id
        `,
        ),
        pool.query<QuestionRow>(
          `
          SELECT
            q.id,
            q.section_id,
            s.code AS section,
            s.code AS section_code,
            q.question_text,
            q.answer_type,
            q.options,
            q.display_order,
            q.is_required
          FROM candidates_interviews.questions q
          JOIN candidates_interviews.sections s ON s.id = q.section_id
          WHERE q.is_active = TRUE
            AND s.is_active = TRUE
          ORDER BY s.display_order, q.display_order, q.id
        `,
        ),
        pool.query<PracticalTaskRow>(
          `
          SELECT
            pt.id,
            pt.section_id,
            s.code AS section_code,
            pt.description,
            pt.display_order
          FROM candidates_interviews.practical_tasks pt
          JOIN candidates_interviews.sections s ON s.id = pt.section_id
          WHERE pt.is_active = TRUE
            AND s.is_active = TRUE
          ORDER BY s.display_order, pt.display_order, pt.id
        `,
        ),
      ]);

    return res.set("Cache-Control", "no-store, max-age=0").json({
      sections: sectionsResult.rows,
      questions: questionsResult.rows,
      practical_tasks: practicalTasksResult.rows,
    });
  } catch (error) {
    console.error("Error fetching candidate interview questions:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les questions." });
  }
});

router.post("/recovery-uploads/prepare", async (req, res) => {
  const clientUploadId =
    typeof req.body?.client_upload_id === "string"
      ? req.body.client_upload_id.trim()
      : "";
  const tabletLabel =
    typeof req.body?.tablet_label === "string"
      ? req.body.tablet_label.trim()
      : "";
  const rawFilename =
    typeof req.body?.filename === "string" ? req.body.filename.trim() : "";
  const fileSize = Number(req.body?.file_size);
  const fileCount = Number(req.body?.file_count);

  if (!UUID_PATTERN.test(clientUploadId)) {
    return res
      .status(400)
      .json({ error: "Identifiant de transfert invalide." });
  }
  if (tabletLabel.length > 100) {
    return res
      .status(400)
      .json({ error: "Le nom de la tablette est trop long." });
  }
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize <= 0 ||
    fileSize > MAX_RECOVERY_UPLOAD_BYTES
  ) {
    return res
      .status(400)
      .json({ error: "L’archive doit avoir une taille maximale de 250 Mo." });
  }
  if (
    !Number.isSafeInteger(fileCount) ||
    fileCount <= 0 ||
    fileCount > MAX_RECOVERY_UPLOAD_FILES
  ) {
    return res
      .status(400)
      .json({ error: "Le dossier contient trop de fichiers." });
  }

  const requestedFilename = safeRecoveryFilename(rawFilename);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<{
      id: string;
      filename: string;
      s3_key: string;
    }>(
      `SELECT id::text, filename, s3_key
       FROM candidates_interviews.recovery_uploads
       WHERE client_upload_id = $1
       FOR UPDATE`,
      [clientUploadId],
    );

    let id: string;
    let filename: string;
    let s3Key: string;
    if (existing.rows[0]) {
      ({ id, filename, s3_key: s3Key } = existing.rows[0]);
      await client.query(
        `UPDATE candidates_interviews.recovery_uploads
         SET tablet_label = NULLIF($2, ''), file_size = $3, file_count = $4
         WHERE client_upload_id = $1`,
        [clientUploadId, tabletLabel, fileSize, fileCount],
      );
    } else {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [
        "candidate-recovery-filenames",
      ]);
      let suffix = 0;
      for (;;) {
        filename = numberedRecoveryFilename(requestedFilename, suffix);
        const collision = await client.query(
          "SELECT 1 FROM candidates_interviews.recovery_uploads WHERE filename = $1 LIMIT 1",
          [filename],
        );
        if (!collision.rows.length) break;
        suffix += 1;
      }
      s3Key = `candidate-recovery-uploads/${clientUploadId}/${filename}`;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO candidates_interviews.recovery_uploads (
           client_upload_id, uploaded_by_user_id, tablet_label, filename,
           s3_key, file_size, file_count, status
         ) VALUES ($1, $2, NULLIF($3, ''), $4, $5, $6, $7, 'pending')
         RETURNING id::text`,
        [
          clientUploadId,
          req.user?.id ?? null,
          tabletLabel,
          filename,
          s3Key,
          fileSize,
          fileCount,
        ],
      );
      id = inserted.rows[0].id;
    }
    await client.query("COMMIT");

    const uploadUrl = await getSignedUploadUrl({
      key: s3Key,
      contentType: "application/zip",
      expiresIn: 60 * 60,
    });
    return res.status(201).json({
      recovery_upload_id: id,
      filename,
      upload_url: uploadUrl,
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    console.error("Unable to prepare candidate recovery upload:", error);
    return res
      .status(500)
      .json({ error: "Impossible de préparer l’envoi du dossier." });
  } finally {
    client.release();
  }
});

router.post("/recovery-uploads/:id/complete", async (req, res) => {
  const id = String(req.params.id ?? "");
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ error: "Identifiant d’archive invalide." });
  }

  try {
    const existing = await pool.query<{
      s3_key: string;
      file_size: string;
      status: "pending" | "ready";
    }>(
      `SELECT s3_key, file_size, status
       FROM candidates_interviews.recovery_uploads
       WHERE id = $1`,
      [id],
    );
    const upload = existing.rows[0];
    if (!upload) return res.status(404).json({ error: "Archive introuvable." });
    if (upload.status === "ready") return res.json({ ready: true });

    const metadata = await getObjectMetadataFromS3(upload.s3_key);
    if (metadata.contentLength !== Number(upload.file_size)) {
      return res
        .status(400)
        .json({ error: "Le transfert du dossier est incomplet." });
    }

    await pool.query(
      `UPDATE candidates_interviews.recovery_uploads
       SET status = 'ready', uploaded_at = now()
       WHERE id = $1`,
      [id],
    );
    return res.json({ ready: true });
  } catch (error) {
    console.error("Unable to complete candidate recovery upload:", error);
    return res
      .status(500)
      .json({ error: "Impossible de confirmer l’envoi du dossier." });
  }
});

const requireCandidateAdmin = requireAppRole("main", ["admin"]);
router.use((req, res, next) =>
  isPublicCandidateResultsRequest(req.method, req.originalUrl)
    ? next()
    : requireCandidateAdmin(req, res, next),
);

router.get("/recovery-uploads", async (_req, res) => {
  try {
    const result = await pool.query<RecoveryUploadRow>(`
      SELECT
        recovery.id::text,
        recovery.client_upload_id::text,
        recovery.tablet_label,
        recovery.filename,
        recovery.s3_key,
        recovery.file_size,
        recovery.file_count,
        recovery.status,
        recovery.created_at::text,
        recovery.uploaded_at::text,
        COALESCE(uploader.username, 'Lien public') AS uploaded_by
      FROM candidates_interviews.recovery_uploads recovery
      LEFT JOIN public.users uploader ON uploader.id = recovery.uploaded_by_user_id
      ORDER BY recovery.created_at DESC
      LIMIT 200
    `);
    return res.set("Cache-Control", "no-store").json({
      uploads: result.rows.map(publicRecoveryUpload),
    });
  } catch (error) {
    console.error("Unable to list candidate recovery uploads:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les archives reçues." });
  }
});

router.get("/recovery-uploads/:id/download", async (req, res) => {
  const id = String(req.params.id ?? "");
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ error: "Identifiant d’archive invalide." });
  }

  try {
    const result = await pool.query<{ filename: string; s3_key: string }>(
      `SELECT filename, s3_key
       FROM candidates_interviews.recovery_uploads
       WHERE id = $1 AND status = 'ready'`,
      [id],
    );
    const upload = result.rows[0];
    if (!upload) return res.status(404).json({ error: "Archive introuvable." });

    const url = await getSignedUrlForKey(upload.s3_key, {
      expiresIn: 60 * 5,
      responseContentType: "application/zip",
      responseContentDisposition: `attachment; filename="${upload.filename}"`,
    });
    return res.json({ url });
  } catch (error) {
    console.error("Unable to download candidate recovery upload:", error);
    return res
      .status(500)
      .json({ error: "Impossible de télécharger cette archive." });
  }
});

router.post("/practical-tasks", async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Non authentifié." });
  }

  const id =
    typeof req.body?.id === "string" && UUID_PATTERN.test(req.body.id)
      ? req.body.id
      : null;
  const description = normalizePracticalTaskDescription(req.body?.description);
  if (!id || !description) {
    return res.status(400).json({
      error:
        "L’exercice pratique doit avoir un identifiant valide et une description de 300 caractères ou moins.",
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('candidates_interviews.practical_tasks'))",
    );

    const existing = await client.query<
      PracticalTaskRow & { is_active: boolean }
    >(
      `
        SELECT
          pt.id,
          pt.section_id,
          s.code AS section_code,
          pt.description,
          pt.display_order,
          pt.is_active
        FROM candidates_interviews.practical_tasks pt
        JOIN candidates_interviews.sections s ON s.id = pt.section_id
        WHERE pt.id = $1
      `,
      [id],
    );
    if (existing.rows[0]) {
      const task = existing.rows[0];
      if (!task.is_active || task.description !== description) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "Cet identifiant d’exercice pratique est déjà utilisé.",
        });
      }
      await client.query("COMMIT");
      const { is_active: _isActive, ...practicalTask } = task;
      return res.status(200).json({ practical_task: practicalTask });
    }

    const inserted = await client.query<Omit<PracticalTaskRow, "section_code">>(
      `
        INSERT INTO candidates_interviews.practical_tasks (
          id,
          description,
          section_id,
          display_order,
          created_by
        )
        SELECT
          $1,
          $2,
          section.id,
          COALESCE((
            SELECT MAX(task.display_order)
            FROM candidates_interviews.practical_tasks task
            WHERE task.section_id = section.id
          ), 0) + 1,
          $3
        FROM candidates_interviews.sections section
        WHERE section.code = 'practical_exercises'
          AND section.is_active = TRUE
        RETURNING id, section_id, description, display_order
      `,
      [id, description, req.user.id],
    );
    if (!inserted.rows[0]) {
      throw new Error("The practical-exercises section is unavailable.");
    }

    await client.query("COMMIT");
    return res.status(201).json({
      practical_task: {
        ...inserted.rows[0],
        section_code: "practical_exercises",
      },
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error creating a practical task:", error);
    return res.status(500).json({
      error: "Impossible d’enregistrer l’exercice pratique.",
    });
  } finally {
    client.release();
  }
});

const candidateProfileColumns = `
  profile.id, profile.name, profile.surname, comments, birth_date::text AS birth_date, age,
  residence_state, residence_city, interview_location, phone_number_1,
  phone_number_2, civil_status, recommended_by_user_id, relation_with_adviser,
  has_passport, has_driving_license, driving_license_class, numbers.is_manual_entry
`;
const candidatePickerColumns =
  "profile.id, name, surname, phone_number_1, phone_number_2, numbers.is_manual_entry";
const candidateResultsColumns =
  "profile.id, name, surname, NULL::text AS phone_number_1, NULL::text AS phone_number_2, numbers.is_manual_entry";

const legacyPhotoInterview = (candidateId: string) => `
  SELECT interview.id, interview.picture_id
  FROM candidates_interviews.candidates_interviews interview
  WHERE interview.candidate_id = ${candidateId}
    AND (interview.picture_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM candidates_interviews.candidate_interview_pictures link
      WHERE link.interview_id = interview.id
    ))
  ORDER BY interview.id DESC
  LIMIT 1
`;

const candidateRosterView = `
  FROM candidates_interviews.candidates_info_view profile
  JOIN (
    SELECT id, candidate_number, is_blacklisted, is_manual_entry
    FROM candidates_interviews.candidates_info
  ) numbers ON numbers.id = profile.id
  LEFT JOIN LATERAL (
    SELECT picture.s3_key
    FROM candidates_interviews.candidate_pictures picture
    WHERE picture.candidate_id = profile.id AND picture.display_order = 1 AND NOT picture.is_additional
    ORDER BY picture.id DESC
    LIMIT 1
  ) face_photo ON TRUE
  LEFT JOIN LATERAL (${legacyPhotoInterview("profile.id")}) photo_interview ON TRUE
  LEFT JOIN candidates_interviews.candidate_interview_pictures legacy_link
    ON legacy_link.interview_id = photo_interview.id AND legacy_link.display_order = 1
  LEFT JOIN candidates_interviews.candidate_pictures legacy_photo
    ON legacy_photo.id = COALESCE(legacy_link.picture_id, photo_interview.picture_id)
`;

const rosterFacePhoto =
  "COALESCE(face_photo.s3_key, legacy_photo.s3_key) AS face_photo_key";
const rosterCompletedSections = `
  ARRAY(
    SELECT completed.section_code
    FROM (
      SELECT interview.section_code
      FROM candidates_interviews.candidates_interviews interview
      WHERE interview.candidate_id = profile.id
        AND interview.section_code IS NOT NULL
      UNION
      SELECT section.code
      FROM candidates_interviews.candidates_interviews interview
      JOIN candidates_interviews.answers answer ON answer.interview_id = interview.id
      LEFT JOIN candidates_interviews.questions question ON question.id = answer.question_id
      LEFT JOIN candidates_interviews.practical_tasks task ON task.id = answer.practical_task_id
      JOIN candidates_interviews.sections section
        ON section.id = COALESCE(question.section_id, task.section_id)
      WHERE interview.candidate_id = profile.id
    ) completed
    ORDER BY completed.section_code
  ) AS completed_section_codes
`;
type RosterRow = Record<string, unknown> & { face_photo_key: string | null };

async function publicRosterCandidate({
  face_photo_key,
  ...candidate
}: RosterRow) {
  return {
    ...candidate,
    first_photo_url: face_photo_key
      ? await getSignedUrlForKey(face_photo_key, { expiresIn: 60 * 60 })
      : null,
  };
}

const isCandidateId = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value > 0 &&
  value <= 2147483647;

const candidateGallery = `
  WITH latest_batch AS (
    SELECT picture.client_submission_id
    FROM candidates_interviews.candidate_pictures picture
    WHERE picture.candidate_id = candidate.candidate_id
      AND picture.client_submission_id IS NOT NULL
      AND NOT picture.is_additional
    ORDER BY picture.id DESC
    LIMIT 1
  ), legacy_interview AS (
    ${legacyPhotoInterview("candidate.candidate_id")}
  ), legacy_links AS (
    SELECT picture.id, picture.s3_key, picture.client_submission_id, link.display_order
    FROM candidates_interviews.candidate_interview_pictures link
    JOIN candidates_interviews.candidate_pictures picture ON picture.id = link.picture_id
    WHERE link.interview_id = (SELECT id FROM legacy_interview)
  )
  SELECT picture.id, picture.s3_key, picture.client_submission_id, 0 AS photo_group, picture.display_order AS position
  FROM candidates_interviews.candidate_pictures picture
  WHERE picture.candidate_id = candidate.candidate_id
    AND picture.client_submission_id = (SELECT client_submission_id FROM latest_batch)
  UNION ALL
  SELECT id, s3_key, client_submission_id, 0, display_order
  FROM legacy_links WHERE NOT EXISTS (SELECT 1 FROM latest_batch)
  UNION ALL
  SELECT picture.id, picture.s3_key, picture.client_submission_id, 0, 1
  FROM candidates_interviews.candidate_pictures picture
  WHERE picture.id = (SELECT picture_id FROM legacy_interview)
    AND NOT EXISTS (SELECT 1 FROM latest_batch)
    AND NOT EXISTS (SELECT 1 FROM legacy_links)
  UNION ALL
  SELECT picture.id, picture.s3_key, picture.client_submission_id, 1, picture.id
  FROM candidates_interviews.candidate_pictures picture
  WHERE picture.candidate_id = candidate.candidate_id AND picture.is_additional
`;

type GalleryPhotoRow = {
  id: number;
  s3_key: string;
  client_submission_id: string | null;
};

router.get("/roster", async (req, res) => {
  const columns =
    req.query.view === "results"
      ? candidateResultsColumns
      : req.query.view === "picker"
        ? candidatePickerColumns
        : candidateProfileColumns;
  try {
    const result = await pool.query<RosterRow>(`
      SELECT ${columns}, numbers.candidate_number, ${rosterFacePhoto}, ${rosterCompletedSections}
      ${candidateRosterView}
      WHERE NOT numbers.is_blacklisted
      ORDER BY surname, name, profile.id
    `);
    const candidates = await Promise.all(
      result.rows.map(publicRosterCandidate),
    );
    return res.set("Cache-Control", "no-store").json({ candidates });
  } catch (error) {
    console.error("Error loading candidate roster:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger la liste des candidats." });
  }
});



router.get("/roster/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!/^\d+$/.test(req.params.id) || !isCandidateId(id)) {
    return res.status(400).json({ error: "Identifiant du candidat invalide." });
  }

  try {
    const result = await pool.query<RosterRow>(
      `
      SELECT ${candidateProfileColumns}, numbers.candidate_number, ${rosterFacePhoto}, ${rosterCompletedSections}
      ${candidateRosterView}
      WHERE profile.id = $1
    `,
      [id],
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: "Candidat introuvable." });
    }
    const candidate = await publicRosterCandidate(result.rows[0]);
    return res.set("Cache-Control", "no-store").json({ candidate });
  } catch (error) {
    console.error("Error loading candidate profile:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger le candidat." });
  }
});

router.get("/roster/:id/photos", async (req, res) => {
  const id = Number(req.params.id);
  if (!/^\d+$/.test(req.params.id) || !isCandidateId(id)) {
    return res.status(400).json({ error: "Identifiant du candidat invalide." });
  }

  try {
    const { rows } = await pool.query<GalleryPhotoRow>(
      `
      SELECT photo.id, photo.s3_key, photo.client_submission_id
      FROM (SELECT $1::integer AS candidate_id) candidate
      CROSS JOIN LATERAL (${candidateGallery}) photo
      ORDER BY photo.photo_group, photo.position, photo.id
    `,
      [id],
    );
    const photos = await Promise.all(
      rows.map(async ({ id, s3_key, client_submission_id }) => ({
        id,
        client_submission_id,
        url: await getSignedUrlForKey(s3_key, { expiresIn: 60 * 60 }),
      })),
    );
    return res.set("Cache-Control", "no-store").json({ photos });
  } catch (error) {
    console.error("Error loading candidate photos:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les photos du candidat." });
  }
});

router.put("/roster/:id/number", async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Utilisateur non authentifié." });
  }

  const candidateId = Number(req.params.id);
  const candidateNumber =
    typeof req.body?.candidate_number === "string"
      ? req.body.candidate_number.trim()
      : "";
  if (!/^\d+$/.test(req.params.id) || !isCandidateId(candidateId)) {
    return res.status(400).json({ error: "Identifiant du candidat invalide." });
  }
  if (!candidateNumber || candidateNumber.length > 20) {
    return res.status(400).json({ error: "Le numéro du candidat est invalide." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const candidateResult = await client.query<{ candidate_number: string | null }>(
      `
        SELECT candidate_number
        FROM candidates_interviews.candidates_info
        WHERE id = $1
        FOR UPDATE
      `,
      [candidateId],
    );
    if (!candidateResult.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Candidat introuvable." });
    }

    await client.query(
      `UPDATE candidates_interviews.candidates_info
       SET candidate_number = $1
       WHERE id = $2`,
      [candidateNumber, candidateId],
    );

    await client.query(
      `UPDATE candidates_interviews.candidate_shared_notes
       SET candidate_number = $1, updated_at = now()
       WHERE candidate_id = $2`,
      [candidateNumber, candidateId],
    );

    const repairedPhotos = await client.query<{ id: number }>(
      `
        UPDATE candidates_interviews.candidate_pictures
        SET candidate_id = $1,
            submitted_candidate_number = $2,
            assignment_issue = NULL
        WHERE candidate_id = $1
           OR (candidate_id IS NULL AND submitted_candidate_id = $1)
        RETURNING id
      `,
      [candidateId, candidateNumber],
    );

    await client.query("COMMIT");
    return res.json({
      candidate_id: candidateId,
      candidate_number: candidateNumber,
      repaired_photo_count: repairedPhotos.rowCount ?? 0,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error updating candidate number:", error);
    return res.status(500).json({
      error: "Impossible de modifier le numéro du candidat.",
    });
  } finally {
    client.release();
  }
});

router.put("/roster/:id/photos/:photoId/face", async (req, res) => {
  const candidateId = Number(req.params.id);
  const photoId = Number(req.params.photoId);
  if (!/^\d+$/.test(req.params.id) || !isCandidateId(candidateId)) {
    return res.status(400).json({ error: "Identifiant du candidat invalide." });
  }
  if (!/^\d+$/.test(req.params.photoId) || !isCandidateId(photoId)) {
    return res.status(400).json({ error: "Identifiant de photo invalide." });
  }

  const client = await pool.connect();
  type CandidatePhotoOrderRow = {
    id: number;
    client_submission_id: string | null;
    display_order: number | null;
    is_additional: boolean;
  };
  let databaseRowsBefore: CandidatePhotoOrderRow[] = [];
  try {
    await client.query("BEGIN");
    const lockedPhotos = await client.query<CandidatePhotoOrderRow>(
      `
      SELECT id, client_submission_id, display_order, is_additional
      FROM candidates_interviews.candidate_pictures
      WHERE candidate_id = $1
      ORDER BY client_submission_id NULLS LAST, display_order NULLS LAST, id
      FOR UPDATE
    `,
      [candidateId],
    );
    databaseRowsBefore = lockedPhotos.rows;
    const photo = databaseRowsBefore.find((row) => row.id === photoId);
    if (!photo) {
      await client.query("ROLLBACK");
      return res
        .status(404)
        .json({ error: "Photo introuvable pour ce candidat." });
    }

    console.info("Candidate face photo update started", {
      candidateId,
      photoId,
      selectedClientSubmissionId: photo.client_submission_id,
      selectedDisplayOrder: photo.display_order,
      databaseRowsBefore,
    });

    if (photo.client_submission_id && photo.display_order !== 1) {
      // A single CASE update can temporarily give two rows the same order while
      // PostgreSQL checks the unique index row-by-row. Free the selected order
      // first, move the previous face photo, then assign order 1.
      await client.query(
        `
        UPDATE candidates_interviews.candidate_pictures
        SET display_order = NULL
        WHERE id = $1 AND candidate_id = $2
      `,
        [photoId, candidateId],
      );
      await client.query(
        `
        UPDATE candidates_interviews.candidate_pictures
        SET display_order = $1
        WHERE client_submission_id = $2 AND display_order = 1
      `,
        [photo.display_order, photo.client_submission_id],
      );
      await client.query(
        `
        UPDATE candidates_interviews.candidate_pictures
        SET display_order = 1
        WHERE id = $1 AND candidate_id = $2
      `,
        [photoId, candidateId],
      );
    }

    await client.query(
      `
      UPDATE candidates_interviews.candidate_pictures
      SET is_additional = true
      WHERE candidate_id = $1
    `,
      [candidateId],
    );
    if (photo.client_submission_id) {
      await client.query(
        `
        UPDATE candidates_interviews.candidate_pictures
        SET is_additional = false
        WHERE candidate_id = $1 AND client_submission_id = $2
      `,
        [candidateId, photo.client_submission_id],
      );
    } else {
      await client.query(
        `
        UPDATE candidates_interviews.candidate_pictures
        SET display_order = 1, is_additional = false
        WHERE id = $1
      `,
        [photoId],
      );
    }

    const updatedPhotos = await client.query<CandidatePhotoOrderRow>(
      `
      SELECT id, client_submission_id, display_order, is_additional
      FROM candidates_interviews.candidate_pictures
      WHERE candidate_id = $1
      ORDER BY client_submission_id NULLS LAST, display_order NULLS LAST, id
    `,
      [candidateId],
    );
    await client.query("COMMIT");
    console.info("Candidate face photo update committed", {
      candidateId,
      photoId,
      databaseRowsAfter: updatedPhotos.rows,
    });
    return res.json({ candidate_id: candidateId, primary_picture_id: photoId });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(
      "Error updating candidate face photo:",
      { candidateId, photoId, databaseRowsBefore },
      error,
    );
    return res
      .status(500)
      .json({ error: "Impossible de modifier la photo de face." });
  } finally {
    client.release();
  }
});

router.get("/candidates", async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Utilisateur non authentifié." });
  }

  try {
    const result = await pool.query<{
      interview_id: number | null;
      candidate_id: number;
      candidate_number: string;
      first_name: string | null;
      last_name: string | null;
      is_manual_entry: boolean;
      note: string;
      photo_keys: string[];
    }>(
      `
        WITH latest_interviews AS (
          SELECT DISTINCT ON (candidate_id)
            id, candidate_id, picture_id
          FROM candidates_interviews.candidates_interviews
          ORDER BY candidate_id, id DESC
        ), numbered_candidates AS (
          SELECT
            profile.id AS candidate_id,
            interview.id AS interview_id,
            interview.picture_id,
            profile.surname AS first_name,
            profile.name AS last_name,
            profile.candidate_number,
            profile.is_manual_entry
          FROM candidates_interviews.candidates_info profile
          LEFT JOIN latest_interviews interview ON interview.candidate_id = profile.id
          WHERE NOT profile.is_blacklisted
        ), candidates AS (
          SELECT *
          FROM numbered_candidates
          WHERE candidate_number IS NOT NULL
        )
        SELECT
          candidate.interview_id,
          candidate.candidate_id,
          candidate.candidate_number,
          candidate.first_name,
          candidate.last_name,
          COALESCE(note.note, '') AS note,
          COALESCE(gallery.photo_keys, ARRAY[]::text[]) AS photo_keys
        FROM candidates candidate
        LEFT JOIN candidates_interviews.candidate_shared_notes note
          ON note.candidate_id = candidate.candidate_id
        LEFT JOIN LATERAL (
          SELECT array_agg(photo.s3_key ORDER BY photo.photo_group, photo.position, photo.id) AS photo_keys
          FROM (${candidateGallery}) photo
        ) gallery ON TRUE
        ORDER BY candidate.last_name, candidate.first_name, candidate.candidate_number
      `,
    );

    const candidates = await Promise.all(
      result.rows.map(async ({ photo_keys, ...candidate }) => {
        const photoUrls = await Promise.all(
          photo_keys.map((key) =>
            getSignedUrlForKey(key, { expiresIn: 60 * 60 }),
          ),
        );

        return {
          ...candidate,
          photo_urls: photoUrls,
          first_photo_url: photoUrls[0] ?? null,
        };
      }),
    );

    return res.json({ candidates });
  } catch (error) {
    console.error("Error fetching candidate photo options:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les candidats." });
  }
});

router.put("/roster/:id/note", async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Utilisateur non authentifié." });
  }

  const candidateId = Number(req.params.id);
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : null;
  if (!/^\d+$/.test(req.params.id) || !isCandidateId(candidateId)) {
    return res.status(400).json({ error: "Identifiant du candidat invalide." });
  }
  if (note === null || note.length > 10000) {
    return res.status(400).json({
      error: "La note doit contenir au maximum 10 000 caractères.",
    });
  }

  try {
    const result = await pool.query<{
      candidate_number: string | null;
      note: string;
      updated_at: Date;
    }>(
      `
        INSERT INTO candidates_interviews.candidate_shared_notes (
          candidate_id, candidate_number, note
        )
        SELECT id, candidate_number, $2
        FROM candidates_interviews.candidates_info
        WHERE id = $1
        ON CONFLICT (candidate_id)
        DO UPDATE SET
          candidate_number = EXCLUDED.candidate_number,
          note = EXCLUDED.note,
          updated_at = now()
        RETURNING candidate_number, note, updated_at
      `,
      [candidateId, note],
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: "Candidat introuvable." });
    }
    return res.json({
      candidate_id: candidateId,
      candidate_number: result.rows[0].candidate_number,
      note: result.rows[0].note,
      updated_at: result.rows[0].updated_at,
    });
  } catch (error) {
    console.error("Error saving candidate note:", error);
    return res
      .status(500)
      .json({ error: "Impossible d'enregistrer la note du candidat." });
  }
});

// Compatibility for tablets that still identify notes by number. When a
// number is shared, apply the legacy note to every matching candidate.
router.put("/candidates/:candidateNumber/note", async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Utilisateur non authentifié." });
  }
  const candidateNumber = req.params.candidateNumber.trim();
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : null;
  if (!candidateNumber || candidateNumber.length > 20) {
    return res.status(400).json({ error: "Le numéro du candidat est invalide." });
  }
  if (note === null || note.length > 10000) {
    return res.status(400).json({
      error: "La note doit contenir au maximum 10 000 caractères.",
    });
  }

  try {
    const result = await pool.query<{ candidate_id: number; updated_at: Date }>(
      `
        INSERT INTO candidates_interviews.candidate_shared_notes (
          candidate_id, candidate_number, note
        )
        SELECT id, candidate_number, $2
        FROM candidates_interviews.candidates_info
        WHERE candidate_number = $1
        ON CONFLICT (candidate_id)
        DO UPDATE SET note = EXCLUDED.note, updated_at = now()
        RETURNING candidate_id, updated_at
      `,
      [candidateNumber, note],
    );
    if (!result.rowCount) {
      return res.status(404).json({ error: "Candidat introuvable." });
    }
    return res.json({
      candidate_number: candidateNumber,
      updated_candidate_ids: result.rows.map((row) => row.candidate_id),
      note,
      updated_at: result.rows[0].updated_at,
    });
  } catch (error) {
    console.error("Error saving candidate note by number:", error);
    return res.status(500).json({
      error: "Impossible d'enregistrer la note du candidat.",
    });
  }
});

router.delete("/photos/all", async (req, res) => {
  if (String(req.body?.pin ?? "") !== "13415") {
    return res.status(403).json({ error: "NIP invalide." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pictures = await client.query<{ s3_key: string }>(`
      SELECT s3_key
      FROM candidates_interviews.candidate_pictures
      WHERE s3_key IS NOT NULL AND s3_key <> ''
      FOR UPDATE
    `);

    await Promise.all(
      pictures.rows.map(({ s3_key }) => deleteObjectFromS3(s3_key)),
    );
    await client.query(`
      UPDATE candidates_interviews.candidates_interviews
      SET picture_id = NULL
      WHERE picture_id IS NOT NULL
    `);
    await client.query(`DELETE FROM candidates_interviews.candidate_notes`);
    const clearedNumbers = await client.query(`
      UPDATE candidates_interviews.candidates_info
      SET candidate_number = NULL
      WHERE candidate_number IS NOT NULL
      RETURNING id
    `);
    await client.query(`
      TRUNCATE TABLE
        candidates_interviews.candidate_interview_pictures,
        candidates_interviews.candidate_pictures
      RESTART IDENTITY
    `);
    await client.query("COMMIT");

    return res.json({
      deleted: pictures.rowCount ?? 0,
      candidate_numbers_cleared: clearedNumbers.rowCount ?? 0,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error deleting all candidate photos:", error);
    return res
      .status(500)
      .json({ error: "Impossible de supprimer toutes les photos." });
  } finally {
    client.release();
  }
});

router.post(
  ["/photos", "/photos/append"],
  receiveCandidatePhotos,
  async (req, res) => {
    if (!req.user?.id) {
      return rejectCandidatePhotoUpload(
        res,
        401,
        "unauthenticated",
        "Utilisateur non authentifié.",
        { userId: null, path: req.path },
      );
    }

    const uploaderId = req.user.id;
    const candidateNumber =
      typeof req.body?.candidate_number === "string"
        ? req.body.candidate_number.trim()
        : "";
    const clientSubmissionId =
      typeof req.body?.client_submission_id === "string"
        ? req.body.client_submission_id.trim()
        : "";
    const candidateName =
      typeof req.body?.candidate_name === "string"
        ? req.body.candidate_name.trim().replace(/\s+/g, " ")
        : "";
    // A legacy build used the internal ID as the number. Only explicit assignments set it.
    const assignNumber = req.body?.assign_candidate_number === "true";
    const makePrimary = req.body?.make_primary === "true";
    const append = req.path === "/photos/append";
    const rawCandidateId: unknown = req.body?.candidate_id;
    const candidateId =
      typeof rawCandidateId === "string" && /^\d+$/.test(rawCandidateId)
        ? Number(rawCandidateId)
        : null;
    const files = req.files as Express.Multer.File[] | undefined;
    const uploadLogContext: CandidatePhotoUploadLogContext = {
      userId: uploaderId,
      path: req.path,
      candidateNumber:
        candidateNumber && candidateNumber.length <= 20
          ? candidateNumber
          : null,
      candidateNumberLength: candidateNumber.length,
      clientSubmissionId: UUID_PATTERN.test(clientSubmissionId)
        ? clientSubmissionId
        : null,
      clientSubmissionIdPresent: Boolean(clientSubmissionId),
      candidateId: isCandidateId(candidateId) ? candidateId : null,
      candidateIdProvided: rawCandidateId !== undefined,
      photoCount: files?.length ?? 0,
    };

    if (rawCandidateId !== undefined && !isCandidateId(candidateId)) {
      return rejectCandidatePhotoUpload(
        res,
        400,
        "invalid_candidate_id",
        "Identifiant du candidat invalide.",
        uploadLogContext,
      );
    }
    if (
      candidateNumber.length > 20 ||
      (!candidateNumber && (candidateId === null || assignNumber))
    ) {
      return rejectCandidatePhotoUpload(
        res,
        400,
        "invalid_candidate_number",
        "Le numéro du candidat est invalide.",
        uploadLogContext,
      );
    }
    if (!UUID_PATTERN.test(clientSubmissionId)) {
      return rejectCandidatePhotoUpload(
        res,
        400,
        "invalid_client_submission_id",
        "L’identifiant de soumission est invalide.",
        uploadLogContext,
      );
    }
    if (!files?.length || files.length > MAX_CANDIDATE_PHOTOS) {
      return rejectCandidatePhotoUpload(
        res,
        400,
        "invalid_photo_count",
        "Ajoutez entre une et quatre photos.",
        uploadLogContext,
      );
    }
    if (
      candidateId === null &&
      (!candidateName ||
        candidateName.length > MAX_MANUAL_CANDIDATE_NAME_LENGTH)
    ) {
      return rejectCandidatePhotoUpload(
        res,
        400,
        "invalid_manual_candidate_name",
        "Le nom du candidat est invalide.",
        uploadLogContext,
      );
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      type UploadCandidate = {
        id: number;
        candidate_number: string | null;
        is_manual_entry: boolean;
      };
      let candidate: UploadCandidate | undefined;

      if (candidateId !== null) {
        const rosterMatch = await client.query<UploadCandidate>(
          `
            SELECT profile.id, profile.candidate_number, profile.is_manual_entry
            FROM candidates_interviews.candidates_info profile
            WHERE profile.id = $1
            FOR UPDATE OF profile
          `,
          [candidateId],
        );
        candidate = rosterMatch.rows[0];
      } else {
        // Serialise submissions for the same manually assigned number. This lets
        // a retry observe a provisional candidate created by the first request.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",
          [candidateNumber],
        );

        // Match both the field number and normalized name, never the number alone.
        const numberMatches = await client.query<UploadCandidate>(
          `
            SELECT profile.id, profile.candidate_number, profile.is_manual_entry
            FROM candidates_interviews.candidates_info profile
            WHERE profile.candidate_number = $1
              AND lower(regexp_replace(normalize(btrim(regexp_replace(concat_ws(' ', profile.surname, profile.name), '\\s+', ' ', 'g')), NFD), '[\u0300-\u036f]', '', 'g')) = lower(regexp_replace(normalize($2, NFD), '[\u0300-\u036f]', '', 'g'))
            ORDER BY profile.id
            LIMIT 2
            FOR UPDATE OF profile
          `,
          [candidateNumber, candidateName],
        );

        if (numberMatches.rows.length > 1) {
          await client.query("ROLLBACK");
          return rejectCandidatePhotoUpload(
            res,
            409,
            "ambiguous_candidate_name",
            "Plusieurs candidats portent ce nom et ce numéro.",
            uploadLogContext,
          );
        }
        candidate = numberMatches.rows[0];

        if (!candidate) {
          // Reuse a uniquely matching unnumbered roster candidate when possible.
          const nameMatches = await client.query<UploadCandidate>(
            `
              SELECT profile.id, profile.candidate_number, profile.is_manual_entry
              FROM candidates_interviews.candidates_info profile
              WHERE profile.candidate_number IS NULL
                AND lower(regexp_replace(normalize(btrim(regexp_replace(concat_ws(' ', profile.surname, profile.name), '\\s+', ' ', 'g')), NFD), '[\u0300-\u036f]', '', 'g')) = lower(regexp_replace(normalize($1, NFD), '[\u0300-\u036f]', '', 'g'))
              ORDER BY profile.id
              LIMIT 2
              FOR UPDATE OF profile
            `,
            [candidateName],
          );

          if (nameMatches.rows.length === 1) {
            candidate = nameMatches.rows[0];
          } else {
            // Keep uncertain identities separate for later manual reconciliation.
            const manualName = manualCandidateNameColumns(candidateName);
            const created = await client.query<UploadCandidate>(
              `
                INSERT INTO candidates_interviews.candidates_info (
                  surname, name, comments, candidate_number, is_manual_entry
                ) VALUES ($1, $2, $3, $4, true)
                RETURNING id, candidate_number, is_manual_entry
              `,
              [
                manualName.surname,
                manualName.name,
                MANUAL_CANDIDATE_COMMENT,
                candidateNumber,
              ],
            );
            candidate = created.rows[0];
          }
        }
      }

      if (!candidate) {
        await client.query("ROLLBACK");
        return rejectCandidatePhotoUpload(
          res,
          422,
          "candidate_not_found",
          "Candidat introuvable ou ambigu. Sélectionnez le candidat dans la liste.",
          uploadLogContext,
        );
      }

      let resolvedCandidateId: number | null = candidate.id;
      let assignmentIssue: string | null = null;

      let storageSubmissionId = clientSubmissionId;
      let previous = await client.query<{
        id: number;
        candidate_id: number | null;
        submitted_candidate_id: number | null;
        assignment_issue: string | null;
      }>(
        `
      SELECT id, candidate_id, submitted_candidate_id, assignment_issue
      FROM candidates_interviews.candidate_pictures
      WHERE client_submission_id = $1
      ORDER BY display_order
    `,
        [clientSubmissionId],
      );
      const submissionBelongsToAnotherCandidate =
        resolvedCandidateId !== null &&
        previous.rows.some(
          (picture) =>
            picture.candidate_id !== null &&
            picture.candidate_id !== resolvedCandidateId,
        );
      if (submissionBelongsToAnotherCandidate) {
        // Preserve the incoming payload without changing or overwriting the batch
        // that already owns this client submission ID. The derived ID includes the
        // submitted identity and file bytes, so an exact retry finds the same
        // quarantine batch while a genuinely different payload remains distinct.
        resolvedCandidateId = null;
        assignmentIssue = "submission_belongs_to_another_candidate";
        storageSubmissionId = conflictingCandidatePhotoSubmissionId({
          clientSubmissionId,
          candidateId,
          candidateNumber,
          candidateName,
          files,
        });
        previous = await client.query<{
          id: number;
          candidate_id: number | null;
          submitted_candidate_id: number | null;
          assignment_issue: string | null;
        }>(
          `
            SELECT id, candidate_id, submitted_candidate_id, assignment_issue
            FROM candidates_interviews.candidate_pictures
            WHERE client_submission_id = $1
            ORDER BY display_order
          `,
          [storageSubmissionId],
        );
      }

      if (previous.rows.length) {
        const canRepairPreviousAssignment =
          candidateId !== null &&
          previous.rows.every(
            (picture) =>
              (picture.candidate_id === null &&
                picture.submitted_candidate_id === candidate.id) ||
              picture.candidate_id === candidate.id,
          );
        if (canRepairPreviousAssignment) {
          await client.query(
            `
              UPDATE candidates_interviews.candidate_pictures
              SET candidate_id = $1,
                  submitted_candidate_number = $2,
                  assignment_issue = $3
              WHERE client_submission_id = $4
            `,
            [candidate.id, candidateNumber, assignmentIssue, storageSubmissionId],
          );
          previous.rows = previous.rows.map((picture) => ({
            ...picture,
            candidate_id: candidate.id,
            assignment_issue: assignmentIssue,
          }));
        }
        await client.query("COMMIT");
        const pictureIds = previous.rows.map((picture) => picture.id);
        const storedCandidateId = previous.rows[0].candidate_id;
        return res.status(200).json({
          candidate_id: storedCandidateId,
          candidate_number: candidate.candidate_number,
          is_manual_entry: candidate.is_manual_entry,
          assignment_status:
            storedCandidateId === null ? "unassigned" : "assigned",
          assignment_issue: previous.rows[0].assignment_issue,
          primary_picture_id: pictureIds[0],
          picture_ids: pictureIds,
        });
      }

      if (
        resolvedCandidateId !== null &&
        assignmentIssue === null &&
        (assignNumber || candidateId === null) &&
        candidate.candidate_number !== candidateNumber
      ) {
        await client.query(
          `UPDATE candidates_interviews.candidates_info
           SET candidate_number = $1 WHERE id = $2`,
          [candidateNumber, candidate.id],
        );
        candidate.candidate_number = candidateNumber;
      }

      let additional = false;
      if (resolvedCandidateId !== null && append && !makePrimary) {
        const { rows } = await client.query<{ has_photos: boolean }>(
          `
        SELECT EXISTS (
          SELECT 1 FROM candidates_interviews.candidate_pictures
          WHERE candidate_id = $1 AND NOT is_additional AND display_order = 1
          UNION ALL
          SELECT 1 FROM (${legacyPhotoInterview("$1")}) interview
        ) AS has_photos
      `,
          [resolvedCandidateId],
        );
        additional = rows[0].has_photos;
      }

      if (resolvedCandidateId !== null && makePrimary) {
        await client.query(
          `
          UPDATE candidates_interviews.candidate_pictures
          SET is_additional = true
          WHERE candidate_id = $1
        `,
          [resolvedCandidateId],
        );
      }

      const pictureIds: number[] = [];
      for (const [index, file] of files.entries()) {
        const extension =
          file.mimetype.split("/")[1]?.replace("jpeg", "jpg") || "jpg";
        const s3Key = [
          "candidate-pictures",
          String(uploaderId),
          resolvedCandidateId === null
            ? "unassigned"
            : `roster-${resolvedCandidateId}`,
          storageSubmissionId,
          `${index + 1}.${extension}`,
        ].join("/");

        await uploadBufferToS3({
          key: s3Key,
          buffer: file.buffer,
          contentType: file.mimetype,
        });

        const pictureResult = await client.query<{ id: number }>(
          `
          INSERT INTO candidates_interviews.candidate_pictures (
            user_id, s3_key, candidate_id, client_submission_id, display_order,
            is_additional, submitted_candidate_id, submitted_candidate_number,
            submitted_candidate_name, assignment_issue
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING id
        `,
          [
            uploaderId,
            s3Key,
            resolvedCandidateId,
            storageSubmissionId,
            index + 1,
            additional,
            candidateId,
            candidateNumber,
            candidateName,
            assignmentIssue,
          ],
        );
        pictureIds.push(pictureResult.rows[0].id);
      }

      await client.query("COMMIT");

      if (resolvedCandidateId === null) {
        console.warn("Candidate photo upload stored unassigned", {
          event: "candidate_photo_upload_stored_unassigned",
          status: 201,
          reason: assignmentIssue,
          ...uploadLogContext,
          pictureIds,
        });
      }

      return res.status(201).json({
        candidate_id: resolvedCandidateId,
        candidate_number: candidate.candidate_number,
        is_manual_entry: candidate.is_manual_entry,
        assignment_status:
          resolvedCandidateId === null ? "unassigned" : "assigned",
        assignment_issue: assignmentIssue,
        primary_picture_id: pictureIds[0],
        picture_ids: pictureIds,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      const conflict = error as {
        code?: string;
        table?: string;
        constraint?: string;
      };
      if (
        conflict?.code === "23505" &&
        conflict.constraint === "candidate_pictures_submission_order_key"
      ) {
        return rejectCandidatePhotoUpload(
          res,
          409,
          "submission_order_unique_conflict",
          "Ce lot de photos appartient déjà à un autre candidat.",
          uploadLogContext,
        );
      }
      console.error("Candidate photo upload failed", {
        event: "candidate_photo_upload_failed",
        status: 500,
        ...uploadLogContext,
        error,
      });
      return res
        .status(500)
        .json({ error: "Impossible d’enregistrer les photos du candidat." });
    } finally {
      client.release();
    }
  },
);

type CompletedInterviewRow = {
  id: number | string;
  candidate_id: number;
  candidate_number: string | null;
  first_name: string;
  last_name: string;
  is_blacklisted: boolean;
  is_taken: boolean | null;
  not_taken_comment: string | null;
  decision_updated_at: string | null;
  general_information_comment: string | null;
  completed_at: string | null;
  face_photo_key: string | null;
  section_codes?: string[];
};

type IncompleteInterviewRow = Omit<CompletedInterviewRow, "candidate_id"> & {
  candidate_id: number | null;
};

const completedInterviewSelect = `
  SELECT
    interview.id,
    candidate.id AS candidate_id,
    candidate.candidate_number,
    candidate.surname AS first_name,
    candidate.name AS last_name,
    candidate.is_blacklisted,
    candidate.is_taken,
    candidate.not_taken_comment,
    candidate.decision_updated_at::text AS decision_updated_at,
    interview.general_information_comment,
    (
      SELECT max(answer.updated_at)::text
      FROM candidates_interviews.answers answer
      WHERE answer.interview_id = interview.id
    ) AS completed_at,
    COALESCE((
      SELECT picture.s3_key
      FROM candidates_interviews.candidate_pictures picture
      WHERE picture.candidate_id = candidate.id
        AND picture.display_order = 1
        AND NOT picture.is_additional
      ORDER BY picture.id DESC
      LIMIT 1
    ), legacy_picture.s3_key) AS face_photo_key
  FROM candidates_interviews.candidates_interviews interview
  JOIN candidates_interviews.candidates_info candidate
    ON candidate.id = interview.candidate_id
  LEFT JOIN candidates_interviews.candidate_pictures legacy_picture
    ON legacy_picture.id = interview.picture_id
`;

const completedInterviewGroupingCtes = `
  WITH required_sections AS (
    SELECT section.id, section.code, section.name, section.display_order
    FROM candidates_interviews.sections section
    WHERE section.is_active = TRUE
      AND (
        EXISTS (
          SELECT 1 FROM candidates_interviews.questions question
          WHERE question.section_id = section.id AND question.is_active = TRUE
        )
        OR EXISTS (
          SELECT 1 FROM candidates_interviews.practical_tasks task
          WHERE task.section_id = section.id AND task.is_active = TRUE
        )
      )
  ), interview_section_coverage AS (
    SELECT interview.id AS interview_id, interview.candidate_id, interview.section_code
    FROM candidates_interviews.candidates_interviews interview
    WHERE interview.section_code IS NOT NULL
    UNION
    SELECT DISTINCT interview.id, interview.candidate_id, section.code
    FROM candidates_interviews.candidates_interviews interview
    JOIN candidates_interviews.answers answer ON answer.interview_id = interview.id
    LEFT JOIN candidates_interviews.questions question ON question.id = answer.question_id
    LEFT JOIN candidates_interviews.practical_tasks task ON task.id = answer.practical_task_id
    JOIN candidates_interviews.sections section
      ON section.id = COALESCE(question.section_id, task.section_id)
  ), latest_sections AS (
    SELECT DISTINCT ON (coverage.candidate_id, coverage.section_code)
      coverage.candidate_id,
      coverage.section_code,
      coverage.interview_id
    FROM interview_section_coverage coverage
    JOIN required_sections required ON required.code = coverage.section_code
    ORDER BY coverage.candidate_id, coverage.section_code, coverage.interview_id DESC
  ), complete_groups AS (
    SELECT
      latest.candidate_id,
      max(latest.interview_id) AS latest_interview_id,
      array_agg(latest.interview_id) AS interview_ids,
      (SELECT array_agg(required.code ORDER BY required.display_order, required.id)
       FROM required_sections required) AS section_codes
    FROM latest_sections latest
    GROUP BY latest.candidate_id
    HAVING count(DISTINCT latest.section_code) = (SELECT count(*) FROM required_sections)
      AND (SELECT count(*) FROM required_sections) = 3
  )
`;

export const completedInterviewGroupsSelect = (where = "") => `
  ${completedInterviewGroupingCtes}
  SELECT
    'candidate-' || candidate.id::text AS id,
    candidate.id AS candidate_id,
    candidate.candidate_number,
    candidate.surname AS first_name,
    candidate.name AS last_name,
    candidate.is_blacklisted,
    candidate.is_taken,
    candidate.not_taken_comment,
    candidate.decision_updated_at::text AS decision_updated_at,
    representative.general_information_comment,
    (
      SELECT max(answer.updated_at)::text
      FROM candidates_interviews.answers answer
      WHERE answer.interview_id = ANY(complete.interview_ids)
    ) AS completed_at,
    COALESCE(face_photo.s3_key, legacy_picture.s3_key) AS face_photo_key,
    complete.section_codes
  FROM complete_groups complete
  JOIN candidates_interviews.candidates_info candidate ON candidate.id = complete.candidate_id
  JOIN candidates_interviews.candidates_interviews representative
    ON representative.id = complete.latest_interview_id
  LEFT JOIN LATERAL (
    SELECT picture.s3_key
    FROM candidates_interviews.candidate_pictures picture
    WHERE picture.candidate_id = candidate.id
      AND picture.display_order = 1
      AND NOT picture.is_additional
    ORDER BY picture.id DESC
    LIMIT 1
  ) face_photo ON TRUE
  LEFT JOIN candidates_interviews.candidate_pictures legacy_picture
    ON legacy_picture.id = representative.picture_id
  ${where}
  ORDER BY completed_at DESC NULLS LAST, complete.latest_interview_id DESC
`;

const incompleteInterviewGroupingCtes = `
  WITH required_sections AS (
    SELECT section.id, section.code, section.name, section.display_order
    FROM candidates_interviews.sections section
    WHERE section.is_active = TRUE
      AND (
        EXISTS (
          SELECT 1 FROM candidates_interviews.questions question
          WHERE question.section_id = section.id AND question.is_active = TRUE
        )
        OR EXISTS (
          SELECT 1 FROM candidates_interviews.practical_tasks task
          WHERE task.section_id = section.id AND task.is_active = TRUE
        )
      )
  ), interview_coverage AS (
    SELECT DISTINCT
      interview.id AS interview_id,
      interview.candidate_id,
      CASE
        WHEN interview.candidate_id IS NOT NULL
          THEN 'candidate:' || interview.candidate_id::text
        ELSE 'unassigned:' || lower(concat_ws('|',
          btrim(interview.first_name),
          btrim(interview.last_name),
          regexp_replace(COALESCE(interview.phone_number_1, ''), '\\D', '', 'g')
        ))
      END AS interview_group,
      covered.section_code
    FROM candidates_interviews.candidates_interviews interview
    CROSS JOIN LATERAL (
      SELECT interview.section_code AS section_code
      WHERE interview.section_code IS NOT NULL
      UNION
      SELECT section.code
      FROM candidates_interviews.answers answer
      LEFT JOIN candidates_interviews.questions question ON question.id = answer.question_id
      LEFT JOIN candidates_interviews.practical_tasks task ON task.id = answer.practical_task_id
      JOIN candidates_interviews.sections section
        ON section.id = COALESCE(question.section_id, task.section_id)
      WHERE answer.interview_id = interview.id
    ) covered
    JOIN required_sections required ON required.code = covered.section_code
  ), latest_sections AS (
    SELECT DISTINCT ON (coverage.interview_group, coverage.section_code)
      coverage.interview_group,
      coverage.candidate_id,
      coverage.section_code,
      coverage.interview_id
    FROM interview_coverage coverage
    ORDER BY coverage.interview_group, coverage.section_code, coverage.interview_id DESC
  ), incomplete_groups AS (
    SELECT
      latest.interview_group,
      max(latest.candidate_id) AS candidate_id,
      max(latest.interview_id) AS latest_interview_id,
      array_agg(latest.interview_id) AS interview_ids,
      array_agg(latest.section_code ORDER BY required.display_order) AS section_codes
    FROM latest_sections latest
    JOIN required_sections required ON required.code = latest.section_code
    GROUP BY latest.interview_group
    HAVING max(latest.candidate_id) IS NULL
      OR count(DISTINCT latest.section_code) < (SELECT count(*) FROM required_sections)
  )
`;

export const incompleteInterviewGroupsSelect = (
  where = "WHERE NOT COALESCE(candidate.is_blacklisted, FALSE)",
) => `
  ${incompleteInterviewGroupingCtes}
  SELECT
    'incomplete-' || incomplete.latest_interview_id::text AS id,
    incomplete.candidate_id,
    candidate.candidate_number,
    COALESCE(candidate.surname, representative.first_name) AS first_name,
    COALESCE(candidate.name, representative.last_name) AS last_name,
    COALESCE(candidate.is_blacklisted, FALSE) AS is_blacklisted,
    candidate.is_taken,
    candidate.not_taken_comment,
    candidate.decision_updated_at::text AS decision_updated_at,
    representative.general_information_comment,
    (
      SELECT max(answer.updated_at)::text
      FROM candidates_interviews.answers answer
      WHERE answer.interview_id = ANY(incomplete.interview_ids)
    ) AS completed_at,
    COALESCE(face_photo.s3_key, legacy_picture.s3_key) AS face_photo_key,
    incomplete.section_codes
  FROM incomplete_groups incomplete
  JOIN candidates_interviews.candidates_interviews representative
    ON representative.id = incomplete.latest_interview_id
  LEFT JOIN candidates_interviews.candidates_info candidate
    ON candidate.id = incomplete.candidate_id
  LEFT JOIN LATERAL (
    SELECT picture.s3_key
    FROM candidates_interviews.candidate_pictures picture
    WHERE picture.candidate_id = incomplete.candidate_id
      AND picture.display_order = 1
      AND NOT picture.is_additional
    ORDER BY picture.id DESC
    LIMIT 1
  ) face_photo ON TRUE
  LEFT JOIN candidates_interviews.candidate_pictures legacy_picture
    ON legacy_picture.id = representative.picture_id
  ${where}
  ORDER BY completed_at DESC NULLS LAST, incomplete.latest_interview_id DESC
`;

export const incompleteInterviewAnswersSelect = `
  ${incompleteInterviewGroupingCtes}
  SELECT
    answer.id,
    answer.question_id,
    answer.practical_task_id,
    COALESCE(question.question_text, task.description) AS question_text,
    required.name AS section_name,
    required.code AS section_code,
    answer.answer_value AS value
  FROM incomplete_groups incomplete
  JOIN latest_sections latest
    ON latest.interview_group = incomplete.interview_group
  JOIN required_sections required ON required.code = latest.section_code
  JOIN candidates_interviews.answers answer ON answer.interview_id = latest.interview_id
  LEFT JOIN candidates_interviews.questions question ON question.id = answer.question_id
  LEFT JOIN candidates_interviews.practical_tasks task ON task.id = answer.practical_task_id
  WHERE incomplete.latest_interview_id = $1
    AND COALESCE(question.section_id, task.section_id) = required.id
  ORDER BY required.display_order,
    COALESCE(question.display_order, task.display_order), answer.id
`;

async function publicCompletedInterview({
  face_photo_key,
  ...interview
}: CompletedInterviewRow | IncompleteInterviewRow) {
  return {
    ...interview,
    first_photo_url: face_photo_key
      ? await getSignedUrlForKey(face_photo_key, { expiresIn: 60 * 60 })
      : null,
  };
}

router.get("/", async (_req, res) => {
  try {
    const result = await pool.query<CompletedInterviewRow>(
      completedInterviewGroupsSelect("WHERE NOT candidate.is_blacklisted"),
    );
    const interviews = await Promise.all(
      result.rows.map(publicCompletedInterview),
    );
    return res.set("Cache-Control", "no-store").json({ interviews });
  } catch (error) {
    console.error("Error loading completed candidate interviews:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les entrevues termin\u00e9es." });
  }
});

router.get("/incomplete", async (_req, res) => {
  try {
    const result = await pool.query<IncompleteInterviewRow>(
      incompleteInterviewGroupsSelect(),
    );
    const interviews = await Promise.all(
      result.rows.map(publicCompletedInterview),
    );
    return res.set("Cache-Control", "no-store").json({ interviews });
  } catch (error) {
    console.error("Error loading incomplete candidate interviews:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les entrevues incomplètes." });
  }
});

router.get("/incomplete/:id", async (req, res) => {
  const match = /^incomplete-(\d+)$/.exec(req.params.id);
  const latestInterviewId = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(latestInterviewId) || latestInterviewId < 1) {
    return res.status(400).json({ error: "Identifiant de résultat invalide." });
  }

  try {
    const [interviewResult, answersResult] = await Promise.all([
      pool.query<IncompleteInterviewRow>(
        incompleteInterviewGroupsSelect(
          "WHERE NOT COALESCE(candidate.is_blacklisted, FALSE) AND incomplete.latest_interview_id = $1",
        ),
        [latestInterviewId],
      ),
      pool.query<{
        id: number;
        question_id: number | null;
        practical_task_id: string | null;
        question_text: string;
        section_name: string;
        section_code: string;
        value: unknown;
      }>(incompleteInterviewAnswersSelect, [latestInterviewId]),
    ]);
    const interview = interviewResult.rows[0];
    if (!interview) {
      return res
        .status(404)
        .json({ error: "Entrevue incomplète introuvable." });
    }
    return res.set("Cache-Control", "no-store").json({
      interview: {
        ...(await publicCompletedInterview(interview)),
        answers: answersResult.rows,
      },
    });
  } catch (error) {
    console.error("Error loading an incomplete grouped interview:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger cette entrevue." });
  }
});

router.put("/roster/:id/decision", async (req, res) => {
  const candidateId = Number(req.params.id);
  if (!/^\d+$/.test(req.params.id) || !isCandidateId(candidateId)) {
    return res.status(400).json({ error: "Identifiant du candidat invalide." });
  }

  const decision = req.body?.decision;
  if (
    !(["taken", "not_taken", "blacklisted"] as unknown[]).includes(decision)
  ) {
    return res.status(400).json({ error: "D\u00e9cision invalide." });
  }
  // A comment belongs only to the "not taken" decision. Blacklisting never
  // requires or stores a reason.
  const rawComment =
    decision === "not_taken" ? req.body?.not_taken_comment : undefined;
  if (rawComment != null && typeof rawComment !== "string") {
    return res
      .status(400)
      .json({ error: "Le commentaire doit \u00eatre du texte." });
  }
  const comment = typeof rawComment === "string" ? rawComment.trim() : "";
  if (comment.length > 5000 || comment.includes("\0")) {
    return res
      .status(400)
      .json({
        error:
          "Le commentaire est invalide ou d\u00e9passe 5 000 caract\u00e8res.",
      });
  }

  const isBlacklisted = decision === "blacklisted";
  const isTaken = decision === "taken";
  const notTakenComment = decision === "not_taken" ? comment : null;
  const rawUpdatedAt = req.body?.updated_at;
  const parsedUpdatedAt =
    rawUpdatedAt == null
      ? new Date()
      : typeof rawUpdatedAt === "string"
        ? new Date(rawUpdatedAt)
        : null;
  if (!parsedUpdatedAt || Number.isNaN(parsedUpdatedAt.getTime())) {
    return res
      .status(400)
      .json({ error: "La date de la d\u00e9cision est invalide." });
  }
  const decisionUpdatedAt = parsedUpdatedAt.toISOString();

  try {
    type DecisionRow = {
      id: number;
      is_blacklisted: boolean;
      is_taken: boolean | null;
      not_taken_comment: string | null;
      decision_updated_at: string;
    };
    const result = await pool.query<DecisionRow>(
      `
      UPDATE candidates_interviews.candidates_info
      SET is_blacklisted = $2,
          is_taken = $3,
          not_taken_comment = $4,
          decision_updated_at = $5::timestamptz
      WHERE id = $1
        AND (decision_updated_at IS NULL OR decision_updated_at <= $5::timestamptz)
      RETURNING id, is_blacklisted, is_taken, not_taken_comment, decision_updated_at::text
    `,
      [candidateId, isBlacklisted, isTaken, notTakenComment, decisionUpdatedAt],
    );
    const current =
      result.rows[0] ??
      (
        await pool.query<DecisionRow>(
          `
      SELECT id, is_blacklisted, is_taken, not_taken_comment, decision_updated_at::text
      FROM candidates_interviews.candidates_info
      WHERE id = $1
    `,
          [candidateId],
        )
      ).rows[0];
    if (!current) {
      return res.status(404).json({ error: "Candidat introuvable." });
    }
    return res.json({ candidate: current, applied: Boolean(result.rows[0]) });
  } catch (error) {
    console.error("Error saving a candidate interview decision:", error);
    return res
      .status(500)
      .json({ error: "Impossible d\u2019enregistrer la d\u00e9cision." });
  }
});

router.get("/results/:id", async (req, res) => {
  const match = /^candidate-(\d+)$/.exec(req.params.id);
  const candidateId = match ? Number(match[1]) : NaN;
  if (!isCandidateId(candidateId)) {
    return res.status(400).json({ error: "Identifiant de résultat invalide." });
  }

  try {
    const [interviewResult, answersResult] = await Promise.all([
      pool.query<CompletedInterviewRow>(
        completedInterviewGroupsSelect("WHERE candidate.id = $1"),
        [candidateId],
      ),
      pool.query<{
        id: number;
        question_id: number | null;
        practical_task_id: string | null;
        question_text: string;
        section_name: string;
        section_code: string;
        value: unknown;
      }>(
        `
        ${completedInterviewGroupingCtes}
        SELECT
          answer.id,
          answer.question_id,
          answer.practical_task_id,
          COALESCE(question.question_text, task.description) AS question_text,
          required.name AS section_name,
          required.code AS section_code,
          answer.answer_value AS value
        FROM complete_groups complete
        JOIN latest_sections latest ON latest.candidate_id = complete.candidate_id
        JOIN required_sections required ON required.code = latest.section_code
        JOIN candidates_interviews.answers answer ON answer.interview_id = latest.interview_id
        LEFT JOIN candidates_interviews.questions question ON question.id = answer.question_id
        LEFT JOIN candidates_interviews.practical_tasks task ON task.id = answer.practical_task_id
        WHERE complete.candidate_id = $1
          AND COALESCE(question.section_id, task.section_id) = required.id
        ORDER BY required.display_order,
          COALESCE(question.display_order, task.display_order), answer.id
      `,
        [candidateId],
      ),
    ]);
    const interview = interviewResult.rows[0];
    if (!interview) {
      return res
        .status(404)
        .json({ error: "Les trois sections ne sont pas encore terminées." });
    }
    return res.set("Cache-Control", "no-store").json({
      interview: {
        ...(await publicCompletedInterview(interview)),
        answers: answersResult.rows,
      },
    });
  } catch (error) {
    console.error("Error loading a completed grouped interview:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger ce résultat d’entrevue." });
  }
});

router.get("/:id", async (req, res) => {
  const interviewId = Number(req.params.id);
  if (
    !/^\d+$/.test(req.params.id) ||
    !Number.isSafeInteger(interviewId) ||
    interviewId < 1
  ) {
    return res
      .status(400)
      .json({ error: "Identifiant d\u2019entrevue invalide." });
  }

  try {
    const [interviewResult, answersResult] = await Promise.all([
      pool.query<CompletedInterviewRow>(
        `
        ${completedInterviewSelect}
        WHERE interview.id = $1
      `,
        [interviewId],
      ),
      pool.query<{
        id: number;
        question_id: number | null;
        practical_task_id: string | null;
        question_text: string;
        section_name: string;
        value: unknown;
      }>(
        `
        SELECT
          answer.id,
          answer.question_id,
          answer.practical_task_id,
          COALESCE(question.question_text, task.description) AS question_text,
          COALESCE(question_section.name, task_section.name) AS section_name,
          answer.answer_value AS value
        FROM candidates_interviews.answers answer
        LEFT JOIN candidates_interviews.questions question
          ON question.id = answer.question_id
        LEFT JOIN candidates_interviews.sections question_section
          ON question_section.id = question.section_id
        LEFT JOIN candidates_interviews.practical_tasks task
          ON task.id = answer.practical_task_id
        LEFT JOIN candidates_interviews.sections task_section
          ON task_section.id = task.section_id
        WHERE answer.interview_id = $1
        ORDER BY
          COALESCE(question_section.display_order, task_section.display_order),
          COALESCE(question.display_order, task.display_order),
          answer.id
      `,
        [interviewId],
      ),
    ]);

    const interview = interviewResult.rows[0];
    if (!interview) {
      return res.status(404).json({ error: "Entrevue introuvable." });
    }
    return res.set("Cache-Control", "no-store").json({
      interview: {
        ...(await publicCompletedInterview(interview)),
        answers: answersResult.rows,
      },
    });
  } catch (error) {
    console.error("Error loading a completed candidate interview:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger cette entrevue." });
  }
});

router.post("/", async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Utilisateur non authentifié." });
  }

  const firstName =
    typeof req.body?.first_name === "string" ? req.body.first_name.trim() : "";
  const lastName =
    typeof req.body?.last_name === "string" ? req.body.last_name.trim() : "";
  const phoneNumber1 =
    typeof req.body?.phone_number_1 === "string"
      ? req.body.phone_number_1.trim()
      : "";
  const phoneNumber2 =
    typeof req.body?.phone_number_2 === "string"
      ? req.body.phone_number_2.trim()
      : "";
  const clientSubmissionId =
    typeof req.body?.client_submission_id === "string"
      ? req.body.client_submission_id.trim()
      : "";
  const sectionCode =
    typeof req.body?.section_code === "string"
      ? req.body.section_code.trim().toLocaleLowerCase()
      : "";
  const rawComment: unknown = req.body?.general_information_comment;
  const generalInformationComment =
    typeof rawComment === "string" ? rawComment.trim() || null : null;
  const answers = req.body?.answers as unknown;
  const candidateId = req.body?.candidate_id as unknown;

  const candidateFieldErrors = validateInterviewCandidateContact({
    firstName,
    lastName,
    phoneNumber1,
    phoneNumber2,
  });

  if (candidateId != null && !isCandidateId(candidateId)) {
    candidateFieldErrors.candidate_id = "Identifiant du candidat invalide.";
  }
  if (candidateId == null && !firstName && !lastName) {
    candidateFieldErrors.first_name = "Le nom du candidat est requis.";
  }

  if (rawComment != null && typeof rawComment !== "string") {
    candidateFieldErrors.general_information_comment =
      "Le commentaire doit être du texte.";
  } else if (
    generalInformationComment &&
    (generalInformationComment.length > 5000 ||
      generalInformationComment.includes("\0"))
  ) {
    candidateFieldErrors.general_information_comment =
      "Le commentaire est invalide ou dépasse 5 000 caractères.";
  }

  if (!UUID_PATTERN.test(clientSubmissionId)) {
    candidateFieldErrors.client_submission_id =
      "L'identifiant de soumission est invalide.";
  }
  if (
    sectionCode &&
    (sectionCode.length > 100 || !/^[a-z0-9_-]+$/.test(sectionCode))
  ) {
    candidateFieldErrors.section_code = "La section d’entrevue est invalide.";
  }

  if (Object.keys(candidateFieldErrors).length > 0) {
    return res.status(400).json({
      error: "Les informations du candidat doivent être corrigées.",
      field_errors: candidateFieldErrors,
    });
  }

  if (!Array.isArray(answers)) {
    return res.status(400).json({ error: "Les réponses sont invalides." });
  }

  const submittedAnswers = answers as SubmittedAnswer[];
  const client = await pool.connect();

  async function findSavedInterview() {
    const result = await client.query<CreatedInterview>(
      `
        SELECT ${createdInterviewColumns}
        FROM candidates_interviews.candidates_interviews
        WHERE client_submission_id = $1
        FOR NO KEY UPDATE
      `,
      [clientSubmissionId],
    );
    const interview = result.rows[0];

    // Older servers accepted the submission without storing this field.
    if (
      interview?.general_information_comment === null &&
      generalInformationComment !== null
    ) {
      await client.query(
        `UPDATE candidates_interviews.candidates_interviews
         SET general_information_comment = $2 WHERE id = $1`,
        [interview.id, generalInformationComment],
      );
      interview.general_information_comment = generalInformationComment;
    }
    if (interview?.section_code === null && sectionCode) {
      await client.query(
        `UPDATE candidates_interviews.candidates_interviews
         SET section_code = $2 WHERE id = $1`,
        [interview.id, sectionCode],
      );
      interview.section_code = sectionCode;
    }
    return interview;
  }

  try {
    await client.query("BEGIN");

    // Serialise retries before creating a manual candidate. Without this lock,
    // simultaneous offline retries can create two candidates before the unique
    // client submission ID prevents the second interview insert.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [
      clientSubmissionId,
    ]);

    const existingInterview = await findSavedInterview();
    if (
      existingInterview?.candidate_id !== null &&
      existingInterview?.candidate_id !== undefined
    ) {
      await client.query("COMMIT");
      return res.status(200).json({ interview: existingInterview });
    }

    type InterviewCandidate = {
      id: number;
      first_name: string;
      last_name: string;
    };

    let rosterMatch: { rows: InterviewCandidate[] };
    let resolvedFirstName = firstName;
    let resolvedLastName = lastName;
    if (isCandidateId(candidateId)) {
      rosterMatch = await client.query<InterviewCandidate>(
        `SELECT id, surname AS first_name, name AS last_name
         FROM candidates_interviews.candidates_info
         WHERE id = $1 AND NOT is_blacklisted
         FOR KEY SHARE`,
        [candidateId],
      );
      if (rosterMatch.rows.length !== 1) {
        await client.query("ROLLBACK");
        return res.status(422).json({
          error:
            "Candidat introuvable. Sélectionnez le candidat dans la liste.",
        });
      }
    } else {
      const submittedName = normalizedCandidateName(firstName, lastName);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [
        `manual-candidate:${submittedName}`,
      ]);
      rosterMatch = await client.query<InterviewCandidate>(
        `SELECT id, surname AS first_name, name AS last_name
         FROM candidates_interviews.candidates_info
         WHERE lower(regexp_replace(normalize(btrim(regexp_replace(concat_ws(' ', surname, name), '\\s+', ' ', 'g')), NFD), '[\u0300-\u036f]', '', 'g')) = $1
           AND NOT is_blacklisted
         ORDER BY id
         LIMIT 2
         FOR KEY SHARE`,
        [submittedName],
      );
      if (rosterMatch.rows.length === 0) {
        rosterMatch = await client.query<InterviewCandidate>(
          `INSERT INTO candidates_interviews.candidates_info (
             surname, name, comments, is_manual_entry
           )
           VALUES ($1, $2, $3, true)
           RETURNING id, surname AS first_name, name AS last_name`,
          [firstName, lastName, MANUAL_CANDIDATE_COMMENT],
        );
      }
      if (rosterMatch.rows.length !== 1) {
        await client.query("ROLLBACK");
        return res.status(422).json({
          error:
            "Candidat introuvable ou ambigu. Sélectionnez le candidat dans la liste.",
        });
      }
    }

    const resolvedCandidateId = rosterMatch.rows[0].id;
    resolvedFirstName = rosterMatch.rows[0].first_name;
    resolvedLastName = rosterMatch.rows[0].last_name;

    // Repair idempotent retries from older builds that saved the interview
    // before a manual candidate had an ID.
    if (existingInterview) {
      const repaired = await client.query<CreatedInterview>(
        `UPDATE candidates_interviews.candidates_interviews
         SET candidate_id = $2, first_name = $3, last_name = $4
         WHERE id = $1 AND candidate_id IS NULL
         RETURNING ${createdInterviewColumns}`,
        [
          existingInterview.id,
          resolvedCandidateId,
          resolvedFirstName,
          resolvedLastName,
        ],
      );
      await client.query("COMMIT");
      return res.status(200).json({
        interview: repaired.rows[0] ?? existingInterview,
      });
    }

    const questionsResult = await client.query<QuestionRow>(
      `
        SELECT
          q.id,
          q.section_id,
          s.code AS section,
          s.code AS section_code,
          q.question_text,
          q.answer_type,
          q.options,
          q.display_order,
          q.is_required
        FROM candidates_interviews.questions q
        JOIN candidates_interviews.sections s ON s.id = q.section_id
        WHERE q.is_active = TRUE
          AND s.is_active = TRUE
        ORDER BY s.display_order, q.display_order, q.id
      `,
    );
    const practicalTasksResult = await client.query<PracticalTaskRow>(
      `
        SELECT
          pt.id,
          pt.section_id,
          s.code AS section_code,
          pt.description,
          pt.display_order
        FROM candidates_interviews.practical_tasks pt
        JOIN candidates_interviews.sections s ON s.id = pt.section_id
        WHERE pt.is_active = TRUE
          AND s.is_active = TRUE
        ORDER BY s.display_order, pt.display_order, pt.id
      `,
    );
    const legacyPracticalQuestionsResult =
      await client.query<LegacyPracticalQuestionRow>(
        `
        SELECT
          q.id AS question_id,
          pt.id AS practical_task_id
        FROM candidates_interviews.questions q
        JOIN candidates_interviews.practical_tasks pt
          ON pt.section_id = q.section_id
          AND pt.display_order = q.display_order
        WHERE q.is_active = FALSE
          AND q.answer_type = 'rating'
          AND pt.is_active = TRUE
      `,
      );

    const legacyPracticalTasksByQuestionId = new Map(
      legacyPracticalQuestionsResult.rows.map((row) => [
        row.question_id,
        row.practical_task_id,
      ]),
    );
    const normalizedSubmittedAnswers = normalizeLegacyPracticalAnswers(
      submittedAnswers,
      legacyPracticalTasksByQuestionId,
    );

    const parsedAnswers = parseSubmittedAnswers(
      normalizedSubmittedAnswers,
      new Set(questionsResult.rows.map((question) => question.id)),
      new Set(practicalTasksResult.rows.map((task) => task.id)),
    );
    if (!parsedAnswers.ok) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: parsedAnswers.error });
    }

    const answersByQuestionId = parsedAnswers.questionAnswers;
    const answersByPracticalTaskId = parsedAnswers.practicalTaskAnswers;

    const fieldErrors: Record<string, string> = {};

    const validSectionCodes = new Set([
      ...questionsResult.rows.map((question) => question.section_code),
      ...practicalTasksResult.rows.map((task) => task.section_code),
    ]);
    if (sectionCode && !validSectionCodes.has(sectionCode)) {
      await client.query("ROLLBACK");
      return res
        .status(400)
        .json({ error: "Cette section d’entrevue n’est pas active." });
    }

    const submittedSectionCodes = new Set(
      [
        ...[...answersByQuestionId.keys()].map(
          (id) =>
            questionsResult.rows.find((item) => item.id === id)?.section_code,
        ),
        ...[...answersByPracticalTaskId.keys()].map(
          (id) =>
            practicalTasksResult.rows.find((item) => item.id === id)
              ?.section_code,
        ),
      ].filter((code): code is string => Boolean(code)),
    );
    if (
      !sectionCode &&
      (validSectionCodes.size !== 3 ||
        [...validSectionCodes].some((code) => !submittedSectionCodes.has(code)))
    ) {
      await client.query("ROLLBACK");
      return res
        .status(400)
        .json({
          error: "Sélectionnez la section correspondant à cette entrevue.",
        });
    }

    for (const questionId of answersByQuestionId.keys()) {
      const question = questionsResult.rows.find(
        (item) => item.id === questionId,
      );
      if (sectionCode && question?.section_code !== sectionCode) {
        fieldErrors[String(questionId)] =
          "Cette réponse appartient à une autre section.";
      }
    }
    for (const taskId of answersByPracticalTaskId.keys()) {
      const task = practicalTasksResult.rows.find((item) => item.id === taskId);
      if (sectionCode && task?.section_code !== sectionCode) {
        fieldErrors[taskId] = "Cette réponse appartient à une autre section.";
      }
    }

    for (const question of questionsResult.rows.filter(
      (item) => !sectionCode || item.section_code === sectionCode,
    )) {
      const validationError = validateAnswer(
        question,
        answersByQuestionId.get(question.id),
      );

      if (validationError) fieldErrors[String(question.id)] = validationError;
    }

    for (const task of practicalTasksResult.rows.filter(
      (item) => !sectionCode || item.section_code === sectionCode,
    )) {
      const validationError = validatePracticalTaskAnswer(
        answersByPracticalTaskId.get(task.id),
      );
      if (validationError) fieldErrors[task.id] = validationError;
    }

    if (Object.keys(fieldErrors).length > 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Certaines réponses doivent être corrigées.",
        field_errors: fieldErrors,
      });
    }

    const interviewResult = await client.query<CreatedInterview>(
      `
        INSERT INTO candidates_interviews.candidates_interviews (
          candidate_id,
          picture_id,
          first_name,
          last_name,
          phone_number_1,
          phone_number_2,
          general_information_comment,
          client_submission_id,
          section_code
        )
        VALUES ($1, NULL, $2, $3, $4, NULLIF($5, ''), $6, $7, $8)
        ON CONFLICT (client_submission_id) WHERE client_submission_id IS NOT NULL
        DO NOTHING
        RETURNING ${createdInterviewColumns}
      `,
      [
        resolvedCandidateId,
        resolvedFirstName,
        resolvedLastName,
        phoneNumber1,
        phoneNumber2,
        generalInformationComment,
        clientSubmissionId,
        sectionCode || null,
      ],
    );

    const interview = interviewResult.rows[0];

    if (!interview) {
      const concurrentInterview = await findSavedInterview();
      await client.query("COMMIT");
      return res.status(200).json({ interview: concurrentInterview });
    }

    const interviewId = interview.id;

    for (const [questionId, value] of answersByQuestionId) {
      if (isEmptyAnswer(value)) continue;

      await client.query(
        `
          INSERT INTO candidates_interviews.answers (
            interview_id,
            question_id,
            answer_value
          )
          VALUES ($1, $2, $3::jsonb)
        `,
        [interviewId, questionId, JSON.stringify(value)],
      );
    }

    for (const [practicalTaskId, value] of answersByPracticalTaskId) {
      if (isEmptyAnswer(value)) continue;

      await client.query(
        `
          INSERT INTO candidates_interviews.answers (
            interview_id,
            practical_task_id,
            answer_value
          )
          VALUES ($1, $2, $3::jsonb)
        `,
        [interviewId, practicalTaskId, JSON.stringify(value)],
      );
    }

    await client.query("COMMIT");

    return res.status(201).json({
      interview,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error creating candidate interview:", error);
    return res
      .status(500)
      .json({ error: "Impossible d'enregistrer l'entrevue." });
  } finally {
    client.release();
  }
});

export default router;
