update player
set invite_token_hash = null
where user_id = :user_id
;
