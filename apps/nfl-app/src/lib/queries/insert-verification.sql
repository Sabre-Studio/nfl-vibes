insert into verification (
  id
, identifier
, value
, expires_at
, created_at
, updated_at
)
values (
  :id
, :identifier
, :value
, :expires_at::int
, :created_at::int
, :updated_at::int
)
;
