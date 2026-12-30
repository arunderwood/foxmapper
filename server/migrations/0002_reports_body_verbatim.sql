-- `json` keeps the text it was given; `jsonb` parses it and prints its own. The relay promises
-- every device the bytes the author wrote, and bounds a report by its size on arrival. Reprinting
-- breaks both: it can alter a number's spelling and expand it to hundreds of digits.
--
-- Nothing queries inside a body, so the indexing and operators `jsonb` offers go unused.
ALTER TABLE reports ALTER COLUMN body TYPE json USING body::json;
