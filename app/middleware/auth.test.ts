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

test("allows only read-only candidate result routes without authentication", () => {
  const publicRequests = [
    ["GET", "/candidate-interviews?status=completed"],
    ["GET", "/candidate-interviews/incomplete"],
    ["GET", "/candidate-interviews/incomplete/incomplete-42"],
    ["GET", "/candidate-interviews/results/candidate-42"],
    ["GET", "/candidate-interviews/42"],
    ["GET", "/candidate-interviews/roster?view=results"],
  ] as const;
  const protectedRequests = [
    ["POST", "/candidate-interviews"],
    ["POST", "/candidate-interviews/photos/append"],
    ["PUT", "/candidate-interviews/roster/42/number"],
    ["PUT", "/candidate-interviews/roster/42/note"],
    ["PUT", "/candidate-interviews/roster/42/decision"],
    ["GET", "/candidate-interviews/roster?view=picker"],
    ["GET", "/candidate-interviews/candidates"],
  ] as const;

  for (const [method, url] of publicRequests) {
    assert.equal(isPublicCandidateResultsRequest(method, url), true, url);
  }
  for (const [method, url] of protectedRequests) {
    assert.equal(isPublicCandidateResultsRequest(method, url), false, url);
  }
});
