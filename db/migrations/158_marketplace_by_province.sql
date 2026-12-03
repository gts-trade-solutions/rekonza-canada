-- ─────────────────────────────────────────────────────────────────────────────
-- A marketplace that collects what each province's law makes it collect
-- (2026-12-03).
--
-- Besides "the provincial tax" and "all of it" (migration 147), a marketplace
-- customer can follow the law of the province the sale is made in: a
-- marketplace facilitator collects the PST itself in Saskatchewan (from
-- 1 January 2020), Manitoba (from 1 December 2021) and British Columbia (from
-- 1 July 2022); elsewhere, and for the GST/HST and Quebec's QST, a registered
-- seller collects the tax itself. An invoice keeps what applied to it.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contacts
  MODIFY COLUMN ca_marketplace_collects ENUM('provincial', 'all', 'by_law') NULL;
