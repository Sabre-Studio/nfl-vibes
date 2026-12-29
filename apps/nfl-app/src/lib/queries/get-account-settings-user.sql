select
  id
, display_name
, email
, username
, display_username
, is_admin
from user
where id = :user_id
limit 1
;
