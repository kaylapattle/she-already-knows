-- ─────────────────────────────────────────────────────────────────────────────
-- She Already Knows — Phase 2 schema
-- Run this once in Supabase → SQL Editor (it is safe to re-run).
-- ─────────────────────────────────────────────────────────────────────────────

-- Beta members get a longer free trial (first month) than new users (7 days).
-- Seed this table with the emails of everyone in the beta (see seed-beta.sql).
create table if not exists beta_emails (
  email      text primary key,
  added_at   timestamptz not null default now()
);

-- One row per person, keyed by email. Mirrors the Stripe subscription state,
-- including the free-trial window (card is collected up front via Checkout).
create table if not exists subscribers (
  email                  text primary key,
  name                   text,
  is_beta                boolean      not null default false,
  trial_end              timestamptz,                 -- when the free trial lapses
  status                 text         not null default 'trialing',
                                                       -- trialing | active | past_due | canceled | expired
  stripe_customer_id     text,
  stripe_subscription_id text,
  current_period_end     timestamptz,                 -- paid period end (from Stripe)
  created_at             timestamptz  not null default now(),
  updated_at             timestamptz  not null default now()
);

create index if not exists subscribers_customer_idx
  on subscribers (stripe_customer_id);

-- Founding-member prompt (shown right after checkout completes).
alter table subscribers add column if not exists founding_member_status text; -- 'yes' | 'maybe_later' | null
alter table subscribers add column if not exists founding_member_handle text; -- social handle, only if 'yes'

-- Cancellation survey (mandatory reason + explanation + follow-up consent).
alter table subscribers add column if not exists cancel_reason text;
alter table subscribers add column if not exists cancel_feedback text;
alter table subscribers add column if not exists cancel_followup_ok boolean;
alter table subscribers add column if not exists cancel_handle text;

-- Guide purchasers (Stan Store) — 30-day no-card trial. Seed this table with
-- purchaser emails (paste as they come in — see seed-guide-purchasers.sql).
create table if not exists guide_purchasers (
  email      text primary key,
  added_at   timestamptz not null default now()
);
alter table guide_purchasers enable row level security;

-- Permanent flag: true for anyone who ever purchased the guide, kept even
-- after they convert to a paying subscriber (so conversion is trackable).
alter table subscribers add column if not exists is_guide_purchaser boolean not null default false;

-- Keep updated_at fresh on every write.
create or replace function set_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists subscribers_set_updated_at on subscribers;
create trigger subscribers_set_updated_at
  before update on subscribers
  for each row execute function set_updated_at();

-- All access goes through Netlify Functions using the service_role key, which
-- bypasses RLS. We still enable RLS with no public policies so the anon key
-- cannot read or write these tables directly from the browser.
alter table subscribers enable row level security;
alter table beta_emails enable row level security;

-- V2 deeper-dive response stored on the same journal entry as the V1 response.
-- Run after the journal_entries table exists (see seed-journal.sql or manual setup).
alter table journal_entries add column if not exists ai_response_v2 text;

-- Follow-up conversation turns (user/assistant pairs) stored as a JSONB array.
-- Format: [{"role":"user","content":"..."}, {"role":"assistant","content":"..."}, ...]
alter table journal_entries add column if not exists messages jsonb not null default '[]'::jsonb;

-- ── journal_entries base table (documented here; created manually in Supabase) ──
-- Confirmed columns from journal.js query patterns:
create table if not exists journal_entries (
  id             uuid        primary key default gen_random_uuid(),
  user_email     text        not null,
  situation      text,
  feeling        text,
  ai_response    text,
  ai_response_v2 text,
  body           text        not null default '',
  messages       jsonb       not null default '[]'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz
);
alter table journal_entries enable row level security;

-- ── user_events (privacy-safe retention analytics, no reflection text stored) ───
-- Events: app_opened, reminder_sent, reminder_clicked,
--         reflection_started, reminder_updated, reminder_paused
create table if not exists user_events (
  id          uuid        primary key default gen_random_uuid(),
  user_email  text        not null,
  event       text        not null,
  meta        jsonb,
  created_at  timestamptz not null default now()
);
alter table user_events enable row level security;
create index if not exists user_events_email_created_idx
  on user_events (user_email, created_at desc);

-- ── reminder settings columns on subscribers ──────────────────────────────────
alter table subscribers add column if not exists reminder_enabled   boolean  not null default false;
alter table subscribers add column if not exists reminder_frequency text;      -- 'daily' | 'weekdays'
alter table subscribers add column if not exists reminder_hour      smallint;  -- 0–23 in user's local tz
alter table subscribers add column if not exists reminder_tz        text;      -- IANA tz string
alter table subscribers add column if not exists last_reminder_at   timestamptz;
