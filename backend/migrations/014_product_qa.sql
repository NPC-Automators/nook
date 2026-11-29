-- 014_product_qa: product Q&A (FIX-B1, 2026-11-30).
--
-- Q&A was removed entirely at some point; this restores the read side
-- only: one row per answered question. NO rows are seeded here — a
-- product with no Q&As returns an empty array, never fake questions.
-- There is no ask-question endpoint in v1 (matching AliExpress: ~3
-- answers shown, no ask control), so no asker/visibility columns.
CREATE TABLE IF NOT EXISTS product_qa (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    answer TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_product_qa_product ON product_qa(product_id);
