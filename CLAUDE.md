# Sverklo Development

## Using Sverklo tools

When sverklo MCP server is connected, **always prefer sverklo tools over built-in grep/search**:

- Use `sverklo_search` instead of Grep for code exploration
- Use `sverklo_overview` to understand project structure
- Use `sverklo_refs` to find where symbols are used
- Use `sverklo_deps` to understand file dependencies
- Use `sverklo_lookup` to find function/class definitions
- Use `sverklo_remember` to save important decisions
- Use `sverklo_recall` to check past decisions

**Cross-project search** (v0.24.0+): if you need to read code in a neighboring sverklo-registered project (not the current cwd), call `sverklo_list_repos` and then pass `repo:"<name>"` to `sverklo_search` / `sverklo_lookup` / `sverklo_investigate` / `sverklo_search_iterative`. Don't fall back to grep when the data is already indexed.

This is our own product — dogfood it.

## Project structure

- `src/server/` — MCP server + HTTP dashboard + tool handlers
- `src/indexer/` — file discovery, parsing, embedding, graph building
- `src/search/` — hybrid search, PageRank, token budgeting
- `src/storage/` — SQLite stores (files, chunks, embeddings, graph, memories)
- `src/memory/` — git state, staleness detection
- `src/types/` — shared TypeScript types
- `bin/` — CLI entry point

## Build & test

```bash
npm run build    # TypeScript compile
npm version patch && git push && git push --tags   # auto-publishes to npm
sverklo ui .     # open dashboard
```

<!-- br-agent-instructions-v1 -->

---

## Beads Workflow Integration

This project uses [beads_rust](https://github.com/Dicklesworthstone/beads_rust) (`br`/`bd`) for issue tracking. Issues are stored in `.beads/` and tracked in git.

### Essential Commands

```bash
# View ready issues (open, unblocked, not deferred)
br ready              # or: bd ready

# List and search
br list --status=open # All open issues
br show <id>          # Full issue details with dependencies
br search "keyword"   # Full-text search

# Create and update
br create --title="..." --description="..." --type=task --priority=2
br update <id> --status=in_progress
br close <id> --reason="Completed"
br close <id1> <id2>  # Close multiple issues at once

# Sync with git
br sync --flush-only  # Export DB to JSONL
br sync --status      # Check sync status
```

### Workflow Pattern

1. **Start**: Run `br ready` to find actionable work
2. **Claim**: Use `br update <id> --status=in_progress`
3. **Work**: Implement the task
4. **Complete**: Use `br close <id>`
5. **Sync**: Always run `br sync --flush-only` at session end

### Key Concepts

- **Dependencies**: Issues can block other issues. `br ready` shows only open, unblocked work.
- **Priority**: P0=critical, P1=high, P2=medium, P3=low, P4=backlog (use numbers 0-4, not words)
- **Types**: task, bug, feature, epic, chore, docs, question
- **Blocking**: `br dep add <issue> <depends-on>` to add dependencies

### Session Protocol

**Before ending any session, run this checklist:**

```bash
git status              # Check what changed
git add <files>         # Stage code changes
br sync --flush-only    # Export beads changes to JSONL
git commit -m "..."     # Commit everything
git push                # Push to remote
```

### Best Practices

- Check `br ready` at session start to find available work
- Update status as you work (in_progress → closed)
- Create new issues with `br create` when you discover tasks
- Use descriptive titles and set appropriate priority/type
- Always sync before ending session

<!-- end-br-agent-instructions -->
