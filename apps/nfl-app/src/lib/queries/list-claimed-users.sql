select
  u.id as id
, u.display_name as display_name
, u.email as email
, u.username as username
from user u
where u.id is not null
  and (u.email is not null or u.username is not null)
  and exists (
    select 1
    from account a
    where a.user_id = u.id
  )
order by u.display_name collate nocase asc, u.id asc
;
