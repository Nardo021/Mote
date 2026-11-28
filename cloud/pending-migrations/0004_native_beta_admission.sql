-- Candidate 0004: hosted private beta admission. NOT in Wrangler's active migrations_dir.
-- Promote only after runtime integration, real D1 tests, and a separately approved upgrade.
-- One invitation row becomes one immutable-subject membership on successful redemption.
-- The raw invitation is never persisted; it is not an account or device credential.
CREATE TABLE cloud_beta_invitations (
  invitation_hash TEXT PRIMARY KEY NOT NULL
    CHECK (length(invitation_hash) = 64 AND invitation_hash NOT GLOB '*[^0-9a-f]*'),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms > 0),
  expires_at_ms INTEGER NOT NULL
    CHECK (expires_at_ms > created_at_ms AND expires_at_ms <= created_at_ms + 86400000),
  membership_expires_at_ms INTEGER NOT NULL
    CHECK (membership_expires_at_ms > expires_at_ms AND membership_expires_at_ms <= created_at_ms + 2592000000),
  apple_subject TEXT UNIQUE CHECK (apple_subject IS NULL OR length(apple_subject) BETWEEN 1 AND 256),
  consumed_at_ms INTEGER,
  revoked_at_ms INTEGER,
  CHECK ((apple_subject IS NULL AND consumed_at_ms IS NULL)
     OR (apple_subject IS NOT NULL AND consumed_at_ms >= created_at_ms
         AND consumed_at_ms < expires_at_ms AND consumed_at_ms IS NOT NULL)),
  CHECK (revoked_at_ms IS NULL OR
         revoked_at_ms >= COALESCE(consumed_at_ms, created_at_ms))
);
CREATE INDEX idx_cloud_beta_invitation_expiry ON cloud_beta_invitations(expires_at_ms);

-- The consumed subject and issuance policy cannot be reassigned, nor can a
-- revocation be undone. Renewal/re-admission requires a separately designed path.
CREATE TRIGGER cloud_beta_invitation_immutable
BEFORE UPDATE ON cloud_beta_invitations
WHEN NEW.invitation_hash IS NOT OLD.invitation_hash
  OR NEW.created_at_ms IS NOT OLD.created_at_ms
  OR NEW.expires_at_ms IS NOT OLD.expires_at_ms
  OR NEW.membership_expires_at_ms IS NOT OLD.membership_expires_at_ms
  OR (OLD.consumed_at_ms IS NOT NULL AND
      (NEW.consumed_at_ms IS NOT OLD.consumed_at_ms OR NEW.apple_subject IS NOT OLD.apple_subject))
  OR (OLD.revoked_at_ms IS NOT NULL AND
      (NEW.revoked_at_ms IS NOT OLD.revoked_at_ms OR NEW.consumed_at_ms IS NOT OLD.consumed_at_ms
       OR NEW.apple_subject IS NOT OLD.apple_subject))
BEGIN
  SELECT RAISE(ABORT, 'immutable beta admission');
END;

-- Native-issued sessions are explicitly bound to one invitation/membership.
-- Legacy sessions retain NULL and are never accepted by native beta auth.
ALTER TABLE cloud_sessions ADD COLUMN beta_invitation_hash TEXT
  REFERENCES cloud_beta_invitations(invitation_hash);
