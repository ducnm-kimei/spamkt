-- S6-09a: campaigns.link_origin (migration 0071): an http(s) origin without path or null, and
-- spa_app may UPDATE it. The regex is read from the catalog CHECK definition, so the cases test the
-- real constraint without building a whole campaign row (and without a temp table: no TEMP grant).
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 def text; pattern text; v text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.campaigns'::regclass
   AND attname = 'link_origin' AND atttypid = 'text'::regtype AND NOT attnotnull AND NOT atthasdef) THEN
  RAISE EXCEPTION 'campaigns.link_origin: missing, or not a nullable text without default';
 END IF;
 SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
  WHERE conrelid = 'public.campaigns'::regclass AND conname = 'campaigns_link_origin_format' AND contype = 'c';
 IF def IS NULL THEN RAISE EXCEPTION 'campaigns_link_origin_format: missing'; END IF;
 IF NOT has_column_privilege('spa_app', 'public.campaigns', 'link_origin', 'UPDATE') THEN
  RAISE EXCEPTION 'spa_app cannot UPDATE campaigns.link_origin';
 END IF;
 IF has_column_privilege('spa_platform', 'public.campaigns', 'link_origin', 'UPDATE')
   OR has_column_privilege('spa_gateway', 'public.campaigns', 'link_origin', 'SELECT') THEN
  RAISE EXCEPTION 'campaigns.link_origin: unexpected grant';
 END IF;

 -- No probe table (spa_migrator has no TEMP): take the regex literal out of the catalog definition,
 -- pin it to the expected pattern, then test values with plain boolean expressions.
 pattern := substring(def FROM $re$~ '(.*)'::text$re$);
 IF pattern IS DISTINCT FROM '^https?://[a-z0-9.-]+(:[0-9]{1,5})?$' THEN
  RAISE EXCEPTION 'campaigns_link_origin_format: unexpected pattern % in %', pattern, def;
 END IF;
 IF position('link_origin IS NULL' IN def) = 0 THEN
  RAISE EXCEPTION 'campaigns_link_origin_format: NULL is not allowed in %', def;
 END IF;
 FOREACH v IN ARRAY ARRAY['http://demo.spa.localhost:8080', 'https://demo.spa-co.shop'] LOOP
  IF NOT (v ~ pattern) THEN RAISE EXCEPTION 'link_origin % was rejected', v; END IF;
 END LOOP;
 FOREACH v IN ARRAY ARRAY['ftp://x', 'https://a/b', 'https://A.example', 'https://a:123456',
   'https://a?x', 'javascript:alert(1)', ''] LOOP
  IF v ~ pattern THEN RAISE EXCEPTION 'link_origin % was accepted', v; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
