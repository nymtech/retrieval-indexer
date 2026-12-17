# retrieval-indexer

`@nymproject/retrieval-indexer` chunks documentation and source code, embeds the chunks, and stores them in Postgres with pgvector for semantic retrieval. It is the indexing and search engine behind a Model Context Protocol (MCP) server: a producer builds an index from its docs and code, and an MCP server answers `search_docs` and `search_code` queries from the store.

## What it does

The pipeline is a set of small, composable modules:

1. **Walk** a producer's source roots, skipping build output and dependencies, with a fail-closed gate that records any language it drops rather than dropping it silently (`walk`). For a repository with no docs site, the same module reads its Markdown files as pages for the docs chunker (`collectMarkdownPages`).
2. **Chunk** Markdown or MDX by heading (`chunker`, `mdx`) and source code at tree-sitter item boundaries (`code-chunker`, `items`), so each chunk is a retrieval-sized unit with a deep link.
3. **Embed** the chunks with a pluggable provider and a content-hash cache, so a rebuild re-embeds only what changed (`embed`).
4. **Store** the embedded chunks in Postgres + pgvector, one transaction per run, keeping unchanged vectors and deleting stale rows (`store`).
5. **Search** the store at query time with cosine similarity, returning the same chunk shape a bundled-index search would (`search`).

The steps are separate, so a producer can skip any of them. A producer that already has its own units, for example one record per docs section from another tool, can build its own `Chunk[]` and pass it to `indexShard`, which embeds and stores it.

## Requirements

- Node 20+ and pnpm.
- Postgres with the `pgvector` extension for the store and search modules. The tests use PGlite (in-process Postgres), so they need no server.

## Install

Pin it as a git dependency at a release tag:

```
"@nymproject/retrieval-indexer": "github:nymtech/retrieval-indexer#v0.2.1"
```

The package ships TypeScript and builds `dist/` on install (`prepare`), so a git install gets JavaScript. The consumer's `pnpm-workspace.yaml` must set two things. Approve this package's own `prepare` build, or pnpm installs it without `dist/`. Tell pnpm not to run the tree-sitter grammars' native build scripts, because the code-chunker loads each grammar as prebuilt WebAssembly, not a native addon:

```yaml
allowBuilds:
  '@nymproject/retrieval-indexer': true
  tree-sitter-go: false
  tree-sitter-javascript: false
  tree-sitter-python: false
  tree-sitter-rust: false
  tree-sitter-typescript: false
```

## Modules

Each module is a separate export, so a read-only MCP server pulls in `search` and `store` without the chunker or any parser.

| Import | Role |
|---|---|
| `@nymproject/retrieval-indexer/walk` | source walk, file-size cap, fail-closed language gate, Markdown walk |
| `@nymproject/retrieval-indexer/chunker` | Markdown docs chunker (heading-scoped, deep links) |
| `@nymproject/retrieval-indexer/mdx` | MDX to plain text: frontmatter, partials, fence-aware strip |
| `@nymproject/retrieval-indexer/openspec` | OpenSpec requirements as records keyed by their number, and their place in codex (`buildRequirements`, `writeOpenspec`, `checkOpenspec`); CLI `retrieval-openspec` |
| `@nymproject/retrieval-indexer/specifications` | The specifications tree of codex (`docs/specs/` in a producer, `specifications/<repo>/` in codex): the fixed tree, the frontmatter, the push copy and the checks (`checkSpecifications`, `writeSpecifications`, `checkCodexSpecifications`, `leafOf`) |
| `@nymproject/retrieval-indexer/code-chunker` | code chunker at tree-sitter item boundaries, test-code flag |
| `@nymproject/retrieval-indexer/items` | tree-sitter item finder for Rust; the parser and doc rule the code chunker uses for Rust, TS/JS, Go and Python |
| `@nymproject/retrieval-indexer/embed` | embedding providers, content-hash cache, bounded-concurrency batching |
| `@nymproject/retrieval-indexer/store` | Postgres + pgvector write side (`indexShard`, `indexShards`, `storeConnection`) |
| `@nymproject/retrieval-indexer/search` | read side (`search`, `getSection`, `modalities`, `staleShards`); loads no parser |
| `@nymproject/retrieval-indexer/types` | shared types |
| `@nymproject/retrieval-indexer/checks` | probe-file runner for a deployed MCP endpoint (`runChecks`, `parseProbeFile`); CLI `retrieval-mcp-check` |
| `@nymproject/retrieval-indexer/store-checks` | freshness and coverage of each producer's shards (`storeChecks`, `githubCommits`, `formatCoverage`) |

