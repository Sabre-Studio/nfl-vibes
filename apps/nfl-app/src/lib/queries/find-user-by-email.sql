select id
from user
where lower(email) = :email
  and id != :exclude_user_id
limit 1
;
