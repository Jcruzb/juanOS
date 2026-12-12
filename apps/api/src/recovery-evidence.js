const SHA256 = /^[a-f0-9]{64}$/i;

export function isRecoverySnapshotEvidence(metadata) {
  return Boolean(
    metadata
    && metadata.status === "available"
    && (metadata.localPath || metadata.remotePath)
    && SHA256.test(metadata.checksum || "")
    && Number(metadata.size) > 0
  );
}

export function isRecoveryVerifyEvidence(metadata) {
  return Boolean(
    metadata
    && metadata.status === "verified"
    && typeof metadata.verifiedAt === "string"
    && !Number.isNaN(Date.parse(metadata.verifiedAt))
    && metadata.manifest
    && Array.isArray(metadata.manifest.files)
  );
}
