CREATE TABLE "agent_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"ticket_id" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"model_used" text NOT NULL,
	"reasoning_trace" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"diagnosis" jsonb,
	"proposed_fix" jsonb,
	"impact_preview" jsonb,
	"confidence" real,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"ticket_id" integer NOT NULL,
	"run_id" integer NOT NULL,
	"action" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "context_edges" (
	"id" serial PRIMARY KEY NOT NULL,
	"from_node" text NOT NULL,
	"to_node" text NOT NULL,
	"relation" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "context_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ref" text
);
--> statement-breakpoint
CREATE TABLE "erp_grns" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"material" text NOT NULL,
	"movement_type" text NOT NULL,
	"qty" integer NOT NULL,
	"status" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erp_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_tier" text NOT NULL,
	"product" text NOT NULL,
	"warehouse_id" text NOT NULL,
	"status" text NOT NULL,
	"blocked_reason" text
);
--> statement-breakpoint
CREATE TABLE "erp_pricing_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_tier" text NOT NULL,
	"product" text NOT NULL,
	"price" numeric NOT NULL,
	"overrides_rule_id" text,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erp_warehouses" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"allocation_strategy" text NOT NULL,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" serial PRIMARY KEY NOT NULL,
	"source" text DEFAULT 'internal' NOT NULL,
	"external_key" text,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
