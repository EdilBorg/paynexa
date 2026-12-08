-- Remove emola_number from user_settings as it should not be stored permanently
-- The phone number is now provided at stage3 and stored only temporarily in Redis

UPDATE user_settings
SET settings = settings - 'emola_number',
    updated_at = now()
WHERE settings ? 'emola_number';
