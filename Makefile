# Every command runs inside Docker; the host only needs Docker (OrbStack on macOS).
# compose.yaml has only the tools service so far; S0-01h adds the rest of the dev stack (docs/plan/tasks/S0.md).
SHELL := /bin/sh
COMPOSE ?= docker compose
# The tools image is rebuilt (layer-cached) on every run; CI prebuilds it with Buildx and sets TOOLS_BUILD= .
TOOLS_BUILD ?= --build
TOOLS   := $(COMPOSE) run --rm $(TOOLS_BUILD) tools

.PHONY: help cook cook-check cook-status up down logs ps shell test lint fmt gen migrate seed web-check web-build zalo-spike zalo-logs zalo-reset clean

help: ## List available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "}{printf "  %-14s %s\n",$$1,$$2}'

up: ## Start the dev stack (http://spa.localhost)
	$(COMPOSE) up -d --build

down: ## Stop the dev stack (keeps volumes)
	$(COMPOSE) down

logs: ## Follow logs (make logs s=api)
	$(COMPOSE) logs -f $(s)

ps: ## Show service status
	$(COMPOSE) ps

shell: ## Shell in the Node toolchain container
	$(TOOLS) bash

test: ## All tests: Vitest over test/, apps/, packages/ (never docs/research)
	$(TOOLS) npm test

lint: ## ESLint + Prettier check (workspace typecheck joins with the first workspace)
	$(TOOLS) npm run lint

fmt: ## Prettier on maintained code and config
	$(TOOLS) npm run fmt

gen: ## OpenAPI → TS client (S0-05)
	$(TOOLS) npm run gen --workspaces --if-present

migrate: ## Run DB migrations as spa_migrator (S0-02)
	$(COMPOSE) run --rm migrate

seed: ## DEV ONLY: demo tenant at http://demo.spa.localhost (S0-09)
	$(COMPOSE) run --rm seed

web-check: ## Web: no raw colours, tokens up to date
	$(TOOLS) npm run check:tokens -w apps/web
web-build: ## Web: production Next build in the tools container (same as CI)
	$(COMPOSE) run --rm $(TOOLS_BUILD) -e NEXT_TELEMETRY_DISABLED=1 tools npm run build -w apps/web

zalo-spike: ## Start the Zalo gateway spike (TEST account only, S0-10)
	$(COMPOSE) --profile zalo up -d --build zalo-gateway

zalo-logs: ## Follow the Zalo gateway logs
	$(COMPOSE) --profile zalo logs -f zalo-gateway

zalo-reset: ## Stop the spike and DELETE its saved Zalo session
	$(COMPOSE) --profile zalo rm -sf zalo-gateway
	docker volume rm -f spamkt_zalodata

cook: ## Run /cook in the background with Remote Control, auto-resume after Claude usage-limit resets (T=S0 or T=S0-03)
	@test -n "$(T)" || (echo "usage: make cook T=S0" && exit 1)
	@scripts/cook-runner.sh --check
	@if command -v caffeinate >/dev/null 2>&1; then exec caffeinate -dims scripts/cook-runner.sh $(T); \
	elif command -v systemd-inhibit >/dev/null 2>&1 && systemd-inhibit --what=idle:sleep true 2>/dev/null; then \
	  exec systemd-inhibit --what=idle:sleep --why="cook $(T)" scripts/cook-runner.sh $(T); \
	else exec scripts/cook-runner.sh $(T); fi

cook-status: ## Where /cook is now: state, runner log, progress log, open PRs, progress issue (T=S0)
	@scripts/cook-progress.sh status $(or $(T),S0)

cook-check: ## Check the tools make cook needs (claude, codex, gh, docker, python3, curl)
	@scripts/cook-runner.sh --check

clean: ## Stop and DELETE all dev volumes (database included)
	$(COMPOSE) down -v
