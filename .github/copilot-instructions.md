# Copilot instructions

Read and follow the repository root `AGENTS.md` before planning, implementing, or reviewing changes.

For new or materially changed finite external-command launches in maintained JavaScript/TypeScript code, follow the central [node-or-bun process execution rule](https://github.com/agent-teams-ai/.github/blob/main/docs/development-tools.md#node-or-bun-process-execution). Use the library only when this repository's declared runtime is within its current published support matrix. This repository currently declares Node `>=20`; the current `node-or-bun` release has a narrower Node support range. Do not add the dependency, narrow the engine, change runtime pins, or migrate existing runners until compatibility is qualified. Record the exact compatibility exception for new finite-command work and keep any interim mechanism narrow and consumer-owned.

Do not use this finite-command library as a replacement for long-lived provider sessions, interactive/streaming processes, PTY, supervisors, managed Host jobs, descendant/process-tree custody, or OS-specific lifecycle. Preserve those existing owners and contracts. Changes limited to output parsing/handling do not require migrating an unchanged launcher; do not migrate unrelated code.
