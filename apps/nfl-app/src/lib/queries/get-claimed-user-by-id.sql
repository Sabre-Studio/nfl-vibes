select
  u.id as id
, u.display_name as display_name
, u.email as email
, u.username as username
, exists (
    select 1
    from account a
    where a.user_id = u.id
  ) as is_claimed
from user u
where u.id = :user_id
limit 1
;
