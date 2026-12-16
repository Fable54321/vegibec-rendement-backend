import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import request from "supertest";
import candidateInterviewsRouter, {
  conflictingCandidatePhotoSubmissionId,
  manualCandidateNameColumns,
  normalizedCandidateName,
  numberedRecoveryFilename,
  normalizePracticalTaskDescription,
  normalizeLegacyPracticalAnswers,
  parseSubmittedAnswers,
  validateAnswer,
  validateInterviewCandidateContact,
  validatePracticalTaskAnswer,
} from "./CandidateInterviews.routes";

function createPublicCandidateApp() {
  const app = express();
  app.use(express.json());
  app.use("/candidate-interviews", candidateInterviewsRouter);
  return app;
}

test("candidate writes require authentication", async () => {
  const app = createPublicCandidateApp();
  const [interview, photos, candidateNumber, candidateNote, practicalTask] = await Promise.all([
    request(app).post("/candidate-interviews").send({}),
    request(app).post("/candidate-interviews/photos/append"),
    request(app).put("/candidate-interviews/roster/42/number").send({ candidate_number: "77" }),
    request(app).put("/candidate-interviews/roster/42/note").send({ note: "Test" }),
    request(app).post("/candidate-interviews/practical-tasks").send({}),
  ]);

  assert.equal(interview.status, 401);
  assert.equal(photos.status, 401);
  assert.equal(candidateNumber.status, 401);
  assert.equal(candidateNote.status, 401);
  assert.equal(practicalTask.status, 401);
});

test("adds a numeric suffix before the extension for duplicate recovery folders", () => {
  assert.equal(numberedRecoveryFilename("recrutement-tablette.zip", 0), "recrutement-tablette.zip");
  assert.equal(numberedRecoveryFilename("recrutement-tablette.zip", 1), "recrutement-tablette-1.zip");
  assert.equal(numberedRecoveryFilename("recrutement-tablette.zip", 2), "recrutement-tablette-2.zip");
});

test("derives a stable quarantine ID for a conflicting candidate photo upload", () => {
  const input = {
    clientSubmissionId: "a7dc8946-8d87-42b8-a1d3-4c37ffd4aa16",
    candidateId: null,
    candidateNumber: "38",
    candidateName: "Candidate Test",
    files: [{ mimetype: "image/jpeg", buffer: Buffer.from("photo") }],
  };
  const first = conflictingCandidatePhotoSubmissionId(input);

  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(conflictingCandidatePhotoSubmissionId(input), first);
  assert.notEqual(
    conflictingCandidatePhotoSubmissionId({
      ...input,
      files: [{ mimetype: "image/jpeg", buffer: Buffer.from("different photo") }],
    }),
    first,
  );
});

const taskId = "7ea27756-08b7-4d13-9e12-26354a69c99c";

test("preserves a manually entered full name without guessing its parts", () => {
  assert.deepEqual(manualCandidateNameColumns("María José López García"), {
    surname: "María José López García",
    name: "",
  });
});

test("normalizes manual candidate names for stable server-side matching", () => {
  assert.equal(
    normalizedCandidateName("  María   José ", " López-García "),
    "maria jose lopez-garcia",
  );
});

test("parses mixed question and practical-task answers", () => {
  const result = parseSubmittedAnswers(
    [
      { question_id: 6, value: true },
      { practical_task_id: taskId, value: 4 },
    ],
    new Set([6]),
    new Set([taskId]),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.questionAnswers.get(6), true);
  assert.equal(result.practicalTaskAnswers.get(taskId), 4);
});

test("requires exactly one answer target", () => {
  const result = parseSubmittedAnswers(
    [{ question_id: 6, practical_task_id: taskId, value: 4 }],
    new Set([6]),
    new Set([taskId]),
  );

  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /question ou une tâche pratique/);
});

test("rejects duplicate practical-task answers", () => {
  const result = parseSubmittedAnswers(
    [
      { practical_task_id: taskId, value: 3 },
      { practical_task_id: taskId, value: 4 },
    ],
    new Set<number>(),
    new Set([taskId]),
  );

  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /plus d'une fois/);
});

test("rejects unknown practical tasks", () => {
  const result = parseSubmittedAnswers(
    [{ practical_task_id: taskId, value: 4 }],
    new Set<number>(),
    new Set<string>(),
  );

  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /tâche pratique invalide/);
});

test("maps queued legacy practical questions to practical-task IDs", () => {
  const result = normalizeLegacyPracticalAnswers(
    [
      { question_id: 15, value: 5 },
      { question_id: 18, value: 4 },
    ],
    new Map([[15, taskId]]),
  );

  assert.deepEqual(result, [
    { practical_task_id: taskId, value: 5 },
    { question_id: 18, value: 4 },
  ]);
});

test("validates practical-task ratings on the 1 to 5 scale", () => {
  assert.equal(validatePracticalTaskAnswer(undefined), null);
  assert.equal(validatePracticalTaskAnswer(1), null);
  assert.equal(validatePracticalTaskAnswer(5), null);
  assert.match(validatePracticalTaskAnswer(0) ?? "", /1 et 5/);
  assert.match(validatePracticalTaskAnswer(6) ?? "", /1 et 5/);
  assert.match(validatePracticalTaskAnswer("5") ?? "", /1 et 5/);
});

test("allows an interview section to be submitted with unanswered fields", () => {
  assert.equal(validateAnswer({
    id: 23,
    section_id: 7,
    section: "Pascal",
    section_code: "pascal",
    question_text: "Opinion générale du candidat",
    answer_type: "rating",
    options: { min: 1, max: 5 },
    display_order: 1,
    is_required: true,
  }, undefined), null);
});

test("allows an interview section without candidate contact details", () => {
  assert.deepEqual(validateInterviewCandidateContact({
    firstName: "Maria",
    lastName: "",
    phoneNumber1: "",
    phoneNumber2: "",
  }), {});
});

test("normalizes practical-task descriptions", () => {
  assert.equal(normalizePracticalTaskDescription("  Trier des légumes  "), "Trier des légumes");
  assert.equal(normalizePracticalTaskDescription("   "), null);
  assert.equal(normalizePracticalTaskDescription("x".repeat(301)), null);
  assert.equal(normalizePracticalTaskDescription(42), null);
});
