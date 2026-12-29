update user
set
  username = :username
, display_username = :display_username
, email = coalesce(email, :email::nullable(text))
, updated_at = unixepoch()
where id = :user_id
;
