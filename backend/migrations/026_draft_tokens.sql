-- 026_draft_tokens: per-draft secret token for seller registration
-- drafts (backend phase, security audit F-01).
--
-- Registration drafts are created BEFORE an account exists, so they
-- cannot be bound to a login — but keying them by e-mail alone let
-- anyone who knows the e-mail read and overwrite another seller's
-- in-progress registration (name, phone, store details, payout
-- account). From here on every draft row carries an unguessable
-- `token`, minted by the backend on first save and required on every
-- subsequent read/write of that e-mail's draft (wrong/missing token
-- reads as 404, never revealing whether a draft exists).
--
-- The backfill gives every pre-existing draft a random token nobody
-- knows: those drafts become unreadable via the API (the browser's
-- local draft copy is the fallback for an in-progress registration),
-- which is the safe default — minting a known token or leaving NULL
-- would preserve the hole.
ALTER TABLE seller_drafts ADD COLUMN token TEXT;
UPDATE seller_drafts SET token = lower(hex(randomblob(16))) WHERE token IS NULL;
