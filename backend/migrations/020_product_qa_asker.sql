-- 020_product_qa_asker: record who asked a product question (Loop 8, J3).
--
-- Migration 014 created `product_qa` for the read side only, with no
-- asker column ("no ask-question endpoint in v1"). The ask endpoint
-- (POST /products/:id/qa) stores the signed-in asker's user id so a
-- question is attributable and a future seller-answer flow can notify
-- the asker. Nullable: the 014 rows (all seeded/answered rows, if any)
-- have no asker. No new table — the existing one gains one column.
ALTER TABLE product_qa ADD COLUMN user_id TEXT REFERENCES users(id);
CREATE INDEX IF NOT EXISTS idx_product_qa_user ON product_qa(user_id);
