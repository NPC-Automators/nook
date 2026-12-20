-- 061 hero carousel ads (2026-12-20): admin-managed advertiser campaigns
-- (e.g. bKash) shown in the homepage hero carousel, Daraz/Amazon/AliExpress
-- style. One row = one slide. status draft|active|paused; schedule via
-- starts_at/ends_at (unix seconds, NULL = open-ended); position orders slides.
CREATE TABLE IF NOT EXISTS hero_ads (
    id TEXT PRIMARY KEY,
    advertiser TEXT NOT NULL,
    campaign_name TEXT NOT NULL DEFAULT '',
    placement TEXT NOT NULL DEFAULT 'hero',
    chip TEXT NOT NULL DEFAULT '',
    chip_bn TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    title_bn TEXT NOT NULL DEFAULT '',
    subtitle TEXT NOT NULL DEFAULT '',
    subtitle_bn TEXT NOT NULL DEFAULT '',
    cta_label TEXT NOT NULL DEFAULT '',
    cta_label_bn TEXT NOT NULL DEFAULT '',
    link_url TEXT NOT NULL DEFAULT '',
    image_url TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused')),
    starts_at INTEGER,
    ends_at INTEGER,
    impressions INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hero_ads_live
    ON hero_ads(placement, status, position, created_at);

-- Impression/click dedupe: one counted event per (ad, type, visitor session).
-- session_hash is a hash of a random client session id, never an identity.
CREATE TABLE IF NOT EXISTS hero_ad_events (
    id TEXT PRIMARY KEY,
    ad_id TEXT NOT NULL REFERENCES hero_ads(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL CHECK (event_type IN ('impression','click')),
    session_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(ad_id, event_type, session_hash)
);
CREATE INDEX IF NOT EXISTS idx_hero_ad_events_ad
    ON hero_ad_events(ad_id, event_type);
