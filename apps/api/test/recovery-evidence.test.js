import test from "node:test";
import assert from "node:assert/strict";
import { isRecoverySnapshotEvidence, isRecoveryVerifyEvidence } from "../src/recovery-evidence.js";

const checksum = "a".repeat(64);
const create = {
  status: "available", remoteProvider: "onedrive", remotePath: "x-2026.tar.age",
  localPath: "/var/lib/juanos/recovery/x-2026.tar.age", checksum, size: 3503128,
  encryption: "age", manifest: { version: 1, files: [] }
};

test("create real output is valid", () => assert.equal(isRecoverySnapshotEvidence(create), true));
test("create without checksum is invalid", () => assert.equal(isRecoverySnapshotEvidence({ ...create, checksum: undefined }), false));
test("create with size 0 is invalid", () => assert.equal(isRecoverySnapshotEvidence({ ...create, size: 0 }), false));
test("create without paths is invalid", () => assert.equal(isRecoverySnapshotEvidence({ ...create, localPath: undefined, remotePath: undefined }), false));
test("null is invalid", () => assert.equal(isRecoverySnapshotEvidence(null), false));
test("verify shape is valid", () => assert.equal(isRecoveryVerifyEvidence({ status: "verified", verifiedAt: "2026-12-12T10:00:00.000Z", manifest: { version: 1, files: [] } }), true));
test("verify without manifest or status is invalid", () => {
  assert.equal(isRecoveryVerifyEvidence({ status: "verified", verifiedAt: "2026-12-12T10:00:00.000Z" }), false);
  assert.equal(isRecoveryVerifyEvidence({ verifiedAt: "2026-12-12T10:00:00.000Z", manifest: { files: [] } }), false);
});
