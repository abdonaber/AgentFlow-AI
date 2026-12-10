# @agentflow/web

AgentFlow AI console — Phase 1 foundation shell.

## Stack

- React + Vite + TypeScript
- Tailwind CSS v4 via `@tailwindcss/vite`
- shadcn-style components in `src/components/ui` (Button, Card, Badge) built on
  `class-variance-authority`, `clsx`, `tailwind-merge`, `@radix-ui/react-slot`
  and `lucide-react` icons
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
`http://localhost:4000`, so the Overview page's API status is a real
`GET /health` check — it shows **Connected** only when the API actually
answers, and **Offline** otherwise. No status, count or record in this shell
is sample data; unbuilt sections say "Not configured yet" /
"Coming in next phase".

## Decisions

- **UI language: English** for this phase (professional SaaS console
  convention), with an RTL-ready structure: layout uses CSS logical
  properties (`border-e`, `ms-auto`, `ps-*`, `text-start`, …) and the top bar
  has a working LTR/RTL direction toggle, so an Arabic UI later is a
  translation task, not a layout rewrite.
- **Dark theme** via semantic CSS variables (`--background`, `--card`,
  `--primary`, …) in `src/index.css`: a low-glare operator console that sits
  next to editors/terminals. A light theme later only redefines variables.
- **No router yet**: navigation between the seven sections is React state.
  A router with real URLs arrives when agents/workflows get detail pages
  worth deep-linking.
- **Responsive shell**: fixed sidebar on tablet/desktop, collapsible top-bar
  menu on phones.