Internals: [docs/how-it-works.md](docs/how-it-works.md) explains the flow, the store write and the search, and [docs/api.md](docs/api.md) lists each export with its signature.

## Embedding providers

A provider is `{ name, model, dim, embed() }`. Three ship with the package:

- `voyageProvider({ apiKey })`: Voyage AI, the default for a public store.
- `selfHostedProvider({ url, model, dim })`: any OpenAI-compatible `/v1/embeddings` endpoint (text-embeddings-inference, Ollama, vLLM, LocalAI, llama.cpp). Use this for a private store whose content cannot go to a third-party API. Set `queryInstruction` for instruction-tuned models.
- `mockProvider()`: deterministic vectors for tests, no network.

Index and query must use the same model; the store records the model per modality and rejects a vector of the wrong dimension.

## Example

```ts
import { Client } from 'pg';
import { chunkCodeFile } from '@nymproject/retrieval-indexer/code-chunker';
import { voyageProvider, embedQuery } from '@nymproject/retrieval-indexer/embed';
import { indexShard, storeConnection } from '@nymproject/retrieval-indexer/store';
import { search } from '@nymproject/retrieval-indexer/search';

const db = new Client(storeConnection(process.env.DATABASE_URL!, process.env.DATABASE_CA_CERT));
await db.connect();

const provider = voyageProvider({ apiKey: process.env.VOYAGE_API_KEY! });

const chunks = await chunkCodeFile(sourceText, 'src/lib.rs', {
  repo: 'my-repo',
  source: 'my-repo-code',
  github: 'https://github.com/org/my-repo/blob/main',
});
await indexShard(db, { repo: 'my-repo', modality: 'code', chunks, provider });

const queryVector = await embedQuery('how do I open a connection', provider);
const hits = await search(db, 'code', queryVector, { topK: 6 });
```

