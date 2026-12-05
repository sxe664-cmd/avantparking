-- Run manually in the Supabase SQL editor after deploying the app.
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
-- PLACEHOLDER STEP 1: replace SITE_URL below with the deployed HTTPS origin.
-- PLACEHOLDER STEP 2: create a Vault secret named parking_cron_secret whose
-- value exactly matches the deployment's CRON_SECRET (use the Vault UI).
-- Secrets are read at execution time; never paste their values into this file.
DO $$ DECLARE job bigint;
BEGIN
 FOR job IN SELECT jobid FROM cron.job WHERE jobname='parking-every-minute' LOOP
  PERFORM cron.unschedule(job);
 END LOOP;
END $$;
SELECT cron.schedule('parking-every-minute','* * * * *',$job$
 SELECT net.http_post(
  url := 'SITE_URL/api/cron',
  headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' ||
   (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='parking_cron_secret')),
  body := '{}'::jsonb,
  timeout_milliseconds := 60000
 );
$job$);
