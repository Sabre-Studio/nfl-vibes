select
  v.id as id
, v.identifier as identifier
, v.value as value
, v.expires_at as expires_at
from verification v
where v.identifier = :identifier
  and v.id is not null
limit 1
;
