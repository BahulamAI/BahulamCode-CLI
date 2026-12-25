# Original V2 in the CLI process

V2 retains the original author's indexing and retrieval algorithms. The CLI now
loads their Node port in its own process. V2 is now the default for ordinary
`search_code`; V1's indexing implementation and graph commands remain available
and unchanged. V2 does not import V1's BM25, retriever, symbol
indexer or graph indexer.

## Default search of working files

The workspace adapter captures the registered folder's current files into a
private Git object store. It includes uncommitted edits and eligible untracked
files, refreshes on every search, and does not change the source repository's
index, branches or commits. Subdirectories and standalone documentation folders
work without requiring a `.git` directory at their root. Git ignore rules are
respected; symlinks, instruction files, environment files, secret directories,
binary files and generated/dependency directories are excluded.

- `search_code` uses V2 Code for code projects and V2 Text for documentation-only
  roots. `path` and `include` narrow the snapshot before ranking.
- `search_project_context` uses V2 Text for Markdown/text in mixed projects. It
  accepts a query or an exact `path` and `line`.
- Results carry `source: working-files` and a private `snapshot` ID. This is **not
  a repository commit**. Paths and line ranges refer to captured working content.
- The entire returned evidence envelope is limited to 3,000 pinned WordPiece
  tokens, including metadata. Overlapping source lines are removed. Omitted
  evidence is reported; large fenced blocks can be omitted as whole passages.
- Normal editing, plugins and graph tools remain available. Default local-agent
  turns no longer inject the old unbounded V1 chunks before tool selection.

Use `BAHULAM_SEARCH_ENGINE=v1` to restore legacy search for a process, or pass
`engine: v1` to an individual `search_code` call. V1 graph/index APIs and
`workbench code-index` remain independent; the V2 search default does not replace
their language support or dependency-tracing behavior. PDF/attachment ingestion
still belongs to the V1 index; use explicit V1 search for those extracted chunks.

Source snapshot objects and their source-root mapping are stored at
`$BAHULAM_HOME/projects/<working-root-hash>/workspace-v2/<filter-hash>/`.
The original V2 generation store uses the private snapshot-root hash under
`projects/<snapshot-root-hash>/indexes/v2/`. Original committed V2 profiles retain
their existing storage paths and authorization. Snapshot history currently grows
with changes; automatic cache retention/garbage collection is not implemented.

This path requires Node 22.21 or newer and Git. It uses the same original V2
engines inside Node; Git is a storage/ignore-parser subprocess, not a retrieval
worker. Repository hooks, filters and fsmonitor helpers are not run. Inputs are
limited to 4,000 files / 48 MiB, with 2 MB per file. Files that change during
retrieval cause a retry error rather than being presented as current evidence.

The [working-file comparison](knowledge-v2-workspace-comparison.json) exercises
the actual tool on the PRDs directory. It compares V1's existing unbounded output
with V2's bounded output, not equal-budget answer quality. Run it with:

```sh
node scripts/compare-workspace-search.mjs /path/to/docs docs/knowledge-v2-workspace-comparison.json
node --test src/context/v2/workspace-search.test.mjs
```

## What is preserved

| Original V2 behavior | Node implementation |
| --- | --- |
| Committed Git sources, admission policy, 60-line windows with 48-line stride | `node/source.mjs` |
| Field-weighted BM25, identifier/path boosts, focused ranking and overlap diversification | `node/code-ranking.mjs` |
| TypeScript 5.8.3 definitions, references, resolved calls and import graph | Original `compiler.cjs` function, exported and called in process |
| Python definition discovery | Python grammar in the same Node process, with traversal adapted to original `ast.walk` ordering |
| Source hashes, blob IDs, verified citations, complete-group packing and required-role priority | `node/code-packing.mjs` |
| Pinned BERT WordPiece token counting | `node/tokenizer.mjs`, original tokenizer asset and normalization rules |
| Heading/fence-aware Text spans, Text BM25, FTS5 encoding and exact span selection | `node/text-index.mjs` |
| Text SQLite schema, source metadata, revision changes and reuse | Original schema and ported Text index operations |
| Project authorization, versioned publication and generation checks | Existing admission and generation store |

