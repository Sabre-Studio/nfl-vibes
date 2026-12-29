insert into account (
  id
, account_id
, provider_id
, user_id
, password
, created_at
, updated_at
)
values (
  :id
, :account_id
, 'credential'
, :user_id
, :password
, unixepoch()
, unixepoch()
)
;
