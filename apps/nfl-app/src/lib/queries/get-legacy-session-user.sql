select
  u.id as id
, u.display_name as display_name
, u.is_admin as is_admin
, exists (
    select 1
    from account a
    where a.user_id = u.id
  ) as is_claimed
from user_session s
join user u on u.id = s.user_id
where s.token_hash = :auth_token_hash
limit 1
;
