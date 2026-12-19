# Channels Guide

Rules for changes under `src/channels/`. Read `README.md` here for the plugin
model, account fields, access control, and slash commands. Slack-specific rules
live in `slack/AGENTS.md`; listener turn rules live in
`src/websocket/listener/AGENTS.md`.

## ChannelGateway is the shared policy point

`ChannelGateway` (`gateway-core.ts`) applies common policy to on-device channels
through `gateway-local.ts`. Keep cross-cutting delivery behavior in the gateway.
Keep niche or opt-in behavior such as reply policies and custom routing in a
mod or custom channel. Opt-in behavior must preserve the default path when off.

## Keep the Telegram package subpath portable

`channels/telegram` exposes pure logic for event normalization, bot policy, and
outbound payloads. Keep this entrypoint free of Node builtins and adapter
imports. The local adapter owns grammY long polling.

## Adapters are orchestration entrypoints

Only a channel's `plugin.ts`, test harness, and tests may import its `adapter.ts`
(enforced by `scripts/check-module-ownership.js`). Import helpers from the
module that defines them, and add new pure logic in its own module rather than
growing the adapter.

## Lifecycle errors go through `lifecycle-error.ts`

Never post raw internal errors to a channel: stop reasons ("Unexpected stop
reason: error"), backend CONFLICT/approval JSON, or terminal-only formatting
such as OSC8 hyperlinks from `src/cli/helpers/error-formatter.ts`. Route
user-visible failure text through `formatChannelLifecycleErrorMessage` in
`lifecycle-error.ts` and normalize new raw payload shapes there, not in one
adapter.

## Channel-origin continuity bugs span backends

When an agent stops replying through `MessageChannel` after compaction or a
context transition, first map which backends are affected: cloud-backed,
containerized, or local. A local-backend prompt tweak is not a production fix
for cloud agents. Prefer backend-agnostic channel-origin metadata or shared
compaction contracts over per-backend patches.

Exercise ingress through delivery for identity, routing, and deduplication changes.
Apply the root unit test and no code comments rules to channel adapters.
