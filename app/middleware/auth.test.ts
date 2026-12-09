import assert from "node:assert/strict";
import test from "node:test";
import { isPublicRecoveryUploadRequest } from "./auth";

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
