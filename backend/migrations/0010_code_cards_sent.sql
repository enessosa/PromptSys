-- Agent mode: which binding cards the agent's conversation already holds (JSON {cards: {id: version}, rejected: [titles]}),
-- so a turn sends only what changed. NULL = send all of them with the next turn.
ALTER TABLE code_sessions ADD COLUMN cards_sent TEXT;
