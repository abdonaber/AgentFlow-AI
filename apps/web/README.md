# @agentflow/web

AgentFlow AI console — sign-in, agents and streaming conversations.

## Stack

- React + Vite + TypeScript
- Tailwind CSS v4 via `@tailwindcss/vite`
- shadcn-style components in `src/components/ui` (Button, Card, Badge, Input,
  Textarea, Select, Label) built on `class-variance-authority`, `clsx`,
  `tailwind-merge`, `@radix-ui/react-slot` and `lucide-react` icons
- Inter Variable via `@fontsource-variable/inter` (self-hosted, no external
  font requests)

## Run

From the monorepo root (Bun workspaces):

```sh
bun run dev:web     # Vite dev server on http://localhost:5173
bun run --filter @agentflow/web build
bun run --filter @agentflow/web typecheck
bun run --filter @agentflow/web test
```

The dev server proxies `/health` and `/api` to the API on
`http://localhost:4000`. Everything shown is real API data: Overview counts
agents and configured providers from the API, and its connection status is a
real `GET /health` check (**Connected** only when the API answers,
**Offline** otherwise). Workflows, Knowledge, Tools and Memory are not built
yet and say "Coming in a later phase" instead of showing invented data.

## What's here

- **Auth**: sign-in and create-account (user + first organization) screens
  when there is no session; sign-out from the sidebar. The session
  (access/refresh tokens, user, active organization) persists in
  `localStorage`; a 401 triggers one refresh-token rotation and one retry,
  and a failed refresh returns to sign-in. Stored sessions are revalidated
  against `GET /api/v1/me` on load, and users in several organizations can
  switch the active one (every tenant request sends `Authorization: Bearer`
  plus `X-Organization-Id`).
- **Agents**: searchable, status/provider-filterable, paginated list;
  create/edit form with client-side validation where provider and model
  choices (including each provider's real configured state) come from
  `GET /api/v1/providers`; detail view with configuration and instructions;
  delete behind a confirmation dialog.
- **Conversations**: per-agent conversation list, resume/delete, and live
  streaming replies over `fetch` + `ReadableStream` Server-Sent Events
  (EventSource cannot send authorization headers). Stop aborts the request
  via `AbortController`; the thread then reloads so incomplete/failed
  replies are shown exactly as the server recorded them.
- **Settings**: real account/organization data and provider configuration
  status. Provider API keys live on the server only.

## Decisions

- **UI language: English** (professional SaaS console convention), with an
  RTL-ready structure: layout uses CSS logical properties (`border-e`,
  `ms-auto`, `ps-*`, `text-start`, …) and the top bar has a working LTR/RTL
  direction toggle, so an Arabic UI later is a translation task, not a
  layout rewrite.
- **Dark theme** via semantic CSS variables (`--background`, `--card`,
  `--primary`, …) in `src/index.css`: a low-glare operator console that sits
  next to editors/terminals. A light theme later only redefines variables.
- **No router yet**: navigation between sections, agent detail and
  conversations is React state. A router with real URLs can arrive when
  deep-linking is needed.
- **Responsive**: fixed sidebar on tablet/desktop, collapsible top-bar menu
  on phones; the chat list and thread take turns on small screens and sit
  side by side on `md`+.
- **Tests** (`src/*.test.ts(x)`, vitest + Testing Library) mock `fetch` at
  the network boundary only — no fake data ships in the product bundle.
