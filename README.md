# TerraClean

Searchable household waste sorting guide for Estonian residents (UI in Estonian).

- Next.js (App Router) + TypeScript, Tailwind CSS, shadcn/ui-style components, Lucide icons
- PostgreSQL on Railway via Prisma; fuzzy search with `pg_trgm` and `unaccent`
- Data: `data/*.csv`, loaded by an idempotent seed (`prisma/seed.ts`) on every start
- AI layer (`src/lib/ai.ts`): for multi-word or unmatched queries, Claude (Haiku, temperature 0) chooses among database candidate rows or splits an item into parts; it never invents categories. Enabled when `ANTHROPIC_API_KEY` is set
- Config: `DATABASE_URL` (set in Railway, see `.env.example`); the server listens on `PORT`
