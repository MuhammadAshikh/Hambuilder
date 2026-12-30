import { describe, expect, it } from "vitest";
import {
	findBackendIntegrationProblems,
	findCssAnimationProblems,
	findMissingJsxPropProblems,
	findMissingReactNamespaceProblems,
	findNestedShellProblems,
	findSqlMigrationProblems,
	formatMigrationSchemasSummary,
} from "../src/ai/code-validation";
import { type RequirementsRecord, validateArchitecturePlanConsistency } from "../src/ai/planner";

type TableFixture = {
	name: string;
	category: string;
	columns: string[];
	conflictColumns?: string[];
	relations?: string[];
	sqlDdl: string;
};

// 100 real-world application table archetypes across 10 domains (10 each).
const HUNDRED_TABLES: TableFixture[] = [
	// 1. Identity, Profiles & Teams (1-10)
	{
		name: "user_profiles",
		category: "identity",
		columns: ["user_id TEXT PRIMARY KEY NOT NULL", "display_name TEXT NOT NULL", "bio TEXT DEFAULT ''"],
		conflictColumns: ["user_id: string (PK)", "avatar_url TEXT"],
		relations: ["user_id -> users.id"],
		sqlDdl: "CREATE TABLE user_profiles (user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id), display_name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '');",
	},
	{
		name: "organizations",
		category: "identity",
		columns: ["id TEXT PRIMARY KEY", "slug TEXT UNIQUE NOT NULL", "name TEXT NOT NULL"],
		conflictColumns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "name TEXT"],
		sqlDdl: "CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL);",
	},
	{
		name: "organization_members",
		category: "identity",
		columns: ["org_id TEXT NOT NULL", "user_id TEXT NOT NULL", "role TEXT NOT NULL", "PRIMARY KEY (org_id, user_id)"],
		sqlDdl: "CREATE TABLE organization_members (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (org_id, user_id));",
	},
	{
		name: "invitations",
		category: "identity",
		columns: ["id TEXT PRIMARY KEY", "org_id TEXT NOT NULL", "email TEXT NOT NULL", "token_hash TEXT UNIQUE"],
		sqlDdl: "CREATE TABLE invitations (id TEXT PRIMARY KEY NOT NULL, org_id TEXT NOT NULL, email TEXT NOT NULL, token_hash TEXT UNIQUE);",
	},
	{
		name: "roles",
		category: "identity",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "name TEXT NOT NULL UNIQUE"],
		sqlDdl: "CREATE TABLE roles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);",
	},
	{
		name: "permissions",
		category: "identity",
		columns: ["code TEXT PRIMARY KEY NOT NULL", "description TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE permissions (code TEXT PRIMARY KEY NOT NULL, description TEXT NOT NULL);",
	},
	{
		name: "role_permissions",
		category: "identity",
		columns: ["role_id INTEGER NOT NULL", "permission_code TEXT NOT NULL", "PRIMARY KEY (role_id, permission_code)"],
		conflictColumns: ["id TEXT PRIMARY KEY", "role_id INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE role_permissions (role_id INTEGER NOT NULL, permission_code TEXT NOT NULL, PRIMARY KEY (role_id, permission_code));",
	},
	{
		name: "user_preferences",
		category: "identity",
		columns: ["user_id TEXT PRIMARY KEY", "theme TEXT DEFAULT 'dark'", "locale TEXT DEFAULT 'en'"],
		sqlDdl: "CREATE TABLE user_preferences (user_id TEXT PRIMARY KEY NOT NULL, theme TEXT NOT NULL DEFAULT 'dark', locale TEXT NOT NULL DEFAULT 'en');",
	},
	{
		name: "api_keys",
		category: "identity",
		columns: ["id TEXT PRIMARY KEY", "user_id TEXT NOT NULL", "key_prefix TEXT NOT NULL", "key_hash TEXT NOT NULL UNIQUE"],
		sqlDdl: "CREATE TABLE api_keys (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE);",
	},
	{
		name: "oauth_connections",
		category: "identity",
		columns: ["provider TEXT NOT NULL", "provider_account_id TEXT NOT NULL", "user_id TEXT NOT NULL", "PRIMARY KEY (provider, provider_account_id)"],
		sqlDdl: "CREATE TABLE oauth_connections (provider TEXT NOT NULL, provider_account_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (provider, provider_account_id));",
	},

	// 2. Realtime Messaging & Social (11-20)
	{
		name: "conversations",
		category: "messaging",
		columns: ["id TEXT PRIMARY KEY", "title TEXT", "last_message_at TEXT"],
		conflictColumns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "conversation_id TEXT PRIMARY KEY", "title TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL DEFAULT '', last_message_at TEXT);",
	},
	{
		name: "conversation_participants",
		category: "messaging",
		columns: ["conversation_id TEXT NOT NULL", "participant_key TEXT NOT NULL", "joined_at TEXT NOT NULL", "PRIMARY KEY (conversation_id, participant_key)"],
		conflictColumns: ["id TEXT PRIMARY KEY", "conversation_id TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE conversation_participants (conversation_id TEXT NOT NULL, participant_key TEXT NOT NULL, joined_at TEXT NOT NULL, PRIMARY KEY (conversation_id, participant_key));",
	},
	{
		name: "messages",
		category: "messaging",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "conversation_id TEXT NOT NULL", "sender_name TEXT NOT NULL", "body TEXT NOT NULL", "created_at TEXT NOT NULL"],
		conflictColumns: ["id TEXT PRIMARY KEY", "message_id TEXT PRIMARY KEY", "body TEXT"],
		sqlDdl: "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);",
	},
	{
		name: "message_reactions",
		category: "messaging",
		columns: ["message_id INTEGER NOT NULL", "actor_key TEXT NOT NULL", "emoji TEXT NOT NULL", "PRIMARY KEY (message_id, actor_key, emoji)"],
		sqlDdl: "CREATE TABLE message_reactions (message_id INTEGER NOT NULL, actor_key TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY (message_id, actor_key, emoji));",
	},
	{
		name: "message_read_receipts",
		category: "messaging",
		columns: ["conversation_id TEXT NOT NULL", "actor_key TEXT NOT NULL", "last_read_message_id INTEGER NOT NULL", "PRIMARY KEY (conversation_id, actor_key)"],
		sqlDdl: "CREATE TABLE message_read_receipts (conversation_id TEXT NOT NULL, actor_key TEXT NOT NULL, last_read_message_id INTEGER NOT NULL, PRIMARY KEY (conversation_id, actor_key));",
	},
	{
		name: "typing_indicators",
		category: "messaging",
		columns: ["conversation_id TEXT NOT NULL", "actor_key TEXT NOT NULL", "expires_at INTEGER NOT NULL", "PRIMARY KEY (conversation_id, actor_key)"],
		sqlDdl: "CREATE TABLE typing_indicators (conversation_id TEXT NOT NULL, actor_key TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (conversation_id, actor_key));",
	},
	{
		name: "channels",
		category: "messaging",
		columns: ["id TEXT PRIMARY KEY", "slug TEXT NOT NULL UNIQUE", "is_private INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE channels (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, is_private INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "channel_subscriptions",
		category: "messaging",
		columns: ["channel_id TEXT NOT NULL", "user_id TEXT NOT NULL", "muted INTEGER NOT NULL DEFAULT 0", "PRIMARY KEY (channel_id, user_id)"],
		sqlDdl: "CREATE TABLE channel_subscriptions (channel_id TEXT NOT NULL, user_id TEXT NOT NULL, muted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (channel_id, user_id));",
	},
	{
		name: "user_blocks",
		category: "messaging",
		columns: ["blocker_id TEXT NOT NULL", "blocked_id TEXT NOT NULL", "created_at TEXT NOT NULL", "PRIMARY KEY (blocker_id, blocked_id)"],
		sqlDdl: "CREATE TABLE user_blocks (blocker_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, blocked_id));",
	},
	{
		name: "friend_requests",
		category: "messaging",
		columns: ["id TEXT PRIMARY KEY", "from_user_id TEXT NOT NULL", "to_user_id TEXT NOT NULL", "status TEXT NOT NULL DEFAULT 'pending'"],
		sqlDdl: "CREATE TABLE friend_requests (id TEXT PRIMARY KEY NOT NULL, from_user_id TEXT NOT NULL, to_user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending');",
	},

	// 3. Fintech, Wallet, Ledger & Accounting (21-30)
	{
		name: "wallets",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "user_id TEXT NOT NULL", "currency TEXT NOT NULL DEFAULT 'AED'", "balance_fils INTEGER NOT NULL DEFAULT 0"],
		conflictColumns: ["id: string (PK)", "balance_fils INTEGER CHECK (balance_fils >= 0)"],
		sqlDdl: "CREATE TABLE wallets (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'AED', balance_fils INTEGER NOT NULL DEFAULT 0 CHECK (balance_fils >= 0));",
	},
	{
		name: "ledger_entries",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "wallet_id TEXT NOT NULL", "entry_type TEXT NOT NULL", "amount_fils INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE ledger_entries (id TEXT PRIMARY KEY NOT NULL, wallet_id TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('credit', 'debit')), amount_fils INTEGER NOT NULL);",
	},
	{
		name: "transfers",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "from_wallet_id TEXT NOT NULL", "to_wallet_id TEXT NOT NULL", "amount_fils INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE transfers (id TEXT PRIMARY KEY NOT NULL, from_wallet_id TEXT NOT NULL, to_wallet_id TEXT NOT NULL, amount_fils INTEGER NOT NULL);",
	},
	{
		name: "payment_intents",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "amount_minor INTEGER NOT NULL", "status TEXT NOT NULL DEFAULT 'requires_confirmation'"],
		sqlDdl: "CREATE TABLE payment_intents (id TEXT PRIMARY KEY NOT NULL, amount_minor INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'requires_confirmation');",
	},
	{
		name: "payouts",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "wallet_id TEXT NOT NULL", "amount_minor INTEGER NOT NULL", "state TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE payouts (id TEXT PRIMARY KEY NOT NULL, wallet_id TEXT NOT NULL, amount_minor INTEGER NOT NULL, state TEXT NOT NULL);",
	},
	{
		name: "refunds",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "payment_intent_id TEXT NOT NULL", "amount_minor INTEGER NOT NULL", "reason TEXT"],
		sqlDdl: "CREATE TABLE refunds (id TEXT PRIMARY KEY NOT NULL, payment_intent_id TEXT NOT NULL, amount_minor INTEGER NOT NULL, reason TEXT);",
	},
	{
		name: "fee_schedules",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "operation TEXT NOT NULL UNIQUE", "flat_minor INTEGER NOT NULL DEFAULT 0", "bps INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE fee_schedules (id TEXT PRIMARY KEY NOT NULL, operation TEXT NOT NULL UNIQUE, flat_minor INTEGER NOT NULL DEFAULT 0, bps INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "settlement_batches",
		category: "fintech",
		columns: ["id TEXT PRIMARY KEY", "batch_date TEXT NOT NULL", "total_minor INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE settlement_batches (id TEXT PRIMARY KEY NOT NULL, batch_date TEXT NOT NULL, total_minor INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "tax_rates",
		category: "fintech",
		columns: ["code TEXT PRIMARY KEY", "country TEXT NOT NULL", "rate_bps INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE tax_rates (code TEXT PRIMARY KEY NOT NULL, country TEXT NOT NULL, rate_bps INTEGER NOT NULL);",
	},
	{
		name: "currency_exchange_rates",
		category: "fintech",
		columns: ["base_currency TEXT NOT NULL", "quote_currency TEXT NOT NULL", "rate REAL NOT NULL", "PRIMARY KEY (base_currency, quote_currency)"],
		sqlDdl: "CREATE TABLE currency_exchange_rates (base_currency TEXT NOT NULL, quote_currency TEXT NOT NULL, rate REAL NOT NULL, PRIMARY KEY (base_currency, quote_currency));",
	},

	// 4. E-Commerce, Catalog & Inventory (31-40)
	{
		name: "products",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "sku TEXT UNIQUE NOT NULL", "title TEXT NOT NULL", "price_cents INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE products (id TEXT PRIMARY KEY NOT NULL, sku TEXT UNIQUE NOT NULL, title TEXT NOT NULL, price_cents INTEGER NOT NULL);",
	},
	{
		name: "product_variants",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "product_id TEXT NOT NULL", "option_label TEXT NOT NULL", "stock_qty INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE product_variants (id TEXT PRIMARY KEY NOT NULL, product_id TEXT NOT NULL, option_label TEXT NOT NULL, stock_qty INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "categories",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "parent_id TEXT", "slug TEXT NOT NULL UNIQUE", "name TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE categories (id TEXT PRIMARY KEY NOT NULL, parent_id TEXT REFERENCES categories(id), slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL);",
	},
	{
		name: "category_closure",
		category: "ecommerce",
		columns: ["ancestor_id TEXT NOT NULL", "descendant_id TEXT NOT NULL", "depth INTEGER NOT NULL DEFAULT 0", "PRIMARY KEY (ancestor_id, descendant_id)"],
		sqlDdl: "CREATE TABLE category_closure (ancestor_id TEXT NOT NULL, descendant_id TEXT NOT NULL, depth INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ancestor_id, descendant_id));",
	},
	{
		name: "warehouses",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "code TEXT NOT NULL UNIQUE", "city TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE warehouses (id TEXT PRIMARY KEY NOT NULL, code TEXT NOT NULL UNIQUE, city TEXT NOT NULL);",
	},
	{
		name: "inventory_levels",
		category: "ecommerce",
		columns: ["warehouse_id TEXT NOT NULL", "variant_id TEXT NOT NULL", "available INTEGER NOT NULL DEFAULT 0", "PRIMARY KEY (warehouse_id, variant_id)"],
		sqlDdl: "CREATE TABLE inventory_levels (warehouse_id TEXT NOT NULL, variant_id TEXT NOT NULL, available INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (warehouse_id, variant_id));",
	},
	{
		name: "carts",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "session_token TEXT UNIQUE", "updated_at TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE carts (id TEXT PRIMARY KEY NOT NULL, session_token TEXT UNIQUE, updated_at TEXT NOT NULL);",
	},
	{
		name: "cart_items",
		category: "ecommerce",
		columns: ["cart_id TEXT NOT NULL", "variant_id TEXT NOT NULL", "qty INTEGER NOT NULL DEFAULT 1", "PRIMARY KEY (cart_id, variant_id)"],
		sqlDdl: "CREATE TABLE cart_items (cart_id TEXT NOT NULL, variant_id TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (cart_id, variant_id));",
	},
	{
		name: "customer_orders",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "order_number TEXT UNIQUE NOT NULL", "total_cents INTEGER NOT NULL", "status TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE customer_orders (id TEXT PRIMARY KEY NOT NULL, order_number TEXT UNIQUE NOT NULL, total_cents INTEGER NOT NULL, status TEXT NOT NULL);",
	},
	{
		name: "order_line_items",
		category: "ecommerce",
		columns: ["id TEXT PRIMARY KEY", "order_id TEXT NOT NULL", "variant_id TEXT NOT NULL", "unit_price_cents INTEGER NOT NULL", "qty INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE order_line_items (id TEXT PRIMARY KEY NOT NULL, order_id TEXT NOT NULL, variant_id TEXT NOT NULL, unit_price_cents INTEGER NOT NULL, qty INTEGER NOT NULL);",
	},

	// 5. Subscriptions, Billing & SaaS (41-50)
	{
		name: "plans",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "code TEXT NOT NULL UNIQUE", "monthly_cents INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE plans (id TEXT PRIMARY KEY NOT NULL, code TEXT NOT NULL UNIQUE, monthly_cents INTEGER NOT NULL);",
	},
	{
		name: "subscriptions",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "org_id TEXT NOT NULL", "plan_id TEXT NOT NULL", "status TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE subscriptions (id TEXT PRIMARY KEY NOT NULL, org_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL);",
	},
	{
		name: "invoices",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "subscription_id TEXT NOT NULL", "amount_due_cents INTEGER NOT NULL", "paid INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE invoices (id TEXT PRIMARY KEY NOT NULL, subscription_id TEXT NOT NULL, amount_due_cents INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "invoice_items",
		category: "billing",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "invoice_id TEXT NOT NULL", "description TEXT NOT NULL", "amount_cents INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE invoice_items (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id TEXT NOT NULL, description TEXT NOT NULL, amount_cents INTEGER NOT NULL);",
	},
	{
		name: "usage_records",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "subscription_id TEXT NOT NULL", "metric TEXT NOT NULL", "quantity INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE usage_records (id TEXT PRIMARY KEY NOT NULL, subscription_id TEXT NOT NULL, metric TEXT NOT NULL, quantity INTEGER NOT NULL);",
	},
	{
		name: "coupons",
		category: "billing",
		columns: ["code TEXT PRIMARY KEY", "percent_off INTEGER NOT NULL", "max_redemptions INTEGER"],
		sqlDdl: "CREATE TABLE coupons (code TEXT PRIMARY KEY NOT NULL, percent_off INTEGER NOT NULL, max_redemptions INTEGER);",
	},
	{
		name: "coupon_redemptions",
		category: "billing",
		columns: ["coupon_code TEXT NOT NULL", "org_id TEXT NOT NULL", "redeemed_at TEXT NOT NULL", "PRIMARY KEY (coupon_code, org_id)"],
		sqlDdl: "CREATE TABLE coupon_redemptions (coupon_code TEXT NOT NULL, org_id TEXT NOT NULL, redeemed_at TEXT NOT NULL, PRIMARY KEY (coupon_code, org_id));",
	},
	{
		name: "payment_methods",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "org_id TEXT NOT NULL", "brand TEXT NOT NULL", "last4 TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE payment_methods (id TEXT PRIMARY KEY NOT NULL, org_id TEXT NOT NULL, brand TEXT NOT NULL, last4 TEXT NOT NULL);",
	},
	{
		name: "dunning_events",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "invoice_id TEXT NOT NULL", "attempt_num INTEGER NOT NULL", "next_retry_at TEXT"],
		sqlDdl: "CREATE TABLE dunning_events (id TEXT PRIMARY KEY NOT NULL, invoice_id TEXT NOT NULL, attempt_num INTEGER NOT NULL, next_retry_at TEXT);",
	},
	{
		name: "credit_notes",
		category: "billing",
		columns: ["id TEXT PRIMARY KEY", "invoice_id TEXT NOT NULL", "amount_cents INTEGER NOT NULL", "reason TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE credit_notes (id TEXT PRIMARY KEY NOT NULL, invoice_id TEXT NOT NULL, amount_cents INTEGER NOT NULL, reason TEXT NOT NULL);",
	},

	// 6. Project Management, CRM & Workflows (51-60)
	{
		name: "workspaces",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "name TEXT NOT NULL", "owner_id TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE workspaces (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, owner_id TEXT NOT NULL);",
	},
	{
		name: "projects",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "workspace_id TEXT NOT NULL", "name TEXT NOT NULL", "archived INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "kanban_columns",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "project_id TEXT NOT NULL", "title TEXT NOT NULL", "position REAL NOT NULL"],
		sqlDdl: "CREATE TABLE kanban_columns (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, title TEXT NOT NULL, position REAL NOT NULL);",
	},
	{
		name: "tasks",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "column_id TEXT NOT NULL", "title TEXT NOT NULL", "priority INTEGER NOT NULL DEFAULT 2"],
		sqlDdl: "CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, column_id TEXT NOT NULL, title TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 2);",
	},
	{
		name: "task_dependencies",
		category: "pm",
		columns: ["blocker_task_id TEXT NOT NULL", "blocked_task_id TEXT NOT NULL", "PRIMARY KEY (blocker_task_id, blocked_task_id)"],
		sqlDdl: "CREATE TABLE task_dependencies (blocker_task_id TEXT NOT NULL, blocked_task_id TEXT NOT NULL, PRIMARY KEY (blocker_task_id, blocked_task_id));",
	},
	{
		name: "subtasks",
		category: "pm",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "task_id TEXT NOT NULL", "label TEXT NOT NULL", "done INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE subtasks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, label TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "sprints",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "project_id TEXT NOT NULL", "name TEXT NOT NULL", "starts_on TEXT NOT NULL", "ends_on TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE sprints (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL, starts_on TEXT NOT NULL, ends_on TEXT NOT NULL);",
	},
	{
		name: "crm_contacts",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "email TEXT UNIQUE", "full_name TEXT NOT NULL", "company TEXT"],
		sqlDdl: "CREATE TABLE crm_contacts (id TEXT PRIMARY KEY NOT NULL, email TEXT UNIQUE, full_name TEXT NOT NULL, company TEXT);",
	},
	{
		name: "crm_deals",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "contact_id TEXT NOT NULL", "stage TEXT NOT NULL", "value_cents INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE crm_deals (id TEXT PRIMARY KEY NOT NULL, contact_id TEXT NOT NULL, stage TEXT NOT NULL, value_cents INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "approval_steps",
		category: "pm",
		columns: ["id TEXT PRIMARY KEY", "entity_type TEXT NOT NULL", "entity_id TEXT NOT NULL", "step_order INTEGER NOT NULL", "decision TEXT"],
		sqlDdl: "CREATE TABLE approval_steps (id TEXT PRIMARY KEY NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, step_order INTEGER NOT NULL, decision TEXT);",
	},

	// 7. Scheduling, Bookings & Events (61-70)
	{
		name: "venues",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "name TEXT NOT NULL", "timezone TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE venues (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, timezone TEXT NOT NULL);",
	},
	{
		name: "resources",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "venue_id TEXT NOT NULL", "kind TEXT NOT NULL", "capacity INTEGER NOT NULL DEFAULT 1"],
		sqlDdl: "CREATE TABLE resources (id TEXT PRIMARY KEY NOT NULL, venue_id TEXT NOT NULL, kind TEXT NOT NULL, capacity INTEGER NOT NULL DEFAULT 1);",
	},
	{
		name: "availability_windows",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "resource_id TEXT NOT NULL", "weekday INTEGER NOT NULL", "start_min INTEGER NOT NULL", "end_min INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE availability_windows (id TEXT PRIMARY KEY NOT NULL, resource_id TEXT NOT NULL, weekday INTEGER NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL);",
	},
	{
		name: "recurring_schedules",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "rrule TEXT NOT NULL", "dtstart TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE recurring_schedules (id TEXT PRIMARY KEY NOT NULL, rrule TEXT NOT NULL, dtstart TEXT NOT NULL);",
	},
	{
		name: "bookings",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "resource_id TEXT NOT NULL", "starts_at TEXT NOT NULL", "ends_at TEXT NOT NULL", "status TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE bookings (id TEXT PRIMARY KEY NOT NULL, resource_id TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, status TEXT NOT NULL);",
	},
	{
		name: "booking_attendees",
		category: "scheduling",
		columns: ["booking_id TEXT NOT NULL", "email TEXT NOT NULL", "rsvp_status TEXT NOT NULL", "PRIMARY KEY (booking_id, email)"],
		sqlDdl: "CREATE TABLE booking_attendees (booking_id TEXT NOT NULL, email TEXT NOT NULL, rsvp_status TEXT NOT NULL, PRIMARY KEY (booking_id, email));",
	},
	{
		name: "waitlist_entries",
		category: "scheduling",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "resource_id TEXT NOT NULL", "email TEXT NOT NULL", "created_at TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE waitlist_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, resource_id TEXT NOT NULL, email TEXT NOT NULL, created_at TEXT NOT NULL);",
	},
	{
		name: "appointments",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "client_name TEXT NOT NULL", "scheduled_at TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE appointments (id TEXT PRIMARY KEY NOT NULL, client_name TEXT NOT NULL, scheduled_at TEXT NOT NULL);",
	},
	{
		name: "calendar_blocks",
		category: "scheduling",
		columns: ["id TEXT PRIMARY KEY", "resource_id TEXT NOT NULL", "starts_at TEXT NOT NULL", "ends_at TEXT NOT NULL", "reason TEXT"],
		sqlDdl: "CREATE TABLE calendar_blocks (id TEXT PRIMARY KEY NOT NULL, resource_id TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, reason TEXT);",
	},
	{
		name: "holidays",
		category: "scheduling",
		columns: ["holiday_date TEXT NOT NULL", "region TEXT NOT NULL", "label TEXT NOT NULL", "PRIMARY KEY (holiday_date, region)"],
		sqlDdl: "CREATE TABLE holidays (holiday_date TEXT NOT NULL, region TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (holiday_date, region));",
	},

	// 8. Content, CMS, Docs & Media (71-80)
	{
		name: "articles",
		category: "cms",
		columns: ["id TEXT PRIMARY KEY", "slug TEXT UNIQUE NOT NULL", "title TEXT NOT NULL", "published_at TEXT"],
		sqlDdl: "CREATE TABLE articles (id TEXT PRIMARY KEY NOT NULL, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, published_at TEXT);",
	},
	{
		name: "article_revisions",
		category: "cms",
		columns: ["article_id TEXT NOT NULL", "version_num INTEGER NOT NULL", "markdown TEXT NOT NULL", "PRIMARY KEY (article_id, version_num)"],
		sqlDdl: "CREATE TABLE article_revisions (article_id TEXT NOT NULL, version_num INTEGER NOT NULL, markdown TEXT NOT NULL, PRIMARY KEY (article_id, version_num));",
	},
	{
		name: "tags",
		category: "cms",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "slug TEXT UNIQUE NOT NULL", "label TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, label TEXT NOT NULL);",
	},
	{
		name: "article_tags",
		category: "cms",
		columns: ["article_id TEXT NOT NULL", "tag_id INTEGER NOT NULL", "PRIMARY KEY (article_id, tag_id)"],
		sqlDdl: "CREATE TABLE article_tags (article_id TEXT NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY (article_id, tag_id));",
	},
	{
		name: "comments",
		category: "cms",
		columns: ["id TEXT PRIMARY KEY", "target_type TEXT NOT NULL", "target_id TEXT NOT NULL", "parent_id TEXT", "body TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE comments (id TEXT PRIMARY KEY NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, parent_id TEXT, body TEXT NOT NULL);",
	},
	{
		name: "media_assets",
		category: "cms",
		columns: ["id TEXT PRIMARY KEY", "r2_key TEXT NOT NULL", "mime_type TEXT NOT NULL", "size_bytes INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE media_assets (id TEXT PRIMARY KEY NOT NULL, r2_key TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL);",
	},
	{
		name: "collections",
		category: "cms",
		columns: ["id TEXT PRIMARY KEY", "name TEXT NOT NULL", "slug TEXT NOT NULL UNIQUE"],
		sqlDdl: "CREATE TABLE collections (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE);",
	},
	{
		name: "collection_items",
		category: "cms",
		columns: ["collection_id TEXT NOT NULL", "article_id TEXT NOT NULL", "sort_order INTEGER NOT NULL DEFAULT 0", "PRIMARY KEY (collection_id, article_id)"],
		sqlDdl: "CREATE TABLE collection_items (collection_id TEXT NOT NULL, article_id TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (collection_id, article_id));",
	},
	{
		name: "redirects",
		category: "cms",
		columns: ["from_path TEXT PRIMARY KEY", "to_path TEXT NOT NULL", "status_code INTEGER NOT NULL DEFAULT 301"],
		sqlDdl: "CREATE TABLE redirects (from_path TEXT PRIMARY KEY NOT NULL, to_path TEXT NOT NULL, status_code INTEGER NOT NULL DEFAULT 301);",
	},
	{
		name: "localized_strings",
		category: "cms",
		columns: ["locale TEXT NOT NULL", "translation_key TEXT NOT NULL", "value TEXT NOT NULL", "PRIMARY KEY (locale, translation_key)"],
		sqlDdl: "CREATE TABLE localized_strings (locale TEXT NOT NULL, translation_key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (locale, translation_key));",
	},

	// 9. Compliance, Security, Audit & Ops (81-90)
	{
		name: "kyc_verifications",
		category: "compliance",
		columns: ["id TEXT PRIMARY KEY", "user_id TEXT NOT NULL", "tier INTEGER NOT NULL DEFAULT 1", "status TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE kyc_verifications (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, tier INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL);",
	},
	{
		name: "audit_logs",
		category: "compliance",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "actor_id TEXT", "action TEXT NOT NULL", "entry_hash TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT, action TEXT NOT NULL, entry_hash TEXT NOT NULL);",
	},
	{
		name: "security_events",
		category: "compliance",
		columns: ["id TEXT PRIMARY KEY", "severity TEXT NOT NULL", "event_type TEXT NOT NULL", "ip_hash TEXT"],
		sqlDdl: "CREATE TABLE security_events (id TEXT PRIMARY KEY NOT NULL, severity TEXT NOT NULL, event_type TEXT NOT NULL, ip_hash TEXT);",
	},
	{
		name: "consent_records",
		category: "compliance",
		columns: ["id TEXT PRIMARY KEY", "user_id TEXT NOT NULL", "policy_version TEXT NOT NULL", "granted INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE consent_records (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, policy_version TEXT NOT NULL, granted INTEGER NOT NULL);",
	},
	{
		name: "data_export_jobs",
		category: "compliance",
		columns: ["id TEXT PRIMARY KEY", "user_id TEXT NOT NULL", "status TEXT NOT NULL", "artifact_key TEXT"],
		sqlDdl: "CREATE TABLE data_export_jobs (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL, artifact_key TEXT);",
	},
	{
		name: "feature_flags",
		category: "compliance",
		columns: ["flag_key TEXT PRIMARY KEY", "enabled INTEGER NOT NULL DEFAULT 0", "rollout_pct INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE feature_flags (flag_key TEXT PRIMARY KEY NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, rollout_pct INTEGER NOT NULL DEFAULT 0);",
	},
	{
		name: "system_settings",
		category: "compliance",
		columns: ["setting_key TEXT PRIMARY KEY", "setting_value TEXT NOT NULL", "updated_at TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE system_settings (setting_key TEXT PRIMARY KEY NOT NULL, setting_value TEXT NOT NULL, updated_at TEXT NOT NULL);",
	},
	{
		name: "idempotency_keys",
		category: "compliance",
		columns: ["idem_key TEXT PRIMARY KEY", "request_hash TEXT NOT NULL", "response_json TEXT", "expires_at TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE idempotency_keys (idem_key TEXT PRIMARY KEY NOT NULL, request_hash TEXT NOT NULL, response_json TEXT, expires_at TEXT NOT NULL);",
	},
	{
		name: "webhook_endpoints",
		category: "compliance",
		columns: ["id TEXT PRIMARY KEY", "url TEXT NOT NULL", "secret_ref TEXT NOT NULL", "active INTEGER NOT NULL DEFAULT 1"],
		sqlDdl: "CREATE TABLE webhook_endpoints (id TEXT PRIMARY KEY NOT NULL, url TEXT NOT NULL, secret_ref TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);",
	},
	{
		name: "webhook_deliveries",
		category: "compliance",
		columns: ["id TEXT PRIMARY KEY", "endpoint_id TEXT NOT NULL", "http_status INTEGER", "attempt_count INTEGER NOT NULL DEFAULT 0"],
		sqlDdl: "CREATE TABLE webhook_deliveries (id TEXT PRIMARY KEY NOT NULL, endpoint_id TEXT NOT NULL, http_status INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0);",
	},

	// 10. Queues, Notifications, Telemetry & Search (91-100)
	{
		name: "notifications",
		category: "ops",
		columns: ["id TEXT PRIMARY KEY", "user_id TEXT NOT NULL", "kind TEXT NOT NULL", "read_at TEXT"],
		sqlDdl: "CREATE TABLE notifications (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, read_at TEXT);",
	},
	{
		name: "notification_preferences",
		category: "ops",
		columns: ["user_id TEXT NOT NULL", "channel TEXT NOT NULL", "enabled INTEGER NOT NULL DEFAULT 1", "PRIMARY KEY (user_id, channel)"],
		sqlDdl: "CREATE TABLE notification_preferences (user_id TEXT NOT NULL, channel TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, channel));",
	},
	{
		name: "email_templates",
		category: "ops",
		columns: ["slug TEXT PRIMARY KEY", "subject TEXT NOT NULL", "html_body TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE email_templates (slug TEXT PRIMARY KEY NOT NULL, subject TEXT NOT NULL, html_body TEXT NOT NULL);",
	},
	{
		name: "job_queue",
		category: "ops",
		columns: ["id TEXT PRIMARY KEY", "queue_name TEXT NOT NULL", "payload_json TEXT NOT NULL", "run_after TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE job_queue (id TEXT PRIMARY KEY NOT NULL, queue_name TEXT NOT NULL, payload_json TEXT NOT NULL, run_after TEXT NOT NULL);",
	},
	{
		name: "dead_letter_jobs",
		category: "ops",
		columns: ["id TEXT PRIMARY KEY", "original_job_id TEXT NOT NULL", "error_message TEXT NOT NULL", "failed_at TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE dead_letter_jobs (id TEXT PRIMARY KEY NOT NULL, original_job_id TEXT NOT NULL, error_message TEXT NOT NULL, failed_at TEXT NOT NULL);",
	},
	{
		name: "scheduled_cron_runs",
		category: "ops",
		columns: ["id TEXT PRIMARY KEY", "job_name TEXT NOT NULL", "started_at TEXT NOT NULL", "status TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE scheduled_cron_runs (id TEXT PRIMARY KEY NOT NULL, job_name TEXT NOT NULL, started_at TEXT NOT NULL, status TEXT NOT NULL);",
	},
	{
		name: "rate_limit_buckets",
		category: "ops",
		columns: ["scope TEXT NOT NULL", "bucket_key TEXT NOT NULL", "hit_count INTEGER NOT NULL DEFAULT 0", "reset_at INTEGER NOT NULL", "PRIMARY KEY (scope, bucket_key)"],
		sqlDdl: "CREATE TABLE rate_limit_buckets (scope TEXT NOT NULL, bucket_key TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL, PRIMARY KEY (scope, bucket_key));",
	},
	{
		name: "analytics_events",
		category: "ops",
		columns: ["id INTEGER PRIMARY KEY AUTOINCREMENT", "event_name TEXT NOT NULL", "props_json TEXT NOT NULL", "ts INTEGER NOT NULL"],
		sqlDdl: "CREATE TABLE analytics_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_name TEXT NOT NULL, props_json TEXT NOT NULL, ts INTEGER NOT NULL);",
	},
	{
		name: "daily_metrics_rollup",
		category: "ops",
		columns: ["metric_date TEXT NOT NULL", "metric_name TEXT NOT NULL", "metric_value REAL NOT NULL", "PRIMARY KEY (metric_date, metric_name)"],
		sqlDdl: "CREATE TABLE daily_metrics_rollup (metric_date TEXT NOT NULL, metric_name TEXT NOT NULL, metric_value REAL NOT NULL, PRIMARY KEY (metric_date, metric_name));",
	},
	{
		name: "messages_search_index",
		category: "ops",
		columns: ["doc_id TEXT PRIMARY KEY", "conversation_id TEXT NOT NULL", "tokens TEXT NOT NULL"],
		sqlDdl: "CREATE TABLE messages_search_index (doc_id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, tokens TEXT NOT NULL);",
	},
];

const BASE_REQUIREMENTS: RequirementsRecord = {
	appTitle: "100-Table Matrix",
	summary: "Verify 100 distinct table schemas",
	mustPreserveRequirements: ["Support all domains"],
	userRoles: ["user", "admin"],
	features: ["All modules"],
	dataEntities: HUNDRED_TABLES.map((t) => t.name),
	authRequired: true,
	storageRequired: true,
	visualRequirements: [],
	constraints: [],
};

describe("100-table architecture reconciliation and D1/SQLite migration validation", () => {
	it("covers exactly 100 unique table types across 10 categories without validation or migration errors", () => {
		expect(HUNDRED_TABLES).toHaveLength(100);
		expect(new Set(HUNDRED_TABLES.map((t) => t.name)).size).toBe(100);

		// Test in chunks <= 35 (within 40-table max in validateArchitecturePlanConsistency) including duplicate/conflicting cross-domain specs
		for (let i = 0; i < HUNDRED_TABLES.length; i += 25) {
			const batch = HUNDRED_TABLES.slice(i, i + 25);
			const dataModel = batch.flatMap((t) => {
				const base = { table: t.name, columns: t.columns, relations: t.relations ?? [] };
				if (t.conflictColumns) {
					return [base, { table: `\`${t.name}\``, columns: t.conflictColumns, relations: [] }];
				}
				return [base, { table: t.name.toUpperCase(), columns: [...t.columns], relations: [] }];
			});

			const reconciled = validateArchitecturePlanConsistency(
				{
					summary: `Batch ${i}`,
					designTokens: "",
					dataModel,
					apiContracts: [],
					authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
					sharedTypes: [],
					moduleGroups: [{ groupKey: "g", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
				},
				BASE_REQUIREMENTS,
			);

			expect(reconciled.dataModel).toHaveLength(batch.length);
			for (const merged of reconciled.dataModel) {
				const pkClauses = merged.columns.filter((c) => /\bPRIMARY\s+KEY\b/i.test(c));
				expect(pkClauses.length).toBeLessThanOrEqual(1);
			}
		}

		// Verify all 100 CREATE TABLE statements + SQLite triggers pass D1/SQLite migration validation with 0 errors.
		const fullSql = [
			...HUNDRED_TABLES.map((t) => t.sqlDdl),
			"CREATE TRIGGER IF NOT EXISTS trg_orders_touch AFTER UPDATE ON customer_orders BEGIN UPDATE customer_orders SET status = NEW.status WHERE id = NEW.id; END;",
		].join("\n");
		expect(findSqlMigrationProblems({ path: "migrations/0003_all_tables.sql", content: fullSql })).toEqual([]);
	});

	it("catches forbidden internal tables and SQLite/D1 migration hazards cleanly", () => {
		for (const sysTable of ["sqlite_sequence", "_cf_KV", "d1_migrations", "hb_schema_migrations"]) {
			expect(() =>
				validateArchitecturePlanConsistency(
					{
						summary: "Bad sys table",
						designTokens: "",
						dataModel: [{ table: sysTable, columns: ["id TEXT PRIMARY KEY"], relations: [] }],
						apiContracts: [],
						authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
						sharedTypes: [],
						moduleGroups: [{ groupKey: "g", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
					},
					BASE_REQUIREMENTS,
				),
			).toThrow(/internal system table/i);
		}

		const badMigration = [
			"CREATE TABLE sqlite_sequence (name TEXT, seq INTEGER);",
			"CREATE TABLE users (id TEXT PRIMARY KEY);",
			"CREATE TABLE order (id INTEGER PRIMARY KEY);",
			"CREATE TABLE bad_pks (id TEXT PRIMARY KEY AUTOINCREMENT, slug TEXT PRIMARY KEY);",
			"CREATE TABLE broken_pg (id SERIAL PRIMARY KEY, status ENUM('a', 'b')) ENGINE=InnoDB;",
			"ALTER TABLE items ADD COLUMN required_tag TEXT NOT NULL;",
			"CREATE TABLE unterminated (id TEXT PRIMARY KEY",
		].join("\n");

		const problems = findSqlMigrationProblems({
			path: "migrations/0003_bad.sql",
			content: badMigration,
		});
		expect(problems.some((p) => p.includes("sqlite_sequence"))).toBe(true);
		expect(problems.some((p) => p.includes("reserved platform table"))).toBe(true);
		expect(problems.some((p) => p.includes('unquoted SQL keyword'))).toBe(true);
		expect(problems.some((p) => p.includes("AUTOINCREMENT"))).toBe(true);
		expect(problems.some((p) => p.includes("more than one PRIMARY KEY"))).toBe(true);
		expect(problems.some((p) => p.includes("Postgres SERIAL"))).toBe(true);
		expect(problems.some((p) => p.includes("ENUM"))).toBe(true);
		expect(problems.some((p) => p.includes("requires a DEFAULT"))).toBe(true);
		expect(problems.some((p) => p.includes("unbalanced parentheses"))).toBe(true);
	});

	it("reconciles canonical built-in auth/health route flags across domains while rejecting conflicting app routes", () => {
		const reconciled = validateArchitecturePlanConsistency(
			{
				summary: "Auth reconciliation",
				designTokens: "",
				dataModel: [{ table: "wallets", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
				apiContracts: [
					{ method: "GET", path: "/api/auth/me", authRequired: true, summary: "Current user", requestShape: "{}", responseShape: "{}" },
					{ method: "GET", path: "/api/auth/me/", authRequired: false, summary: "Optional session probe", requestShape: "{}", responseShape: "{}" },
					{ method: "POST", path: "/api/auth/login", authRequired: true, summary: "Login", requestShape: "{}", responseShape: "{}" },
					{ method: "GET", path: "/api/wallets", authRequired: true, summary: "Wallet", requestShape: "{}", responseShape: "{}" },
				],
				authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
				sharedTypes: [],
				moduleGroups: [{ groupKey: "g", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
			},
			BASE_REQUIREMENTS,
		);
		expect(reconciled.apiContracts.find((c) => c.path === "/api/auth/me")?.authRequired).toBe(false);
		expect(reconciled.apiContracts.find((c) => c.path === "/api/auth/login")?.authRequired).toBe(false);
		expect(reconciled.apiContracts.find((c) => c.path === "/api/wallets")?.authRequired).toBe(true);

		expect(() =>
			validateArchitecturePlanConsistency(
				{
					summary: "Conflicting app route",
					designTokens: "",
					dataModel: [],
					apiContracts: [
						{ method: "POST", path: "/api/transfers", authRequired: true, summary: "Transfer", requestShape: "{}", responseShape: "{}" },
						{ method: "POST", path: "/api/transfers", authRequired: false, summary: "Transfer", requestShape: "{}", responseShape: "{}" },
					],
					authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
					sharedTypes: [],
					moduleGroups: [{ groupKey: "g", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
				},
				BASE_REQUIREMENTS,
			),
		).toThrow(/Conflicting authorization rules defined for POST \/api\/transfers/);
	});

	it("catches orphaned backend route modules, orphaned src/index.ts, and unmatched frontend /api/* endpoints", () => {
		const brokenFiles = [
			{
				path: "src/worker.ts",
				content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);',
			},
			{
				path: "src/server/routes.ts",
				content: 'export function registerAppRoutes(app: any) { app.get("/api/items", () => {}); }',
			},
			{
				path: "src/server/g0_wallet.ts",
				content: 'export function registerWalletRoutes(app: any) { app.get("/api/wallet", () => {}); }',
			},
			{
				path: "src/index.ts",
				content: 'import { Hono } from "hono"; const app = new Hono(); app.get("/api/legacy", () => {});',
			},
			{
				path: "src/pages/App.tsx",
				content: 'const a = call("/api/wallet"); const b = call("/api/security/state");',
			},
		];
		const errors = findBackendIntegrationProblems(brokenFiles);
		expect(errors.some((e) => e.includes('backend route module "src/server/g0_wallet.ts"'))).toBe(true);
		expect(errors.some((e) => e.includes("src/index.ts registers /api/* routes"))).toBe(true);
		expect(errors.some((e) => e.includes('calls "/api/security/state"'))).toBe(true);
		expect(errors.some((e) => e.includes('Available backend routes: GET /api/items'))).toBe(true);
		expect(errors.some((e) => e.includes('calls "/api/wallet"'))).toBe(false);

		const sqlMismatchFiles = [
			{
				path: "migrations/0004_topups.sql",
				content:
					"CREATE TABLE top_ups (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, amount_minor INTEGER NOT NULL, status TEXT NOT NULL, idempotency_key TEXT NOT NULL, created_at INTEGER NOT NULL);",
			},
			{
				path: "src/worker.ts",
				content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);',
			},
			{
				path: "src/server/routes.ts",
				content: `
export function registerAppRoutes(app: any) {
  app.get("/api/wallet/top-ups", async (c: any) => {
    return c.env.DB.prepare(\`SELECT id, user_id, amount_minor, status, reason, created_at FROM top_ups WHERE user_id = ?\`).bind("u1").all();
  });
  app.get("/api/wallet/check", async (c: any) => {
    return c.env.DB.prepare("SELECT id FROM top_ups WHERE role = ?").bind("customer").all();
  });
  app.post("/api/wallet/top-ups", async (c: any) => {
    return c.env.DB.prepare("INSERT INTO top_ups (id, user_id, amount_minor, status, reason, idempotency_hash) VALUES (?, ?, ?, ?, ?, ?)").run();
  });
}
`,
			},
		];
		const sqlErrors = findBackendIntegrationProblems(sqlMismatchFiles);
		expect(sqlErrors.some((e) => e.includes('unknown column "reason" on table "top_ups"'))).toBe(true);
		expect(sqlErrors.some((e) => e.includes('unknown column "role" on table "top_ups"'))).toBe(true);
		expect(sqlErrors.some((e) => e.includes('unknown column "idempotency_hash" on table "top_ups"'))).toBe(true);
		expect(sqlErrors.some((e) => e.includes("actual columns: id, user_id, amount_minor, status, idempotency_key, created_at"))).toBe(true);

		const schemaSummary = formatMigrationSchemasSummary(sqlMismatchFiles);
		expect(schemaSummary).toContain("- top_ups(id TEXT, user_id TEXT, amount_minor INTEGER, status TEXT, idempotency_key TEXT, created_at INTEGER)");

		const fixedFiles = [
			{
				path: "src/worker.ts",
				content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);',
			},
			{
				path: "src/server/routes.ts",
				content: 'import { registerWalletRoutes } from "./g0_wallet"; export function registerAppRoutes(app: any) { registerWalletRoutes(app); }',
			},
			{
				path: "src/server/g0_wallet.ts",
				content: 'export function registerWalletRoutes(app: any) { app.get("/api/wallet", () => {}); app.get("/api/security/roles", () => {}); }',
			},
			{
				path: "src/pages/App.tsx",
				content: 'const a = call("/api/wallet"); const b = call("/api/security/roles");',
			},
		];
		expect(findBackendIntegrationProblems(fixedFiles)).toEqual([]);

		// Seed migration INSERT referencing a column missing from earlier schema migration must fail validation.
		const seedMismatchFiles = [
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{ path: "src/server/routes.ts", content: 'export function registerAppRoutes(app: any) {}' },
			{
				path: "migrations/0003_workspace_schema.sql",
				content: "CREATE TABLE issues (id TEXT PRIMARY KEY NOT NULL, identifier TEXT NOT NULL, assignee_id TEXT);",
			},
			{
				path: "migrations/0004_seed.sql",
				content: "INSERT INTO issues (id, identifier, assignee_member_id) VALUES ('i1', 'ENG-1', 'm1');",
			},
		];
		const seedErrors = findBackendIntegrationProblems(seedMismatchFiles);
		expect(seedErrors.some((e) => e.includes('migrations/0004_seed.sql: SQL query references unknown column "assignee_member_id" on table "issues"'))).toBe(
			true,
		);

		// SQL seed violating INTEGER type or CHECK constraints must fail static validation before saving.
		const seedCheckMismatchFiles = [
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{ path: "src/server/routes.ts", content: "export function registerAppRoutes(app: any) {}" },
			{
				path: "migrations/0003_workspace_schema.sql",
				content:
					"CREATE TABLE issues (id TEXT PRIMARY KEY NOT NULL, identifier TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('backlog','todo','done')), priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 4));",
			},
			{
				path: "migrations/0004_workspace_seed.sql",
				content:
					"INSERT INTO issues (id, identifier, status, priority) VALUES ('i1', 'ENG-1', 'todo', 'high'), ('i2', 'ENG-2', 'todo', 9);",
			},
		];
		const checkErrors = findBackendIntegrationProblems(seedCheckMismatchFiles);
		expect(checkErrors.some((e) => e.includes('inserts string literal \'high\' into INTEGER column "priority"'))).toBe(true);
		expect(checkErrors.some((e) => e.includes('inserts 9 into "priority", violating CHECK (0..4)'))).toBe(true);
		expect(formatMigrationSchemasSummary(seedCheckMismatchFiles)).toContain("priority INTEGER CHECK(0..4)");

		// Workspace membership checks without auto-provisioning or unlinked seed claiming must fail validation.
		const unprovisionedMembershipFiles = [
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{ path: "src/server/routes.ts", content: 'import { resolveScope } from "./workspace"; export function registerAppRoutes(app: any) { app.get("/api/issues", resolveScope); }' },
			{
				path: "src/server/workspace.ts",
				content: `
export async function resolveScope(c: any) {
  const row = await c.env.DB.prepare("SELECT id, workspace_id FROM members WHERE user_id = ? LIMIT 1").bind("u1").first();
  if (!row) return c.json({ error: "You are not a member of this workspace" }, 403);
  return row;
}
`,
			},
		];
		expect(
			findBackendIntegrationProblems(unprovisionedMembershipFiles).some((e) =>
				e.includes("auto-provision default membership"),
			),
		).toBe(true);

		const nonIdempotentMembershipFiles = [
			unprovisionedMembershipFiles[0],
			unprovisionedMembershipFiles[1],
			{
				path: "src/server/workspace.ts",
				content: `
export async function resolveScope(c: any) {
  await c.env.DB.prepare("INSERT INTO workspace_members (id, workspace_id, user_id) VALUES (?, ?, ?)").bind("m1", "w1", "u1").run();
  return c.env.DB.prepare("SELECT id, workspace_id FROM workspace_members WHERE user_id = ? LIMIT 1").bind("u1").first();
}
`,
			},
		];
		expect(
			findBackendIntegrationProblems(nonIdempotentMembershipFiles).some((e) =>
				e.includes("uses non-idempotent INSERT INTO on a membership table"),
			),
		).toBe(true);

		const provisionedMembershipFiles = [
			unprovisionedMembershipFiles[0],
			unprovisionedMembershipFiles[1],
			{
				path: "src/server/workspace.ts",
				content: `
export async function resolveScope(c: any) {
  let row = await c.env.DB.prepare("SELECT id, workspace_id FROM members WHERE user_id = ? LIMIT 1").bind("u1").first();
  if (!row) {
    await c.env.DB.prepare("INSERT OR IGNORE INTO members (id, workspace_id, user_id) VALUES (?, ?, ?)").bind("m1", "w1", "u1").run();
  }
  return row;
}
`,
			},
		];
		expect(findBackendIntegrationProblems(provisionedMembershipFiles)).toEqual([]);

		// Stacked inline <header> inside both AppShell and child page must be flagged cleanly.
		const nestedShellErrors = findNestedShellProblems(
			[
				{ path: "src/Home.tsx", content: 'import { AppShell } from "./components/AppShell"; import { IssuesPage } from "./pages/IssuesPage"; export function Home() { return <AppShell><IssuesPage /></AppShell>; }' },
				{ path: "src/components/AppShell.tsx", content: 'export function AppShell(props: any) { return <div className="flex"><header>Workspace</header><main>{props.children}</main></div>; }' },
				{ path: "src/pages/IssuesPage.tsx", content: 'export function IssuesPage() { return <div><header>All issues</header></div>; }' },
			],
			new Set(["src/Home.tsx", "src/components/AppShell.tsx", "src/pages/IssuesPage.tsx"]),
		);
		expect(nestedShellErrors.some((e) => e.includes("renders an inline <header> bar inside src/components/AppShell.tsx"))).toBe(true);

		// CSS animation validator catches missing @keyframes, unimported src/index.css, and static background-position gradients.
		const brokenAnimFiles = [
			{ path: "src/main.tsx", content: 'import App from "./App";' },
			{ path: "src/App.tsx", content: 'export default function App() { return <div className="hero-mesh animate-[orbFloat_12s_ease_infinite]" />; }' },
			{
				path: "src/index.css",
				content: `
@keyframes meshShift {
  0% { background-position: 0% 50%; }
  100% { background-position: 100% 50%; }
}
.hero-mesh {
  background-image: linear-gradient(120deg, #635BFF, #FF7A59, #00D4FF);
  animation: meshShift 14s ease infinite;
}
`,
			},
		];
		const animErrs = findCssAnimationProblems(brokenAnimFiles);
		expect(animErrs.some((e) => e.includes('imports "./index.css"') || e.includes("never imported"))).toBe(true);
		expect(animErrs.some((e) => e.includes("without background-size >= 200%"))).toBe(true);
		expect(animErrs.some((e) => e.includes("without defining @keyframes orbFloat"))).toBe(true);

		const validAnimFiles = [
			{ path: "src/main.tsx", content: 'import "./index.css"; import App from "./App";' },
			{ path: "src/App.tsx", content: 'export default function App() { return <div className="hero-mesh animate-[orbFloat_12s_ease_infinite]" />; }' },
			{
				path: "src/index.css",
				content: `
@keyframes meshShift {
  0% { background-position: 0% 50%; }
  100% { background-position: 100% 50%; }
}
@keyframes orbFloat {
  0%, 100% { transform: translate3d(0, 0, 0) scale(1); }
  50% { transform: translate3d(24px, -16px, 0) scale(1.06); }
}
.hero-mesh {
  background-image: linear-gradient(120deg, #635BFF, #FF7A59, #00D4FF);
  background-size: 250% 250%;
  animation: meshShift 14s ease infinite;
}
`,
			},
		];
		expect(findCssAnimationProblems(validAnimFiles)).toEqual([]);

		// Missing React value import (`import type * as React` used with React.forwardRef) must be caught cleanly.
		const reactTypeOnlyFiles = [
			{
				path: "src/components/ui/Surface.tsx",
				content: `
import type * as React from "react";
export const Surface = React.forwardRef<HTMLDivElement, { children: React.ReactNode }>((props, ref) => (
  <div ref={ref}>{props.children}</div>
));
`,
			},
			{
				path: "src/components/ui/Ok.tsx",
				content: `
import * as React from "react";
import type { ReactNode } from "react";
export const Ok = React.forwardRef<HTMLDivElement, { children: ReactNode }>((props, ref) => <div ref={ref}>{props.children}</div>);
`,
			},
		];
		const reactErrs = findMissingReactNamespaceProblems(reactTypeOnlyFiles);
		expect(reactErrs).toHaveLength(1);
		expect(reactErrs[0]).toContain("src/components/ui/Surface.tsx");
		expect(reactErrs[0]).toContain("ReferenceError: React is not defined");

		// AuthGate passing json: / reading .fieldErrors.email when api.ts lacks them AND unbacked /api/commands must fail integration checks.
		const authAndPreviewMismatchFiles = [
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{ path: "src/server/routes.ts", content: 'export function registerAppRoutes(app: any) { app.get("/api/commands", () => {}); app.get("/api/view_preferences", () => {}); }' },
			{ path: "migrations/0003_core.sql", content: "CREATE TABLE view_preferences (id TEXT PRIMARY KEY NOT NULL, mode TEXT NOT NULL);" },
			{ path: "src/lib/api.ts", content: 'export async function call<T>(path: string, init?: { method?: string; body?: string }) { return {} as T; }' },
			{ path: "src/auth/AuthGate.tsx", content: 'import { call } from "../lib/api"; async function submit() { try { await call("/api/auth/signup", { method: "POST", json: { email: "a@b.com" } }); } catch (e: any) { return e.fieldErrors.email; } }' },
			{ path: "src/Home.tsx", content: 'import { call } from "./lib/api"; call("/api/commands"); call("/api/preferences");' },
		];
		const mismatchErrs = findBackendIntegrationProblems(authAndPreviewMismatchFiles);
		expect(mismatchErrs.some((e) => e.includes('passes "json:" to call()'))).toBe(true);
		expect(mismatchErrs.some((e) => e.includes('reads ".fieldErrors.<field>" directly'))).toBe(true);
		expect(mismatchErrs.some((e) => e.includes('calls "/api/commands"'))).toBe(true);
		expect(mismatchErrs.some((e) => e.includes('"/api/preferences"'))).toBe(false);

		// Imported props type + arrow component missing required props must be caught by findMissingJsxPropProblems.
		const importedPropsFiles = [
			{ path: "src/types/issues.ts", content: "export interface IssuesPageProps { searchQuery: string; statusFilter?: string; }" },
			{ path: "src/pages/IssuesPage.tsx", content: 'import type { IssuesPageProps } from "../types/issues"; export const IssuesPage = ({ searchQuery }: IssuesPageProps) => <div>{searchQuery.trim()}</div>;' },
			{ path: "src/Home.tsx", content: 'import { IssuesPage } from "./pages/IssuesPage"; export function Home() { return <IssuesPage />; }' },
		];
		const propErrs = findMissingJsxPropProblems(
			importedPropsFiles,
			new Set(["src/types/issues.ts", "src/pages/IssuesPage.tsx", "src/Home.tsx"]),
		);
		expect(propErrs.some((e) => e.includes("missing required prop(s): searchQuery"))).toBe(true);

		// Duplicate ModeSwitcher/tablist across both Home and AppShell must be flagged cleanly.
		const dupModeErrs = findNestedShellProblems(
			[
				{ path: "src/Home.tsx", content: 'import { AppShell } from "./components/AppShell"; export function Home() { return <AppShell><div role="tablist">Marketing|Dashboard</div></AppShell>; }' },
				{ path: "src/components/AppShell.tsx", content: 'import { Sidebar } from "./Sidebar"; export function AppShell(props: any) { return <div><Sidebar /><header role="tablist">Marketing|Dashboard</header>{props.children}</div>; }' },
				{ path: "src/components/Sidebar.tsx", content: "export function Sidebar() { return <aside />; }" },
			],
			new Set(["src/Home.tsx", "src/components/AppShell.tsx", "src/components/Sidebar.tsx"]),
		);
		expect(dupModeErrs.some((e) => e.includes("second ModeSwitcher/tablist"))).toBe(true);
	});
});
