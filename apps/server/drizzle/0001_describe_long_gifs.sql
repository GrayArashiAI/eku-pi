-- Animations refused because all their frames together were over the decode budget can be described
-- now: one frame within it is enough. The state goes back to what describing has recorded. A WebP
-- stays marked as not converted, and so does one whose conversion failed for another reason.
UPDATE `media_items`
SET
  `analysis_error` = CASE WHEN `mime_type` = 'image/webp' THEN 'webp_convert_failed' ELSE NULL END,
  `describe_status` = CASE
    WHEN `auto_description` IS NOT NULL THEN 'ok'
    WHEN `describe_failed_at` IS NOT NULL THEN 'failed'
    ELSE 'none'
  END
WHERE `describe_status` = 'unsupported'
  AND `width` * `height` * 4 <= 83886080
  AND (
    (`analysis_error` = 'decode_budget' AND `mime_type` IN ('image/gif', 'image/webp'))
    OR (`analysis_error` = 'webp_convert_failed' AND `mime_type` = 'image/webp')
  );
