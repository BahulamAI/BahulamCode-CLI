# Knowledge Engine V2 local source preview

V1 remains the default. The trusted local owner can select V2 Code or V2 Text Project Context with a separate canonical profile. This preview runs from the source checkout on the qualified Windows AMD64 environment. The existing npm archive excludes the worker.

## Install the qualified runtime

Use Git, Node and the checkout's locked npm dependencies. Use uv with CPython 3.12.16 and SQLite FTS5. Keep the runtime environment, downloads, cache, working directory and temporary files outside the admitted project. The Python worker has its own lock and runs as the current OS user.

```powershell
npm ci
uv --no-config sync --project worker --locked --no-build --no-install-project --default-index https://pypi.org/simple
```

Set `UV_PROJECT_ENVIRONMENT`, `UV_CACHE_DIR` and the temporary directory to approved workspace-local paths. Set `UV_PYTHON_DOWNLOADS=never` when using an already provisioned interpreter. With the exact wheels already cached, add `--offline`. The lock pins Tokenizers 0.21.4 and its Python dependencies. Code compiler navigation requires TypeScript 5.8.3 from the npm registry. Point the owner profile at the installed TypeScript package directory. No package or asset download occurs during retrieval.

Provision the WordPiece tokenizer JSON from [BAAI/bge-small-en-v1.5 at the pinned revision](https://huggingface.co/BAAI/bge-small-en-v1.5/tree/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a). Verify SHA-256 `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66`. Keep the asset local. The worker uses it without padding, truncation or special-token insertion.

## Authorize a local project

The trusted owner creates a JSON profile outside the canonical admitted checkout. Use exact absolute paths for the canonical `projectRoot`, workspace `runtimeDirectory`, Python `interpreter`, installed worker `script` and the executables or assets in `tools`. Specify `version` as `v2`, the exact resolved Git commit in `revision`, a stable `repository` label and the SHA-256 of `worker/knowledge_v2_worker/__main__.py` as `expectedBuild`. Tool keys are `git`, `node`, `typescript` and `tokenizer`. Use module `code` for the Code profile. Set `module` to `text-project-context` and list the applicable `index` or `retrieve` operation for the Text profile.

Run from the admitted project using absolute paths for the CLI and profile:

```powershell
node $cli --knowledge-v2-profile $codeProfile workbench code-index
node $cli --knowledge-v2-profile $codeProfile --local -p 'Where is the requested symbol defined?'
node $cli --knowledge-v2-text-profile $textProfile workbench text-index
node $cli --knowledge-v2-text-profile $textProfile text-search --exact README.md 1
node $cli --knowledge-v2-text-profile $textProfile --local -p 'What does the project requirement say?'
```

The index operations use committed Git content. Code and Text occupy separate versioned generation roots. Code supplies scoped search, navigation and graph tools to the local agent. Text supplies bounded quoted evidence to the model with an empty tool set. Headless Text uses loopback Gateway and backend addresses. The same-user worker applies a project authorization boundary. OS-level sandboxing is outside the preview. Managed execution, browser relay, Workbench delegation, unified retrieval, Configuration Context and Dynamic Memory are outside this scope.

## Verify

Run `npm test` and invoke `node --test --test-concurrency=1 src/context/knowledge-engine.test.mjs src/context/v2/admission.test.mjs src/context/v2/worker-client.test.mjs src/context/v2/code.test.mjs` directly. The worker suite uses a qualified interpreter supplied by `BAHULAM_TEST_WORKER_PYTHON`. The full Code oracle test uses the separately provisioned synthetic Git fixture and configuration at `BAHULAM_TEST_CODE_PROFILE`. Inspect skips. Verify the exact Text lookup against an authorized pinned fixture before enabling local headless use.
