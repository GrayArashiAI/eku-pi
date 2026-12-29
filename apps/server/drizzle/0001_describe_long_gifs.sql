-- GIFs refused because all their frames together were over the decode budget can be described
-- now: one frame within it is enough. The state goes back to what describing has recorded.
UPDATE `media_items`
SET
  `analysis_error` = NULL,
  `describe_status` = CASE
    WHEN `auto_description` IS NOT NULL THEN 'ok'
    WHEN `describe_failed_at` IS NOT NULL THEN 'failed'
    ELSE 'none'
  END
WHERE `analysis_error` = 'decode_budget'
  AND `mime_type` = 'image/gif'
  AND `width` * `height` * 4 <= 83886080;
