-- Migrate the original untouched default (which accidentally enabled Sun–Thu)
-- to the intended Monday–Friday schedule. Customized schedules are preserved.
UPDATE settings
SET value = replace(value, '"days":[0,1,2,3,4]', '"days":[1,2,3,4,5]')
WHERE id = 1
  AND value LIKE '%"zone":"Asia/Kolkata"%'
  AND value LIKE '%"days":[0,1,2,3,4]%'
  AND value LIKE '%"start":"09:00"%'
  AND value LIKE '%"end":"19:00"%'
  AND value LIKE '%"paused":false%';
