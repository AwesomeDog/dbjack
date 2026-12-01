-- SQLite sample data (written to testdata/app.db by compose).
PRAGMA foreign_keys = ON;

CREATE TABLE users (
    id         INTEGER PRIMARY KEY,
    email      TEXT NOT NULL UNIQUE,
    name       TEXT NOT NULL,
    score      REAL DEFAULT 0,
    avatar     BLOB,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1000)
INSERT INTO users (email, name, score, avatar, created_at)
SELECT 'user' || n || '@example.com', 'User #' || n, n * 0.5,
       CASE WHEN n <= 3 THEN X'89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA636460F85F0F0002870180EB47BA920000000049454E44AE426082' END,
       datetime('2026-01-01', '+' || (n * 7) || ' hours')
FROM seq;

CREATE TABLE notes (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 20000)
INSERT INTO notes (user_id, body, created_at)
SELECT 1 + n % 1000, 'note ' || n || CASE WHEN n % 7 = 0 THEN ' - it''s important' ELSE '' END,
       datetime('2026-01-01', '+' || n || ' minutes')
FROM seq;

CREATE INDEX idx_notes_user ON notes (user_id);

CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT
) WITHOUT ROWID;

INSERT INTO settings VALUES ('theme', 'darcula'), ('page_size', '500'), ('empty', NULL);

CREATE VIEW v_note_counts AS
SELECT u.id, u.email, count(n.id) AS notes FROM users u LEFT JOIN notes n ON n.user_id = u.id GROUP BY u.id;

CREATE TRIGGER trg_notes_score AFTER INSERT ON notes
BEGIN
    UPDATE users SET score = score + 1 WHERE id = NEW.user_id;
END;
