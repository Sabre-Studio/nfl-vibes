delete from verification
where id = :id
returning id
;
