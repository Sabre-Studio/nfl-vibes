update user
set
  email = :email
, email_verified = 0
, username = :username
, display_username = :display_username
, display_name = :display_name
, updated_at = unixepoch()
where id = :user_id
;
