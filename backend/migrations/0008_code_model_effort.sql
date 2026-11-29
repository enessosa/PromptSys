-- Agent mode: the model and effort level a session runs with (NULL = Claude Code's default), changeable at any time,
-- and the models the user's Claude Code offers (filled when Claude Code starts without a prompt).
ALTER TABLE code_sessions ADD COLUMN model TEXT;
ALTER TABLE code_sessions ADD COLUMN effort TEXT CHECK (effort IN ('low','medium','high','xhigh','max'));
ALTER TABLE code_sessions ADD COLUMN available_models TEXT NOT NULL DEFAULT '[]';
