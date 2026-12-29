# Observe AI
# Usage: just <recipe>
#
# OBSERVE_AI_SERVER_PORT & OBSERVE_AI_DEV_CLIENT_PORT are read from .env
# Allows for overriding the default ports
# Server port is used for both local dev & docker starts
# Client port is only for local dev

set dotenv-load := true
set export := true
set quiet := true

port := env("OBSERVE_AI_SERVER_PORT", "4990")
dev_client_port := env("OBSERVE_AI_DEV_CLIENT_PORT", "5174")
project_root := justfile_directory()
server := project_root / "app" / "server"
client := project_root / "app" / "client"
cli_script := project_root / "hooks" / "scripts" / "observe_cli.mjs"

# List available recipes
default:
    @just --list

# ─── Docker ─────────────────────────────────────────────

# Build the Docker image locally
build:
    docker build -t observe-ai:local .

# Prove the whole stack in a throwaway copy (needs the image from `just build`)
smoke:
    OBSERVE_AI_IMAGE=observe-ai:local node stack/smoke.mjs

# Run a command of the stack: `just stack up -d`
stack *args:
    cd stack && docker compose {{ args }}

# Start server (same path as plugin MCP)
start:
    node {{ cli_script }} start
    @just open

# Start the server locally without docker
start-local:
    npm run start

# Stop server
stop:
    node {{ cli_script }} stop

# Restart server
restart:
    node {{ cli_script }} restart

# View container logs (follow)
logs:
    node {{ cli_script }} logs -f

# ─── Development ─────────────────────────────────────────

# Start local server + client in dev mode (hot reload)
dev:
    OBSERVE_AI_RUNTIME=dev OBSERVE_AI_SHUTDOWN_DELAY_MS=${OBSERVE_AI_SHUTDOWN_DELAY_MS:-0} node {{ project_root }}/start.mjs --skip-install

# ─── Testing ────────────────────────────────────────────

# Run all tests (server + client)
test:
    npm test

# Send a test event to the server
test-event:
    @echo '{"session_id":"test-1234","hook_event_name":"SessionStart","cwd":"/tmp","source":"new"}' \
      | OBSERVE_AI_PROJECT_NAME=test-project node {{ project_root }}/hooks/scripts/observe_cli.mjs hook
    @echo "Event sent"

# ─── Database ────────────────────────────────────────────

# Delete the events database (stops server, deletes, restarts)
db-reset:
    node {{ cli_script }} db-reset

# ─── Utilities ───────────────────────────────────────────

# Check server health
health:
    node {{ cli_script }} health

# Run the CLI with a command (hook, health, start, stop, restart)
cli *args:
    node {{ cli_script }} {{ args }}

# Print a sign-in link for the dashboard, and open it where possible
open:
    node {{ cli_script }} open

# Administration: tenants, tokens, import, backup
admin *args:
    node {{ cli_script }} admin {{ args }}

# Formatting, types and every test (run before every commit)
check:
    npm run check
    npm --prefix app/client run build

# Show client bundle size visualizer in browser
bundle-visualizer:
    cd app/client && npx vite-bundle-visualizer

# Format all source files
fmt:
    npm run fmt

# Set a version and prove it (docs/DEVELOPMENT.md, Release)
release version:
    {{ project_root }}/scripts/release.sh {{ version }}

# Install all dependencies
install:
    npm install
    cd {{ server }} && npm install
    cd {{ client }} && npm install
