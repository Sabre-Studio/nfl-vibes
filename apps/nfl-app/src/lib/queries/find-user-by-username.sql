select id
from user
where lower(username) = :username
  and id != :exclude_user_id
limit 1
;