The example needs a migrated store (see [Schema and migrations](#schema-and-migrations)).

`storeConnection(url, ca?)` returns the pg options for a store. For a store with a private CA, pass the CA as PEM text and leave `sslmode` and `sslrootcert` out of the URL. Without a CA, the URL must set `sslmode`, for example `sslmode=disable` for a local store. Pass a single `pg.Client` (or PGlite), never a `pg.Pool`: the store runs `begin`, an advisory lock, and `commit` on one connection, which a pool does not guarantee.

## Set up a store

1. As the server admin, connected to the default database, run `bootstrap/init.sql`. It creates the `codex` database, the owner `retrieval_ddl`, the roles `retrieval_writer` and `retrieval_reader`, and their default privileges. Replace the placeholder passwords with `\password <role>`.
2. Apply the schema with the `store-migrate` workflow (see [Schema and migrations](#schema-and-migrations)).
3. As `retrieval_ddl`: `grant delete on chunks to retrieval_writer;`. A write run deletes the chunks that left a shard.
4. As the server admin: `alter role retrieval_reader connection limit 20;`.

Each connection string ends in the store database (`/codex`), not the server's default database. A managed server's console URI often ends in `/defaultdb`.

## Schema and migrations

The schema is the SQL files in `migrations/`, applied in file order. [node-pg-migrate](https://github.com/salsita/node-pg-migrate) applies them to a shared store and records each applied file in the store's `pgmigrations` table, so a later run applies only the new files.

To migrate a shared store, run the `store-migrate` workflow (Actions, then "Run workflow"). Give it a GitHub Environment that holds `PG_URL` (the owner role, at the direct Postgres address, not a PgBouncer pooler) and, optionally, `PG_CA_CERT`. Run it with `dry_run` first to list the pending files. A dry run applies no migration, but it still takes node-pg-migrate's lock, and on a store that was never migrated it creates the empty `pgmigrations` table. From a machine with access to the database:

```
DATABASE_URL=postgres://... pnpm migrate up --dry-run
DATABASE_URL=postgres://... pnpm migrate up
```

Each run logs `Can't determine timestamp for 0001`. node-pg-migrate expects a timestamp prefix, and when it finds a plain number it logs this line and orders the files by that number. Nothing is wrong.

`ensureSchema(db)` applies the same files to a PGlite or throwaway local store, which is what the tests use. It records nothing, so do not use it on a shared store.

Rules for a new migration:

- Write the file by hand and name it with the next four-digit number, for example `0002_edges.sql`. Do not use `pnpm migrate create`: it names the file with a timestamp, which sorts after every numbered file, so node-pg-migrate refuses to apply a numbered file written after it.
- Put its statements under `-- Up Migration`.
- Put only `.sql` files in `migrations/`. node-pg-migrate loads any other file as a JavaScript migration, and `ensureSchema` throws on it.
- End each statement with a semicolon at the end of a line. `ensureSchema` splits on that, because PGlite runs one statement per query.
- If it adds a table, say in the file which grants the writer and reader roles need. The person who runs the migration runs those grants after it. By default (`bootstrap/init.sql`), a new table gives the reader `select` and the writer `select`, `insert` and `update`. Name any other grant, such as `delete`, in the file.
- Once a file is applied to a store, do not change it. Write a new file.

## Check a deployed MCP endpoint

`retrieval-mcp-check <mcp-url> <probe file or URL>...` runs probe files against a deployed MCP server and exits 1 when a check fails. A probe file that does not load or parse is a failed check, and the other files still run. A Vercel preview needs its bypass token in `$BYPASS`.

Each producer keeps its probe file beside its index roots, so one pull request changes a root and its probe. A probe file (format version 1) is JSON:

```json
{
  "version": 1,
  "name": "nym",
  "tools": ["get_section", "search_code", "search_docs"],
  "probes": [
    { "group": "Retrieval", "label": "finds the SOCKS5 setup", "tool": "search_docs", "args": { "query": "run a socks5 client" }, "match": "socks5|SOCKS5" },
    { "group": "Index coverage", "label": "smolmix", "tool": "search_code", "args": { "query": "Tunnel new_with_ipr", "topK": 8 }, "path": { "repo": "nymtech/nym", "path": "smolmix" } }
  ]
}
```

| Field | Check |
|---|---|
| `tools` | `tools/list` returns exactly these names, and each description has 20 characters or more |
| `match` | Each regex matches the tool's text |
| `notMatch` | The regex does not match |
| `isError` | The result is (or is not) an MCP error result |
| `path` | A hit links to a file at or under `path` in `repo`: `github.com/<repo>/blob/<ref>/<path>/` |
| `roundTrip` | `get_section` resolves the first anchored URL in the text |
| `advisory` | A failure is a note and does not fail the run |

A probe needs at least one of `match`, `notMatch`, `isError`, `path` or `roundTrip`. Each run also checks the transport once: a single `Accept` type is refused with 406, and `GET` with 405.

### Store checks

A probe file can also declare what its producer writes to the store:

```json
"store": { "repo": "nym", "github": "nymtech/nym", "tracks": { "docs": { "branch": "develop" }, "code": { "release": "latest" } }, "roots": ["sdk/rust", "smolmix"] }
```

| Field | Meaning |
|---|---|
| `repo` | The `repo` of the producer's shards |
| `github` | The GitHub repository the shards are built from, `owner/name` |
| `tracks` | `{ "branch": "<name>" }`: the shards are built from the branch's head. `{ "release": "latest" }`: from the newest published release. One of these applies to every shard of `repo`. For shards that track different commits, give one for each modality: `{ "docs": ..., "code": ... }`. A shard whose modality has no value fails |
| `roots` | The code roots the write walks. Keep it equal to the producer's own list: its dry run checks this |

With `$RETRIEVAL_STORE_READ_URL` (a read-only role) and `$RETRIEVAL_STORE_CA_CERT` set, `retrieval-mcp-check` also runs these checks for each file with a `store` block. It reads the tracked commit from the GitHub API, with `$GITHUB_TOKEN` when it is set.

| Check | Fails when |
|---|---|
| Freshness | A shard's `source_rev` is not the tracked commit, and that commit is more than 2 hours old (the branch head's committer date, or the release's publish time). A younger commit gives a note, because its write may still run. A push of older commits keeps their old committer date, so it can fail before its write ends |
| Coverage | A declared root holds no code chunks, a chunk is under no declared root, or a shard has no chunks |

The run summary gets a coverage table: the chunk count of each shard and root. A store error is printed by its code only (`ECONNREFUSED`, `28P01`), because a driver message can name the host.

| Producer | Shards | Written | Probe files |
|---|---|---|---|
| `nymtech/nym` | `nym/docs` | each push to `develop`, which nym.com/docs is built from | `documentation/mcp-probes/server.json`, `documentation/mcp-probes/retrieval.json` |
| `nymtech/nym` | `nym/code` | each published `nym-binaries-v*` release, links at the tag | the same |
| `nymtech/nym` | `nym-ts/code` (the npm packages, their examples and their wasm) | each push to `develop`, which releaserd publishes the npm packages from, links at `develop` | `documentation/mcp-probes/retrieval-ts.json` |
| `nymtech/nym-vpn-client` | `nym-vpn-client/docs`, `nym-vpn-client/code` | each published `nym-vpn-v*` release, links at the tag | `.github/indexer/mcp-probes.json` |

The `mcp-checks` workflow runs every producer's probe file, and the store checks, against `https://nym.com/docs/api/mcp` each day, on a dispatch, on a push to `main`, and on each pull request. It blocks no other repository. Outside pull requests, each run sends a Zulip direct message when the `ZULIP_*` secrets are set. A failing run's message lists the first 10 failing checks and links the guide to fix them. A passing run's message says that the checks pass, so a day with no message means that the workflow did not run. The server can be self-hosted: see the workflow file for its CA, the runner, and the masking of its host name.

When a check fails, follow [Fix a failing MCP check](docs/fix-failing-checks.md). It gives the cause and the fix for each failure message.

## Index a new repository

A public repository becomes searchable through the docs MCP server (`search_code`, `search_docs`) when its own CI writes its shards to the public store. `nymtech/nym-vpn-client` is the template: copy its `.github/indexer/` and its two workflows, then change the names and roots. Only public content goes in the public store.

1. **Add the indexer.** Copy `.github/indexer/` from nym-vpn-client: `index.mts`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `tsconfig.json`. In `index.mts`, set `REPO` to the repository name and `ROOTS` to the top-level source folders to index. Chunk ids start with `REPO`, so they cannot collide with another producer's. Keep the models: `voyage-code-3` for code and `voyage-3-large` for docs, the models the MCP route embeds queries with. In `package.json`, pin the newest release tag of this package (`github:nymtech/retrieval-indexer#v<version>`), then run `pnpm install` in `.github/indexer`.

2. **Dry-run it.** From `.github/indexer`, run `node index.mts --dry-run`. It walks, chunks and checks the gates, and writes nothing. It fails on a source language that the package does not chunk and that is not on the accepted-drop list, and on a root that gives no chunks. Fix each one, or remove the root.

3. **Write the probe file.** In `.github/indexer/mcp-probes.json` (format above), give each root a `path` probe whose query names a symbol that only that root defines, and add a docs probe. The dry run fails when a root has no probe, or a probe is outside `ROOTS`. Add a `store` block (see Store checks) with `ROOTS` as its `roots` and the ref the write tracks.

4. **Choose when it writes.** A docs shard for a published docs site follows the branch the site is built from, on each push (nym's docs follow `develop`). Code, and docs that users read with a release, follow the newest published release, with links at the tag (nym's code, and both nym-vpn-client shards). Keep the matching `on:` block and guard step of `cd-retrieval-store.yml`. When the shards follow different commits, write each in its own job with its own concurrency group, as nym's `cd-retrieval-store.yml` does, and give `tracks` one value for each modality. `ci-retrieval-indexer.yml` runs the type check and the dry run on each pull request, with no secrets.

5. **Set the secrets and the variable** in the repository's Actions settings. This needs admin on the repository.

   | Name | Kind | Value |
   |---|---|---|
   | `RETRIEVAL_STORE_WRITE_URL` | secret | The `retrieval_writer` connection string, ending in `/codex`, with no `sslmode` or `sslrootcert` |
   | `RETRIEVAL_STORE_CA_CERT` | secret | The store's CA certificate as PEM text, not base64 |
   | `VOYAGE_API_KEY` | secret | The Voyage key |
   | `RETRIEVAL_STORE_ENABLED` | variable | `1`. Nothing writes until it is set |

6. **Merge, then run the first write.** Dispatch `cd-retrieval-store` (`gh workflow run cd-retrieval-store.yml -R nymtech/<repo> --ref <default branch>`). The first run embeds every chunk. Its last step runs the probe file against nym.com.

7. **Register it here.** Add the probe file's raw URL to the `mcp-checks` workflow and a row to the producer table above, in one pull request to this repository.

8. **Name it in the MCP server.** In `nymtech/nym`, add the repository to the `search_code` and `search_docs` descriptions (`documentation/docs/lib/mcp/tools.ts`) and to the coverage on the use-with-ai pages.

## Push OpenSpec specifications to codex

A producer keeps its specifications in `openspec/specs/<spec>/spec.md`, and each requirement title starts with its number: `### Requirement: NYM-REQ-00001 — <title>`. The record of a requirement has the id `<repo>/openspec/<number>`, so a title edit keeps the id. The producer's own tooling gives the numbers. This package reads them and never assigns one.

codex takes two sources from a producer: OpenSpec (`openspec/specs/`) and the specifications tree (`docs/specs/`, [below](#specifications-tree)). `retrieval-openspec push` writes each source that the producer has into a codex checkout, in one push:

```sh
retrieval-openspec push --target <codex checkout> --manifest .nym-codex/manifest.json
```

| Path in codex | Content |
|---|---|
| `openspec/<repo>/specs/<spec>/spec.md` | Each spec file as it is. The folder is replaced in full, so a deleted spec leaves codex |
| `records/<repo>/openspec.jsonl` | One record for each requirement, sorted by id. The folder is replaced in full. The CLI writes no `refs`; a producer that has authored edges from its requirements passes them to `writeOpenspec` |
| `specifications/<repo>/` | A copy of `docs/specs/`. The folder is replaced in full |
| `snippets/<repo>/manifest.json` | `repo` and `github` from the producer manifest, `commit` (HEAD), and `enforced`. Written for every producer, because `publish` and the codex checks read the commit from it |

The producer manifest is a JSON file with `repo`, `github` (the repository's `https://github.com/` URL) and `enforced`, a list of requirement ids that the producer enforces. `--manifest` is a path inside the producer repository (`--root`, by default the repository of the current folder). `--target` is a path from the current folder. The push refuses uncommitted changes to `openspec/specs/`, `docs/specs/` or the manifest, because the codex manifest names HEAD. It fails when the producer has neither source. When the producer has only one, the push removes the codex paths of the other (`openspec/<repo>/specs/` and `records/<repo>/`, or `specifications/<repo>/`), so a source that the producer deletes leaves codex. It writes nothing when `docs/specs/` has an error (see the next section), or when a spec has an error:

| Error | Fix |
|---|---|
| A title with no number, or a malformed one | Run the producer's id tool, or correct the title to `<PREFIX>-REQ-NNNNN — <title>` (a space, an em dash, a space) |
| A number in two requirements | Give one of them a new number |
| A spec with no `## Requirements` section or no requirement, or no spec at all | Add one, or remove the spec |
| A heading that names a requirement but does not start with `### Requirement: ` | Correct the heading |
| A code fence that never closes | Close it. The parser reads no requirement after an open fence |
| An enforced id that names no requirement | Correct the id or remove it from the list |

`retrieval-openspec check --root <codex checkout>` runs in codex. For each `openspec/<repo>/specs/`, it builds the records again with the enforced list of `snippets/<repo>/manifest.json`, and fails when `records/<repo>/openspec.jsonl` is missing, is not sorted by id with one record on each line, or differs in any field but `refs`. Each `refs` must be a list of `{ id, rel }`; the codex archive check validates their targets. It also fails on a `records/<repo>/` with no specifications, and on a `--root` that is not a folder. A codex with no `openspec/<repo>/specs/` passes, and the command says that it checked nothing. Then it checks each `specifications/<repo>/` that `.github/snippet-owners.json` gives to a producer, as the next section describes. Both commands exit 1 on an error.

A producer that also pushes other records calls `writeOpenspec` from its own push script, and writes its manifest itself.

### Specifications tree

`codex/taxonomy/` in codex defines the tree. Each producer keeps it in `docs/specs/`, and the push copies it to `specifications/<repo>/`. The id of a file is `<repo>/<path under docs/specs/, no extension>`.

```sh
retrieval-openspec specs init [--root <repo root>]               # writes the stub README into each leaf section that does not exist
retrieval-openspec specs check --repo <name> [--root <repo root>] # checks docs/specs/ as the push does
```

| Rule | Error when |
|---|---|
| Tree | The root holds a file other than `README.md` (the hub) or a directory other than `intent/`, `structure/` and `behaviour/`. A part or a group holds a file, or a directory that is not one of its sections. A section is missing |
| Leaf | A leaf section is empty, or holds the stub README beside other files. A leaf can hold folders, for example `behaviour/components/<component>/README.md` |
| File type | A file is not `.md`, has no sibling `.md` with the same stem in its folder, and is not an image (`.png`, `.jpg`, `.svg`) that a page of its leaf links |
| Frontmatter | A field other than `master` and `refs`. A `master` that is not one id, or that names this producer. A `refs` entry that is not `{ id, rel }`, or a `rel` outside `cites`, `relates-to`, `depends-on`, `realises`, `specialises`, `observes`, `mitigates`, `assessed-against` |
| Id (codex only) | A page id that is also the id of a record in `records/*/` or `snippets/*/` |

Targets give warnings, never errors. In a producer, the check looks up only a target in the producer's own tree (`<repo>/intent/`, `<repo>/structure/`, `<repo>/behaviour/`), because the other ids are in codex. In codex, a target must be a page or a record id. A `master` in another leaf section than its page also gives a warning. `leafOf(id)` gives the leaf section of an id, for a page that sits below its leaf.

### Publish to codex from CI

`retrieval-openspec publish` takes a codex checkout that a push wrote into, and puts the push on codex `main`. A producer runs it in CI after a merge to its default branch:

```sh
GH_TOKEN=<codex token> retrieval-openspec publish --target <codex checkout> --repo <repo>
```

| Step | What it does | Stops when |
|---|---|---|
| Public list | Reads `.github/snippet-owners.json` at the checkout's HEAD | `<repo>` owns no `visibility: public` path. It pushes nothing |
| Manifest | Reads `snippets/<repo>/manifest.json` from the working tree | `repo` is not `<repo>`, `github` is not `https://github.com/<owner>/<name>`, or `commit` is not a full commit. It pushes nothing |
| Ancestor | Reads `snippets/<repo>/manifest.json` at HEAD and asks the GitHub compare API whether that commit is an ancestor of the new one | The commit is not an ancestor. It pushes nothing. When HEAD already holds the new commit, it exits 0 with no push |
| Commit | Commits the working tree, with the message `<repo> <commit>` | The working tree changes a path that `<repo>` does not own. It pushes nothing |
| Branch | Pushes the commit as `push/<repo>/<commit>` | |
| Checks | Polls the GitHub Actions runs of the commit (push event) and their jobs until the jobs `archive` and `owned-paths` complete, every 10 seconds for up to 8 minutes. It reads workflow runs, not check runs: a fine-grained token cannot read check runs, and only GitHub Actions creates workflow runs, so another app's check runs do not count | A job fails, does not complete, or the API fails 3 times in a row |
| Fast-forward | Pushes the same commit to `main` with no force | `main` refuses the push and has not moved |
| Retry | When `main` moved, reads the public list on the new `main` again, cherry-picks the change onto it and goes back to Branch, up to 3 tries | `<repo>` left the public list, a pick conflicts, or the third try fails |

It deletes the push branch at the end, whether it passed or failed. It opens no pull request, because GitHub keeps the `refs/pull/*` ref of a pull request after its branch is deleted.

| Requirement | Reason |
|---|---|
| The checkout is of codex `main` | `publish` commits on HEAD and pushes that commit to `main` with no force. Only a commit on top of `main` is a fast-forward |
| The remote is HTTPS | `publish` gives `GH_TOKEN` to git as an HTTP header (`http.https://github.com/.extraheader`), which git sends only over HTTPS. An SSH deploy key would be a second secret, because the workflow runs and the compare call need a token. A token also has a Workflows permission to leave out, which a deploy key does not |
| The checkout has a git identity | `git commit` fails without `user.name` and `user.email`, and a CI runner has none |
| The checkout stores no credential (`persist-credentials: false`) | By default `actions/checkout` writes its token into the checkout's `.git/config`. The producer's push, and the dependencies it loads, run before `publish` and could read it there |
| `publish` loads no third-party module | `GH_TOKEN` is in the process environment of `publish`, so each module that it loads can read it |
| `GH_TOKEN` can push to codex, read its Actions runs, and compare commits in the producer repository | These are the push, the Checks step and the Ancestor step |
| `GH_TOKEN` cannot write check runs or commit statuses | The codex ruleset accepts a commit when `archive` and `owned-paths` pass. A token that can write them could pass its own commit. The ruleset also requires both checks from the GitHub Actions app |

Run one publish at a time for each producer, with a concurrency group. Two producers can publish at the same time: a cherry-pick does not conflict, because each producer changes only its own paths.

## Add a producer

A producer is a public repository that pushes to codex. codex lists four: `nym`, `nym-vpn-client`, `nym.com` and `nym-vpn-api`.

1. **Write the tree.** Run `retrieval-openspec specs init` at the top of the repository. Write `docs/specs/README.md` from the hub template in `codex/taxonomy/README.md`. Replace the stub of each section that has content with its pages. Run `retrieval-openspec specs check --repo <name>`.
2. **Write the producer manifest.** `.nym-codex/manifest.json`: `{ "repo": "<name>", "github": "https://github.com/<owner>/<name>", "enforced": [] }`.
3. **Get on the codex public list.** A codex pull request adds `snippets/<name>/` and `specifications/<name>/` to `.github/snippet-owners.json`, each with `"owner": "<name>"` and `"visibility": "public"`. With OpenSpec, it also adds `openspec/<name>/` and `records/<name>/`. A repository that is not public pushes nothing.
4. **Add the secret.** `CODEX_PUSH_TOKEN`: a fine-grained token for codex only, with Contents read and write and Actions read, and no Workflows or Commit statuses write.
5. **Add the workflow.** On a push to the default branch that changes `docs/specs/**`, `openspec/specs/**` or the manifest:

```yaml
concurrency: { group: codex-push, cancel-in-progress: false }
permissions: { contents: read }
steps:
  - uses: actions/checkout@v6
    with: { persist-credentials: false }
  - uses: actions/checkout@v6
    with: { repository: nymtech/codex, token: "${{ secrets.CODEX_PUSH_TOKEN }}", path: codex, persist-credentials: false }
  - run: npx -y -p github:nymtech/retrieval-indexer#v0.9.1 retrieval-openspec push --target codex --manifest .nym-codex/manifest.json
  - run: |
      git -C codex config user.name "github-actions[bot]"
      git -C codex config user.email "41898282+github-actions[bot]@users.noreply.github.com"
      npx -y -p github:nymtech/retrieval-indexer#v0.9.1 retrieval-openspec publish --target codex --repo <name>
    env: { GH_TOKEN: "${{ secrets.CODEX_PUSH_TOKEN }}" }
```

Run `specs check` on each pull request that changes `docs/specs/**` too. `nym-vpn-client` (`.github/workflows/cd-codex-push.yml`, with the package pinned in `.github/indexer/`) and `nym` (`.github/workflows/codex-push.yml`) are worked examples.

## Develop

```
pnpm install
pnpm test        # vitest, PGlite-backed, no server needed
pnpm typecheck   # tsc, strict
pnpm build       # dist/
```

## Licence

Apache-2.0.
