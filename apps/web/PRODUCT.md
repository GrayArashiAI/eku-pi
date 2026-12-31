# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

React, Vite, Tailwind CSS, TanStack Query and Lucide icons, served by a Hono backend on Node.js (`apps/server`).

## Users

The person who self-hosts Eku π, a chat agent platform with a QQ bot adapter. Whoever can log in is an administrator; there are no other roles. Login is a local password (the default) or OIDC.

## Product Purpose

The console configures and observes the bots without editing JSON or the database:

- **Configuration**, one page per layer: Providers (one credential each) → Model Groups (ordered steps per purpose, with fallback) → Personas (prompt, tools, sticker packs, skills) → Bot Accounts → Entities, which bind an account, a chat, a persona and a model group.
- **People and content**: users and groups per bot account, sticker packs with hand-written descriptions, the media library, the files that all chats share and those in each chat's workspace, long-term memories, scheduled wakeups.
- **Observation**: the overview, notifications, every turn with its exact prompt, tool calls and cost, and why each message was answered or left.

## Operating Context

- Mostly a desktop monitor in a bright room, so there is only a light theme. Phones are used for quick checks and switches.
- The console has no simulated chat. Behaviour is tested in Vitest and with the CLI tools.

## Capabilities and Constraints

- UI copy is Chinese.
- Secrets are never shown again after they are saved.
- The owner's agent uses the same routes through the `eku` command in the container, without a login. `docs/agent.md` is its guide.
- Media comes from authenticated endpoints with `nosniff` and a strict CSP. The app itself runs under a CSP that allows its own origin only.
- Exports of personas and sticker packs carry `schemaVersion`; an import refuses any other version or shape.

## Brand Commitments

- The name is **Eku π**.
- Light and near-monochrome: one white panel on pale grey, half-pixel edges, colour only for states and chart data, monospace only for prompts, JSON, XML and the text of files. `DESIGN.md` has the details.

## Product Principles

1. **Precision over decoration**: every visual cue shows real state.
2. **Clear layers**: keep the configuration layers above visible and separate.
3. **Nothing hidden**: what was sent to a model and what it cost can be opened in two clicks.
4. **Safe defaults**: mask secrets, confirm destructive actions, and report failures in the notifications.
