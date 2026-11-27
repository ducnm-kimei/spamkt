-- S6-11a / S7-03b, migrations 0072 / 0076: the five campaign kinds of notifications.kind and of
-- user_notification_settings.kinds_disabled; an unknown kind fails. Owner side (spa_migrator); always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); ua uuid := gen_random_uuid(); camp uuid := gen_random_uuid();
 k text; n int;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Staff','staff@spa.vn');
 FOREACH k IN ARRAY ARRAY['campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended'] LOOP
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,k,NULL,camp,k || ':' || camp::text || ':1');
 END LOOP;
 SELECT count(*) INTO n FROM notifications WHERE tenant_id = a AND user_id = ua;
 IF n <> 5 THEN RAISE EXCEPTION 'expected 5 notifications, got %', n; END IF;
 IF EXISTS (SELECT 1 FROM notifications WHERE tenant_id = a AND user_id = ua
  AND (conversation_id IS NOT NULL OR ref_id IS DISTINCT FROM camp)) THEN
  RAISE EXCEPTION 'campaign notification reference differs';
 END IF;
 BEGIN
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,'campaign_other',NULL,camp,'x');
  RAISE EXCEPTION 'expected 23514: unknown notification kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 INSERT INTO user_notification_settings (tenant_id,user_id,kinds_disabled)
  VALUES (a,ua,ARRAY['campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended']);
 FOREACH k IN ARRAY ARRAY['campaign_ending','campaign_ended'] LOOP
  UPDATE user_notification_settings SET kinds_disabled = ARRAY[k] WHERE tenant_id = a AND user_id = ua;
  IF NOT EXISTS (SELECT 1 FROM user_notification_settings WHERE tenant_id = a AND user_id = ua
   AND kinds_disabled = ARRAY[k]) THEN RAISE EXCEPTION 'disabled kind % did not persist', k; END IF;
 END LOOP;
 BEGIN
  UPDATE user_notification_settings SET kinds_disabled = ARRAY['campaign_other']
   WHERE tenant_id = a AND user_id = ua;
  RAISE EXCEPTION 'expected 23514: unknown disabled kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
END
$suite$;
ROLLBACK;
