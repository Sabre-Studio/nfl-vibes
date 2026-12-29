select
  provider_id
, account_id
from account
where user_id = :user_id
order by created_at asc, id asc
;
