-- S25-03a (Q-91, erd.md §2.4 / decision 66 and 91; CLAUDE.md invariants 1 and 9; tenant-data and
-- db-migration skills). Hand-written, no drizzle snapshot, only a journal entry.
-- stock_documents.customer_order_id links a 'sale_issue' stock document to the customer order that
-- sold the products (exactly one sale_issue document per order, only a sale_issue carries it); the
-- column is INSERT-only for spa_app. customer_orders gets idempotency_key / request_hash (create
-- idempotency per creating user, same shape as stock_documents 0081), INSERT-only for spa_app.
-- No behaviour change here: S25-03b..e write the document and the key.
-- Safety: nullable columns, no default, no table rewrite; the CHECKs scan each table once inside the
-- single migration transaction and hold on existing rows (no sale_issue document exists, every new
-- column is NULL); partial unique indexes build on mostly-empty predicates (no concurrent index
-- build); the FK follows 0115 (SELECT revoked from spa_migrator around validation because FORCE RLS
-- hides rows from it, every customer_order_id is NULL).
-- Rollback (spa_migrator, one transaction, safe only while no sale_issue document and no
-- idempotency key exists): DROP INDEX stock_documents_sale_order_key, customer_orders_idempotency_key;
-- ALTER TABLE stock_documents DROP CONSTRAINT stock_documents_customer_order_fk, DROP CONSTRAINT
-- stock_documents_sale_order_rule; ALTER TABLE customer_orders DROP CONSTRAINT
-- customer_orders_idempotency_pair, _request_hash_length, _idempotency_key_length; DROP COLUMN
-- stock_documents.customer_order_id, customer_orders.idempotency_key, customer_orders.request_hash
-- (drops their grants).
ALTER TABLE "stock_documents" ADD COLUMN "customer_order_id" uuid;
--> statement-breakpoint
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_sale_order_rule" CHECK (("kind" = 'sale_issue') = ("customer_order_id" IS NOT NULL));
--> statement-breakpoint
REVOKE SELECT ON TABLE "stock_documents" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_customer_order_fk" FOREIGN KEY ("tenant_id", "customer_order_id") REFERENCES "public"."customer_orders" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_documents" TO spa_migrator;
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_documents_sale_order_key" ON "stock_documents" USING btree ("tenant_id", "customer_order_id") WHERE "kind" = 'sale_issue';
--> statement-breakpoint
GRANT INSERT ("customer_order_id") ON TABLE "stock_documents" TO spa_app;
--> statement-breakpoint
ALTER TABLE "customer_orders" ADD COLUMN "idempotency_key" text, ADD COLUMN "request_hash" text;
--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_idempotency_key_length" CHECK ("idempotency_key" IS NULL OR char_length("idempotency_key") BETWEEN 1 AND 100);
--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_request_hash_length" CHECK ("request_hash" IS NULL OR char_length("request_hash") BETWEEN 1 AND 100);
--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_idempotency_pair" CHECK (("idempotency_key" IS NULL) = ("request_hash" IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_orders_idempotency_key" ON "customer_orders" USING btree ("tenant_id", "created_by", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("idempotency_key", "request_hash") ON TABLE "customer_orders" TO spa_app;
