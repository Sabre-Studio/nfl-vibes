update user
set
  email = :email::nullable(text)
, email_verified = :email_verified::int
, image = :image::nullable(text)
, display_name = :display_name
, updated_at = :updated_at::int
where id = :user_id
;
