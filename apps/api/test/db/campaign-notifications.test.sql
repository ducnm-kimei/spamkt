-- S6-11a, migration 0072: the three campaign kinds of notifications.kind and of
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
 FOREACH k IN ARRAY ARRAY['campaign_pending_approval','campaign_decided','campaign_auto_paused'] LOOP
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,k,NULL,camp,k || ':' || camp::text || ':1');
 END LOOP;
 SELECT count(*) INTO n FROM notifications WHERE tenant_id = a AND user_id = ua;
 IF n <> 3 THEN RAISE EXCEPTION 'expected 3 notifications, got %', n; END IF;
 BEGIN
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,'campaign_other',NULL,camp,'x');
  RAISE EXCEPTION 'expected 23514: unknown notification kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 INSERT INTO user_notification_settings (tenant_id,user_id,kinds_disabled)
  VALUES (a,ua,ARRAY['campaign_pending_approval','campaign_decided','campaign_auto_paused']);
 BEGIN
  UPDATE user_notification_settings SET kinds_disabled = ARRAY['campaign_other']
   WHERE tenant_id = a AND user_id = ua;
  RAISE EXCEPTION 'expected 23514: unknown disabled kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
END
$suite$;
ROLLBACK;