The original Python sources remain under `worker/` for comparison. Production
V2 entry points do not import or start that worker. Git is still used to read
committed objects; repository code, hooks and checkout filters are not executed
by V2 indexing. Temporary Text SQLite files are data files, not worker runtimes.

## Explicit committed-revision profiles

This preview was validated on macOS with Node 22.21. Text requires Node's built-in
SQLite with FTS5. Windows and Linux have the same Node code path, but were not run
in this validation. Indexing and compiler analysis currently run synchronously
inside the CLI; the original process-kill timeout is not an in-process cancellation
mechanism. Input file and byte limits remain enforced.

Create a trusted profile outside the admitted checkout:

```json
{
  "version": "v2",
  "module": "code",
  "projectRoot": "/canonical/path/to/repo",
  "repository": "owner/repo",
  "revision": "FULL_COMMIT_OBJECT_ID"
}
```

From that repository, invoke the installed CLI entry point:

```sh
node /path/to/bahulam-code/src/terminal/main.mjs --knowledge-v2-profile /path/to/code-profile.json workbench code-index
```

For Text, set `module` to `text-project-context` and add
`"operations": ["index", "retrieve"]`. Then run:

```sh
node /path/to/bahulam-code/src/terminal/main.mjs --knowledge-v2-text-profile /path/to/text-profile.json text-index
node /path/to/bahulam-code/src/terminal/main.mjs --knowledge-v2-text-profile /path/to/text-profile.json text-search --exact README.md 1
```

Profiles do not need Python, worker-script, worker-build, runtime-directory or
external TypeScript paths. The compiler and pinned tokenizer asset are included
with CLI dependencies/files. A trusted `tools.tokenizer` override is still
accepted only when its bytes match the original pin.

## Storage compatibility

V2 retains the existing paths under
`$BAHULAM_HOME/projects/<project-hash>/indexes/v2/` (normally `~/.bahulam`):

- `code/`: `code.json` generations, including committed blobs and compiler data.
- `text/project-context/`: `text.sqlite3` and `text.json` generations.

The port can restore artifacts from the pinned original V2 Code build and Text
schema. Source identity and generation integrity are revalidated. New Code
artifacts carry a Node implementation build hash. The discarded V1-based V2
prototype's BM25/chunks artifact layout is not accepted as an original V2 index.
Do not delete or overwrite V1 indexes to activate V2.

## Validation and limits

The differential suite compares the port to the unchanged original algorithm
modules: source fingerprints, chunk IDs, compiler records, ranked groups, full
packed results, citations, delivered text, exact pinned-token counts and graph
responses. It also checks restoring original Code/Text artifacts, Text revision
reuse, authorization revocation, V1 storage isolation and CLI profiles without
worker configuration. The tokenizer corpus includes 778 Unicode/control/special
token cases.

The development reference interpreter used for these checks is CPython 3.12.9
with Tokenizers 0.21.4. The oracle calls the original algorithm objects directly;
it bypasses the worker's Windows startup and exact CPython 3.12.16 launch gate.
This is algorithm-output validation, not a rerun of that qualified worker setup.
The Python grammar adapter and Unicode implementation require broader corpus
testing before claiming equivalence for every supported input.

```sh
BAHULAM_V2_REFERENCE_PYTHON=/path/to/reference/python node --test --test-concurrency=1 src/context/v2/node/port.test.mjs
BAHULAM_V2_REFERENCE_PYTHON=/path/to/reference/python node scripts/compare-original-v2-node.mjs . docs/knowledge-v2-node-parity.json
node scripts/compare-knowledge-v1-v2.mjs . docs/knowledge-v1-v2-comparison.json
```

Without the reference interpreter, differential checks are explicitly skipped.
The comparison scripts use isolated temporary index homes and the same committed
source. The V1/V2 benchmark applies the same 3,000-token budget and pinned
tokenizer to both outputs. V1 packing is benchmark-only; it does not modify V1.
Each engine keeps its original source admission and ranking behavior.

These are retrieval comparisons. They do not establish LLM answer quality,
provider-billed token savings, live A2A synthesis parity, or the earlier reported
71% reduction. That number came from the superseded prototype with unequal
context budgets and is not a result for this port.
