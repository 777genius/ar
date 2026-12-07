# AGENTS.md

## Organization standards

Before planning, implementing, or reviewing changes, read and follow the [organization Engineering Quality Standard](https://github.com/agent-teams-ai/.github/blob/main/docs/engineering-quality-standard.md).

For new or materially changed finite external-command launches in maintained JavaScript/TypeScript code, follow the [central node-or-bun process execution rule](https://github.com/agent-teams-ai/.github/blob/main/docs/development-tools.md#node-or-bun-process-execution):

- Use `node-or-bun` directly or an existing qualified runner that delegates the actual finite-command launch to it, only when this consumer's runtime is within the package's current published support matrix.
- Select the Node/Bun adapter explicitly at the existing composition boundary; never autodetect. A qualified runner preserves bounded stdout/stderr, timeout/cancellation and direct-child cleanup semantics, has real-process consumer tests on the target runtime, and does not reimplement the library's mechanisms.
- This repository currently declares Node `>=20`. At this writing, `node-or-bun` 0.2.6 declares Node `^24.18.0 || ^26.0.0` and Bun `>=1.4.3`; re-check the current package engines on each task. Until the supported matrices overlap, do not add the dependency, narrow this repository's engine, alter runtime pins, or migrate existing runners just to satisfy the standard. Record this compatibility exception for any new finite-command work and keep any interim mechanism narrow and consumer-owned; do not create another shared generic runner.
- `node-or-bun` does not replace long-lived provider sessions, interactive/streaming processes, PTY, supervisors, managed Host jobs, descendant/process-tree custody, or OS-specific lifecycle. Keep those responsibilities with their current owners; record the exact gap and owner for any exception.
- Changes limited to output parsing/handling do not require migrating an unchanged launcher. Do not migrate unrelated code; develop reusable supported gaps upstream.

## Architecture

- Keep Clean Architecture boundaries: core/domain code owns contracts and ports; transport, files, queues, CLI, MCP and provider details stay in adapters.
- For complex runtime features, follow balanced strict DDD with feature-sliced bounded contexts. See `docs/runtime-ddd-feature-architecture.md`.
- Prefer small focused modules over mixed orchestration files.
- Do not put orchestrator policy into runtime adapters. Runtime reports facts, normalized events and safety decisions; orchestrators decide what to do.
- Keep Temporal, JetStream, Redis, webhooks and file-system details out of `worker-core`; add them only through adapter packages/layers.
- Prefer shared runtime read models over duplicated status parsing in CLI, MCP, dashboard, daemons or orchestrators.
- When the destination is Agent Runtime contained-turn, refuse named anti-patterns `SR-AP-1` … `SR-AP-11` in `docs/architecture.md`. They describe this product's history, not a spawn template to copy.

## Type Safety

- Use strict TypeScript enums for provider/runtime/event discriminators instead of free-form strings.
- Do not model extensibility as `string` fallbacks like `"codex" | "claude" | string`.
- When a new provider, runtime status or event type is needed, add it explicitly to the enum and handle unknown legacy input through an explicit `Unknown` enum value or validation error.
- Keep JSON payloads sanitized. Never persist or print secrets, auth payloads, API keys, tokens, cookies or raw provider credentials.
- Treat provider model IDs as exact external identifiers. For GPT-5.6 Sol use
  `gpt-5.6-sol`, not `gpt-5.6`. Do not infer availability from a hardcoded
  list: use the Codex app-server `model/list` catalog for the active account.

## Git

- Use conventional commit messages.
- Do not use branch names with `codex/` prefix.

## Host Access

- Use `node scripts/ops/host-job-cli.mjs HOST MACHINE_ID SOCKET_DIR` with a JSON request on stdin for managed launches. Long-running work belongs to an owned service; respect the documented outer-job-only limitation.
- Direct SSH is limited to bounded read-only checks, status, and explicitly authorized installation/bootstrap. Reuse multiplex host aliases and combine independent checks in one bounded request.
- Never launch work using nohup, disown, setsid, or background shell children.
- A transport timeout is an uncertain result. Check status using the same jobId and expected machineId before taking further action; never create a replacement job blindly.
- Never blanket-kill sessions or unknown processes. Cancel only units whose persisted ownership has been verified.
