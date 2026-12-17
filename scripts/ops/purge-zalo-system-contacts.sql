-- Removes the Zalo system account (globalId below) as customer/conversation in every tenant.
-- Superuser, ONE transaction, only after the block (PR #2187) is deployed (else the friend sweep re-creates it).
BEGIN;
CREATE TEMP TABLE t_cust ON COMMIT DROP AS
  SELECT DISTINCT tenant_id, customer_id FROM (
    SELECT tenant_id, customer_id FROM customer_global_ids WHERE global_id = 'SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80'
    UNION SELECT tenant_id, customer_id FROM channel_contacts
      WHERE global_id = 'SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80' AND customer_id IS NOT NULL) s;
CREATE TEMP TABLE t_conv ON COMMIT DROP AS
  SELECT v.tenant_id, v.id FROM conversations v JOIN t_cust c ON c.tenant_id = v.tenant_id AND c.customer_id = v.customer_id;
SELECT 'before' k, (SELECT count(*) FROM t_cust) customers, (SELECT count(*) FROM t_conv) conversations;DELETE FROM notifications n USING t_conv c WHERE n.tenant_id=c.tenant_id AND n.conversation_id=c.id;
DELETE FROM conversation_reads r USING t_conv c WHERE r.tenant_id=c.tenant_id AND r.conversation_id=c.id;
DELETE FROM attachments a USING messages m, t_conv c WHERE a.tenant_id=m.tenant_id AND a.message_id=m.id AND m.tenant_id=c.tenant_id AND m.conversation_id=c.id;
DELETE FROM message_keys k USING t_conv c WHERE k.tenant_id=c.tenant_id AND k.conversation_id=c.id;
DELETE FROM message_keys k USING messages m, t_conv c WHERE k.tenant_id=m.tenant_id AND k.message_id=m.id AND m.tenant_id=c.tenant_id AND m.conversation_id=c.id;
DELETE FROM messages m USING t_conv c WHERE m.tenant_id=c.tenant_id AND m.conversation_id=c.id;
DELETE FROM campaign_recipients r USING t_cust c WHERE r.tenant_id=c.tenant_id AND r.customer_id=c.customer_id;
DELETE FROM conversations v USING t_conv c WHERE v.tenant_id=c.tenant_id AND v.id=c.id;
DELETE FROM channel_contacts x USING t_cust c WHERE x.tenant_id=c.tenant_id AND x.customer_id=c.customer_id;
ALTER TABLE customer_identities DISABLE TRIGGER delete_guard;
DELETE FROM customer_identities i USING t_cust c WHERE i.tenant_id=c.tenant_id AND i.customer_id=c.customer_id;
ALTER TABLE customer_identities ENABLE TRIGGER delete_guard;
DELETE FROM customer_global_ids g USING t_cust c WHERE g.tenant_id=c.tenant_id AND g.customer_id=c.customer_id;
DELETE FROM customers u USING t_cust c WHERE u.tenant_id=c.tenant_id AND u.id=c.customer_id;
SELECT 'left customers', count(*) FROM customers WHERE display_name='Zalo';
SELECT 'orphans', (SELECT count(*) FROM messages WHERE conversation_id IN (SELECT id FROM t_conv)) msgs, (SELECT count(*) FROM customer_identities WHERE customer_id IN (SELECT customer_id FROM t_cust)) ids;
