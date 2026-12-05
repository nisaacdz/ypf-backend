-- An approved budget's lines still can't change, except the amount and
-- monthly plan of two lines when an approved budget move (virement) applies
-- in the same transaction (fin.virement_id is set locally by that code).
CREATE OR REPLACE FUNCTION fin.budget_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st text;
  vid text;
BEGIN
  SELECT status INTO st FROM fin.budgets WHERE id = COALESCE(NEW.budget_id, OLD.budget_id);
  IF st IN ('APPROVED', 'SUPERSEDED', 'PENDING_APPROVAL') THEN
    vid := nullif(current_setting('fin.virement_id', true), '');
    IF TG_OP = 'UPDATE' AND st = 'APPROVED' AND vid IS NOT NULL
       AND NEW.id = OLD.id AND NEW.budget_id = OLD.budget_id AND NEW.account_id = OLD.account_id
       AND NEW.fund_id IS NOT DISTINCT FROM OLD.fund_id AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
       AND NEW.event_id IS NOT DISTINCT FROM OLD.event_id AND NEW.chapter_id IS NOT DISTINCT FROM OLD.chapter_id
       AND NEW.committee_id IS NOT DISTINCT FROM OLD.committee_id AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
       AND NEW.amount >= 0
       AND EXISTS (
         SELECT 1 FROM fin.budget_virements v
         WHERE v.id = vid::uuid AND v.status = 'APPROVED' AND v.budget_id = NEW.budget_id
           AND NEW.id IN (v.from_line_id, v.to_line_id)
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'BUDGET_LOCKED: lines of a % budget cannot be changed; draft a new version', lower(st)
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
