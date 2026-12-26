-- Scale takes 50,000 active series, twice what Pro takes. 0026 gave it the 25,000 of every
-- plan. The other plans keep their numbers. mapping.LargestPlanCap is this one.
UPDATE plans SET series_limit = 50000 WHERE id = 'scale';
