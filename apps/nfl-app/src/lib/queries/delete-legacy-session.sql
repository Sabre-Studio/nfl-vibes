delete from user_session
where token_hash = :auth_token_hash
returning id
;
