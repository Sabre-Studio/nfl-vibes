update account
set
  password = :password::text
, updated_at = :updated_at::int
where user_id = :user_id
  and provider_id = 'credential'
returning id
;
