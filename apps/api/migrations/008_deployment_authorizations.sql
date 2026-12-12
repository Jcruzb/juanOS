-- Host authorization of an application's deployment, granted by the
-- host-authorize plan step through the root helper (authorize-deployment).
-- The spec stored here is the exact spec the helper accepted (or rejected);
-- a plan only skips host-authorize when status = 'authorized' and spec_hash
-- equals the hash of the spec derived from the current configuration.
CREATE TABLE host_deployment_authorizations (
  application_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  spec jsonb NOT NULL,
  spec_hash text NOT NULL CHECK (spec_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('authorized', 'failed')),
  error text,
  authorized_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
