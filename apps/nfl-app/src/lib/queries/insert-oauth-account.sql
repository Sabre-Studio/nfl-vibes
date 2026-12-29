insert into account (
  id
, account_id
, provider_id
, user_id
, access_token
, refresh_token
, access_token_expires_at
, scope
, created_at
, updated_at
)
values (
  :id
, :account_id
, :provider_id
, :user_id
, :access_token::nullable(text)
, :refresh_token::nullable(text)
, :access_token_expires_at::nullable(int)
, :scope::nullable(text)
, :created_at::int
, :updated_at::int
)
;
