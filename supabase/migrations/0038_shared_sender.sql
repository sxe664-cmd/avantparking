ALTER TABLE settings ADD COLUMN reply_to text;

UPDATE settings s SET reply_to=coalesce(m.reply_to,m.address)
FROM mail_account m WHERE m.property_id=s.property_id;
