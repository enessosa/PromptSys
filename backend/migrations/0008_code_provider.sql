-- Agent mode: which coding agent a session runs (Claude Code or OpenAI Codex); fixed when the session is created.
ALTER TABLE code_sessions ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'
  CHECK (provider IN ('claude','codex'));
