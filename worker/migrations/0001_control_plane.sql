-- OBD2 Studio — Cloudflare D1 Control Plane Schema (Identity & Session Metadata ONLY)
-- User vehicles, connections, diagnostic sessions, logs, and telemetry live exclusively
-- inside each user's physically isolated SQLite Durable Object (UserVault).

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL UNIQUE,
    email_normalized TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    session_version INTEGER NOT NULL DEFAULT 1,
    storage_quota_bytes INTEGER NOT NULL DEFAULT 52428800,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS oauth_identities (
    provider TEXT NOT NULL,
    provider_subject TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email_at_link TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS idx_oauth_identities_user ON oauth_identities(user_id);

CREATE TABLE IF NOT EXISTS auth_transactions (
    state_hash TEXT PRIMARY KEY,
    binding_hash TEXT NOT NULL,
    pkce_verifier_enc TEXT NOT NULL,
    nonce_hash TEXT,
    provider TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'login',
    client_type TEXT NOT NULL DEFAULT 'web',
    client_challenge TEXT,
    client_state TEXT,
    initiating_session_hash TEXT,
    initiating_user_id TEXT,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_tx_expires ON auth_transactions(expires_at);

CREATE TABLE IF NOT EXISTS mobile_handoff_codes (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    client_challenge TEXT NOT NULL,
    client_state TEXT,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mobile_handoff_expires ON mobile_handoff_codes(expires_at);

CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_type TEXT NOT NULL DEFAULT 'web',
    device_label TEXT,
    auth_level TEXT NOT NULL DEFAULT 'oauth',
    auth_time INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    parent_hash TEXT,
    session_id_hash TEXT NOT NULL REFERENCES sessions(id_hash) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);

CREATE TABLE IF NOT EXISTS download_tickets (
    ticket_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vault_id TEXT NOT NULL,
    session_ref TEXT NOT NULL,
    format TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_download_tickets_expires ON download_tickets(expires_at);

CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    event_type TEXT NOT NULL,
    result TEXT NOT NULL,
    client_type TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_events(user_id, id);
