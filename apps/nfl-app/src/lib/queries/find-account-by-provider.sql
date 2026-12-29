select
  id
, user_id
from account
where provider_id = :provider_id
  and account_id = :account_id
limit 1
;
