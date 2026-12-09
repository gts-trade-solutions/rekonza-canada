-- ─────────────────────────────────────────────────────────────────────────────
-- Canada's ways to pay (2026-12-09).
--
-- A payment's mode named only India's: NEFT, RTGS, IMPS, UPI. A Canadian
-- company pays and is paid by EFT (direct deposit, and the CPA-005 files of
-- payment batches), wire transfer and Interac e-Transfer, as well as cheque,
-- cash, card and its bank's online bill payment. Those three are added, and
-- each country's forms offer its own list (lib/payment-modes.ts).
--
-- A Canadian company's payments already saved with an Indian mode move to the
-- Canadian one it stood for: NEFT to EFT, RTGS to wire, IMPS to Interac
-- e-Transfer, a UPI payment (which no Canadian bank makes) to other, and a
-- payment raised from an EFT payment batch, which was saved as net banking,
-- to EFT. Nothing in the ledger reads the mode, so no entry changes.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE payments
  MODIFY COLUMN mode ENUM('cash','cheque','neft','rtgs','imps','upi','card','netbanking','other','eft','wire','etransfer') NOT NULL DEFAULT 'neft';

UPDATE payments p
  JOIN organizations o ON o.id = p.org_id
   SET p.mode = CASE p.mode
                  WHEN 'neft' THEN 'eft'
                  WHEN 'rtgs' THEN 'wire'
                  WHEN 'imps' THEN 'etransfer'
                  WHEN 'upi'  THEN 'other'
                END
 WHERE o.country = 'CA' AND p.mode IN ('neft', 'rtgs', 'imps', 'upi');

UPDATE payments p
  JOIN organizations o ON o.id = p.org_id
   SET p.mode = 'eft'
 WHERE o.country = 'CA' AND p.mode = 'netbanking'
   AND EXISTS (SELECT 1 FROM payment_batch_lines l WHERE l.payment_id = p.id);
