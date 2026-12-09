import assert from "node:assert/strict";
import test from "node:test";
import {
  isPublicCandidateResultsRequest,
  isPublicRecoveryUploadRequest,
} from "./auth";

test("allows only recovery archive write steps without authentication", () => {
  assert.equal(
    isPublicRecoveryUploadRequest("POST", "/candidate-interviews/recovery-uploads/prepare"),
    true,
  );
  assert.equal(
    isPublicRecoveryUploadRequest("POST", "/candidate-interviews/recovery-uploads/42/complete"),
    true,
  );
  assert.equal(
    isPublicRecoveryUploadRequest("GET", "/candidate-interviews/recovery-uploads"),
    false,
  );
  assert.equal(
    isPublicRecoveryUploadRequest("GET", "/candidate-interviews/recovery-uploads/42/download"),
    false,
  );
});

test("allows candidate result reads without making sync writes public", () => {
  const publicReads = [
    "/candidate-interviews?status=completed",
    "/candidate-interviews/incomplete",
    "/candidate-interviews/incomplete/incomplete-42",
    "/candidate-interviews/results/candidate-42",
    "/candidate-interviews/42",
    "/candidate-interviews/roster?view=results",
  ];

  for (const path of publicReads) {
    assert.equal(isPublicCandidateResultsRequest("GET", path), true, path);
  }

  const protectedRequests = [
    ["POST", "/candidate-interviews"],
    ["PUT", "/candidate-interviews/roster/42/decision"],
    ["POST", "/candidate-interviews/photos/append"],
    ["GET", "/candidate-interviews/roster?view=picker"],
    ["GET", "/candidate-interviews/candidates"],
    ["GET", "/candidate-interviews/recovery-uploads"],
  ] as const;

  for (const [method, path] of protectedRequests) {
    assert.equal(isPublicCandidateResultsRequest(method, path), false, `${method} ${path}`);
  }
});
