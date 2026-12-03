-- ─────────────────────────────────────────────────────────────────────────────
-- Canadian payroll (2026-12-01, the Canada checklist's CPP, EI and ROE).
--
-- A Canadian company's employees are paid by pay period (weekly, every two
-- weeks, twice a month or monthly), not by the month as in India, and what is
-- held back is different: Canada Pension Plan contributions (QPP in Quebec),
-- Employment Insurance premiums (and Quebec's parental insurance, QPIP),
-- federal income tax and the province's income tax, each worked out by the
-- CRA's Payroll Deductions Formulas (T4127; lib/payroll/canada.ts). The
-- employer adds its own CPP (equal to the employee's) and EI (1.4 times).
--
-- So Canadian pay runs have tables of their own beside the Indian ones:
--
--   ca_pay_runs      one pay period for one frequency: its dates, its pay day
--   ca_pay_lines     one employee's pay in a run, every figure frozen as posted
--   ca_remittances   what was sent to the CRA or Revenu Québec for a month
--
-- An employee is the same row as before; a Canadian one fills these columns
-- and leaves the Indian ones (PF, ESI, PAN …) at their defaults. Their
-- province of employment is work_state_code, holding the province's letters.
-- The SIN is sealed at rest like a PAN or a bank account number.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE employees
  ADD COLUMN sin VARCHAR(160) NULL,
  ADD COLUMN ca_pay_frequency ENUM('weekly', 'biweekly', 'semimonthly', 'monthly') NULL,
  ADD COLUMN ca_pay_type ENUM('salary', 'hourly') NULL,
  -- A salaried employee's pay for the year; an hourly one's rate and usual hours a period.
  ADD COLUMN ca_annual_salary DECIMAL(19,4) NULL,
  ADD COLUMN ca_hourly_rate DECIMAL(19,4) NULL,
  ADD COLUMN ca_hours_per_period DECIMAL(9,2) NULL,
  -- Vacation pay added to each pay, as a percentage of earnings (4% is the
  -- usual minimum); zero when vacation is taken as paid time off instead.
  ADD COLUMN ca_vacation_pct DECIMAL(6,3) NOT NULL DEFAULT 0,
  -- Form TD1's total claim amounts. Empty means the basic personal amount.
  ADD COLUMN td1_federal DECIMAL(19,4) NULL,
  ADD COLUMN td1_provincial DECIMAL(19,4) NULL,
  -- Additional tax the employee asked to have deducted from each pay (TD1).
  ADD COLUMN ca_extra_tax DECIMAL(19,4) NOT NULL DEFAULT 0,
  ADD COLUMN cpp_exempt TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN ei_exempt TINYINT(1) NOT NULL DEFAULT 0,
  -- For the Record of Employment: why they left (Service Canada's code, A to Z).
  ADD COLUMN roe_reason CHAR(1) NULL;

CREATE TABLE ca_pay_runs (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  branch_id BIGINT NOT NULL,
  frequency ENUM('weekly', 'biweekly', 'semimonthly', 'monthly') NOT NULL,
  periods_per_year TINYINT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  -- The day it is paid: the year of this date decides the rates, the maximums
  -- and the T4 the pay belongs on.
  pay_date DATE NOT NULL,
  status ENUM('draft', 'posted', 'paid') NOT NULL DEFAULT 'draft',
  journal_entry_id BIGINT NULL,
  payment_entry_id BIGINT NULL,
  paid_from_bank_id BIGINT NULL,
  paid_on DATE NULL,
  notes VARCHAR(500) NULL,
  created_by_user_id BIGINT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ca_run (org_id, frequency, period_end),
  KEY idx_ca_run_pay_date (org_id, pay_date),
  CONSTRAINT fk_ca_run_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT fk_ca_run_branch FOREIGN KEY (branch_id) REFERENCES branches (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ca_pay_lines (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  run_id BIGINT NOT NULL,
  employee_id BIGINT NOT NULL,
  -- The province of employment on the pay day: it decides CPP or QPP, the EI
  -- rate, QPIP and the provincial tax, and the T4's box 10.
  province CHAR(2) NOT NULL,
  hours DECIMAL(9,2) NOT NULL DEFAULT 0,
  -- Earnings.
  regular DECIMAL(19,4) NOT NULL DEFAULT 0,
  overtime DECIMAL(19,4) NOT NULL DEFAULT 0,
  vacation_pay DECIMAL(19,4) NOT NULL DEFAULT 0,
  bonus DECIMAL(19,4) NOT NULL DEFAULT 0,
  other_taxable DECIMAL(19,4) NOT NULL DEFAULT 0,
  gross DECIMAL(19,4) NOT NULL DEFAULT 0,
  -- RRSP or registered pension plan contributions taken from pay: they reduce
  -- the income tax is worked out on (T4127's F), not CPP or EI.
  pre_tax_deductions DECIMAL(19,4) NOT NULL DEFAULT 0,
  pensionable DECIMAL(19,4) NOT NULL DEFAULT 0,
  insurable DECIMAL(19,4) NOT NULL DEFAULT 0,
  -- Withheld from the employee. cpp and cpp2 hold QPP and QPP2 in Quebec.
  cpp DECIMAL(19,4) NOT NULL DEFAULT 0,
  cpp2 DECIMAL(19,4) NOT NULL DEFAULT 0,
  ei DECIMAL(19,4) NOT NULL DEFAULT 0,
  qpip DECIMAL(19,4) NOT NULL DEFAULT 0,
  federal_tax DECIMAL(19,4) NOT NULL DEFAULT 0,
  provincial_tax DECIMAL(19,4) NOT NULL DEFAULT 0,
  other_deductions DECIMAL(19,4) NOT NULL DEFAULT 0,
  net_pay DECIMAL(19,4) NOT NULL DEFAULT 0,
  -- The employer's own share.
  employer_cpp DECIMAL(19,4) NOT NULL DEFAULT 0,
  employer_cpp2 DECIMAL(19,4) NOT NULL DEFAULT 0,
  employer_ei DECIMAL(19,4) NOT NULL DEFAULT 0,
  employer_qpip DECIMAL(19,4) NOT NULL DEFAULT 0,
  notes VARCHAR(300) NULL,
  UNIQUE KEY uq_ca_line (run_id, employee_id),
  KEY idx_ca_line_emp (org_id, employee_id),
  CONSTRAINT fk_ca_line_run FOREIGN KEY (run_id) REFERENCES ca_pay_runs (id) ON DELETE CASCADE,
  CONSTRAINT fk_ca_line_emp FOREIGN KEY (employee_id) REFERENCES employees (id),
  CONSTRAINT fk_ca_line_org FOREIGN KEY (org_id) REFERENCES organizations (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ca_remittances (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  -- Who it was sent to: the CRA (CPP, EI, federal and provincial tax), or
  -- Revenu Québec (QPP, QPIP and Quebec income tax).
  authority ENUM('CRA', 'RQ') NOT NULL,
  -- The month the pay days fell in.
  period CHAR(7) NOT NULL,
  pension DECIMAL(19,4) NOT NULL DEFAULT 0,
  insurance DECIMAL(19,4) NOT NULL DEFAULT 0,
  income_tax DECIMAL(19,4) NOT NULL DEFAULT 0,
  amount DECIMAL(19,4) NOT NULL,
  paid_on DATE NOT NULL,
  bank_account_id BIGINT NOT NULL,
  reference VARCHAR(60) NULL,
  journal_entry_id BIGINT NULL,
  created_by_user_id BIGINT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ca_remit (org_id, authority, period),
  CONSTRAINT fk_ca_remit_org FOREIGN KEY (org_id) REFERENCES organizations (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The payroll liabilities of a Canadian company, under the accounts every
-- chart already has (posting finds them by code; ledger/chart-canada.ts gives
-- a new Canadian company the same names).
UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.name = 'CPP/QPP Payable', a.is_active = 1,
       a.description = 'Canada Pension Plan (Quebec Pension Plan in Quebec) contributions held from pay, and the employer''s equal share, until remitted.'
 WHERE o.country = 'CA' AND a.code = '2320';
UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.name = 'EI Payable', a.is_active = 1,
       a.description = 'Employment Insurance premiums held from pay, and the employer''s 1.4 times, until remitted.'
 WHERE o.country = 'CA' AND a.code = '2330';
UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.name = 'QPIP Payable', a.is_active = 1,
       a.description = 'Quebec Parental Insurance Plan premiums, both shares, until remitted to Revenu Québec.'
 WHERE o.country = 'CA' AND a.code = '2340';
UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.name = 'Payroll Income Tax Payable', a.is_active = 1,
       a.description = 'Federal and provincial income tax deducted from pay, until remitted.'
 WHERE o.country = 'CA' AND a.code = '2300';
UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.is_active = 0
 WHERE o.country = 'CA' AND a.code = '2350';
UPDATE accounts a JOIN organizations o ON o.id = a.org_id
   SET a.name = 'Employer CPP, EI and QPIP',
       a.description = 'The employer''s own Canada or Quebec Pension Plan contributions, Employment Insurance premiums and QPIP premiums.'
 WHERE o.country = 'CA' AND a.code = '6210';
