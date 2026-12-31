/**
 * Shared Code agent tool profile (Phase 1 + Phase 2).
 *
 * Single source of truth for the built-in tool catalogue exposed by LocalAgent
 * (regular `--local` Code sessions AND profile-inheriting Workbench workers).
 * Specialist delegation tools (`delegate`, `explore`, `plan`, `debug`,
 * `refactor`, `verify`) are intentionally excluded for now.
 */

import { CLI_INFO_SCHEMA } from './cli-info.mjs';
import { QueryCodeGraphTool } from '../tools/query-code-graph.mjs';
import { MultiEditTool } from '../tools/multi-edit.mjs';
import { NotebookEditTool } from '../tools/notebook-edit.mjs';
import { TodoWriteTool } from '../tools/todo-write.mjs';
import { RememberTool } from '../tools/remember.mjs';
import { WebFetchTool } from '../tools/web-fetch.mjs';
import { WebSearchTool } from '../tools/web-search.mjs';
import { LspTool } from '../tools/lsp.mjs';
import { EnterWorktreeTool } from '../tools/enter-worktree.mjs';
import { ExitWorktreeTool } from '../tools/exit-worktree.mjs';
import { ReadMcpResourceTool } from '../tools/read-mcp-resource.mjs';
import { WriteProjectTool } from '../tools/write-project.mjs';

export const CODE_PROFILE_ID = 'code-default';
export const CODE_READONLY_PROFILE_ID = 'code-read-only';

export const SUPPORTED_CODE_PROFILES = Object.freeze([
    CODE_PROFILE_ID,
    'bahulam-code',
    CODE_READONLY_PROFILE_ID,
]);

function fromToolModule(tool, nameOverride = null) {
    return {
        name: nameOverride || tool.name,
        description: tool.description || '',
        input_schema: tool.inputSchema || { type: 'object', properties: {} },
    };
}

/**
 * Full shared Code built-in tool schemas (backed 1:1 by tool-executor.mjs).
 * Excludes specialist delegation (`delegate`, `explore`, `plan`, `debug`, `refactor`, `verify`).
 */
export const CODE_PROFILE_TOOL_SCHEMAS = Object.freeze([
    CLI_INFO_SCHEMA,
    {
        name: 'shell',
        description: 'Run one non-interactive shell command and return stdout/stderr. Command substitution (backticks, $()) is allowed but triggers a user-approval prompt; prefer plain commands when equivalent.',
        input_schema: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'The command to execute. Backticks/$() are allowed (user approval required); use them when splitting would be awkward.' },
                timeout: { type: 'number', description: 'Timeout in milliseconds (default: 120000)' },
            },
            required: ['command'],
        },
    },
    {
        name: 'read_file',
        description: 'Read a file and return its contents. Supports line ranges for large files.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_path: { type: 'string', description: 'Path to the file (relative to project root)' },
                offset: { type: 'number', description: 'Start line number (1-based, optional)' },
                limit: { type: 'number', description: 'Number of lines to read (optional)' },
            },
            required: ['file_path'],
        },
    },
    {
        name: 'read_files',
        description: 'Read multiple files at once (batch). More efficient than multiple read_file calls.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_paths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Array of file paths to read',
                },
            },
            required: ['file_paths'],
        },
    },
    {
        name: 'write_file',
        description: 'Create or overwrite a file with the given content. Parent directories are created automatically.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_path: { type: 'string', description: 'Path to the file (relative to project root)' },
                content: { type: 'string', description: 'The full file content to write' },
            },
            required: ['file_path', 'content'],
        },
    },
    fromToolModule(WriteProjectTool, 'write_project'),
    {
        name: 'edit_file',
        description: 'Search for a string in a file and replace it. The search string must match exactly, including whitespace.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_path: { type: 'string', description: 'Path to the file' },
                search: { type: 'string', description: 'Exact string to find in the file' },
                replace: { type: 'string', description: 'Replacement string' },
                replace_all: { type: 'boolean', description: 'Replace every occurrence instead of only the first match' },
            },
            required: ['file_path', 'search', 'replace'],
        },
    },
    fromToolModule(MultiEditTool),
    fromToolModule(NotebookEditTool),
    {
        name: 'delete_file',
        description: 'Delete a file from the project.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_path: { type: 'string', description: 'Path to the file to delete' },
            },
            required: ['file_path'],
        },
    },
    {
        name: 'get_file_info',
        description: 'Get file metadata: size, modification time, type, permissions.',
        input_schema: {
            type: 'object',
            properties: {
                file_path: { type: 'string', description: 'Path to the file' },
            },
            required: ['file_path'],
        },
    },
    {
        name: 'list_files',
        description: 'List files matching a glob pattern, or return a bounded directory tree with format="tree".',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                pattern: { type: 'string', description: 'Glob pattern (e.g., "src/**/*.ts", "*.json")' },
                path: { type: 'string', description: 'Directory to search in (default: project root)' },
                format: { type: 'string', enum: ['files', 'tree'], description: 'Output format. "files" returns file paths; "tree" returns folders and files.' },
                max_depth: { type: 'number', description: 'Maximum tree depth when format="tree" (default 2, max 6)' },
            },
        },
    },
    {
        name: 'search_files',
        description: 'Search for files by name pattern. Returns matching file paths.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                query: { type: 'string', description: 'Filename pattern to search for' },
                path: { type: 'string', description: 'Directory to search in (default: project root)' },
            },
            required: ['query'],
        },
    },
    {
        name: 'search_code',
        description: 'Search current working files with bounded V2 evidence, including uncommitted edits and eligible untracked files. Documentation-only roots use Text search. Use search_project_context for documents in mixed projects.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                pattern: { type: 'string', description: 'Alias for query; V1 also uses this as a ripgrep regex' },
                query: { type: 'string', description: 'Search terms for V2 (preferred over pattern)' },
                engine: { type: 'string', enum: ['v1', 'v2'], description: 'Optional explicit search engine override' },
                symbol: { type: 'string', description: 'Exact symbol for V2 compiler navigation' },
                kind: { type: 'string', enum: ['definition', 'reference', 'call'] },
                path: { type: 'string', description: 'Directory or file to search in (default: project root)' },
                include: { type: 'string', description: 'File glob filter (e.g., "*.ts")' },
            },
            anyOf: [{ required: ['query'] }, { required: ['pattern'] }],
        },
    },
    {
        name: 'search_project_context',
        description: 'Search working Markdown/text documents with heading-aware V2 retrieval and a hard context budget. Supply a query, or path and line for an exact passage. Cite the returned working snapshot and line range.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string' },
                query: { type: 'string' },
                path: { type: 'string' },
                line: { type: 'integer', minimum: 1 },
                include: { type: 'string' },
            },
        },
    },
    fromToolModule(QueryCodeGraphTool),
    {
        name: 'get_project_overview',
        description: 'Register a project root and obtain its project_id for indexed queries.',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
    {
        name: 'analyze_code',
        description: 'Analyze source file structure (functions, classes, imports, exports) without reading the entire file.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_path: { type: 'string', description: 'Path to a specific source file' },
                start_line: { type: 'number', description: 'Optional start line' },
                end_line: { type: 'number', description: 'Optional end line' },
            },
            required: ['file_path'],
        },
    },
    fromToolModule(LspTool),
    {
        name: 'git_status',
        description: 'Show short git status for the repository.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
            },
        },
    },
    {
        name: 'git_diff',
        description: 'Show git diff for the repository or a specific file.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                file_path: { type: 'string', description: 'Optional file path to diff' },
            },
        },
    },
    {
        name: 'run_tests',
        description: 'Run the project test suite (default: npm test) and return exit code and output.',
        input_schema: {
            type: 'object',
            properties: {
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                command: { type: 'string', description: 'Test command override (default: npm test)' },
                timeout: { type: 'number', description: 'Timeout in milliseconds (default: 120000)' },
            },
        },
    },
    {
        name: 'validate_file',
        description: 'Check file syntax. Runs language-specific checks (node --check for JS, py_compile for Python).',
        input_schema: {
            type: 'object',
            properties: {
                file_path: { type: 'string', description: 'Path to the file to validate' },
            },
            required: ['file_path'],
        },
    },
    {
        name: 'validate_build',
        description: 'Run the project build command. Auto-detects: npm run build, make, cargo build, etc.',
        input_schema: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Build command override (optional — auto-detected if omitted)' },
            },
        },
    },
    {
        name: 'lint_check',
        description: 'Run the project-aware linter or syntax checker for a file or directory.',
        input_schema: {
            type: 'object',
            properties: {
                file_path: { type: 'string', description: 'Path to the file or directory to lint' },
            },
            required: ['file_path'],
        },
    },
    {
        name: 'validate_structure',
        description: 'Check that a list of expected files exist in the project.',
        input_schema: {
            type: 'object',
            properties: {
                files: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Array of file paths that should exist',
                },
            },
            required: ['files'],
        },
    },
    fromToolModule(EnterWorktreeTool),
    fromToolModule(ExitWorktreeTool),
    {
        name: 'job_output',
        description: 'List active background jobs or read output from a specific job_id.',
        input_schema: {
            type: 'object',
            properties: {
                job_id: { type: 'string', description: 'Background job ID (omit to list jobs)' },
                block: { type: 'boolean', description: 'Wait for the job to finish before returning' },
                tail_lines: { type: 'number', description: 'Number of trailing lines to return (default: 80)' },
            },
        },
    },
    {
        name: 'job_kill',
        description: 'Terminate a running background job by job_id.',
        input_schema: {
            type: 'object',
            properties: {
                job_id: { type: 'string', description: 'Background job ID to stop' },
            },
            required: ['job_id'],
        },
    },
    fromToolModule(TodoWriteTool),
    fromToolModule(RememberTool),
    fromToolModule(WebFetchTool),
    fromToolModule(WebSearchTool),
    {
        name: 'skill_view',
        description: 'Read a discovered skill or one of its bundled resources.',
        input_schema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['name'] },
    },
    {
        name: 'skills_list',
        description: 'List discovered skills available in this workspace or user profile.',
        input_schema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Optional filter substring' },
                scope: { type: 'string', description: 'Optional scope filter' },
            },
        },
    },
    {
        name: 'analyze_image',
        description: 'Answer a specific question about a local image file. Pass path=<local image path> and question=<what to inspect>. Use for screenshots, diagrams, photos, and UI images.',
        input_schema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Local image file path. JPEG, PNG, WebP, and GIF are supported.' },
                file_path: { type: 'string', description: 'Alias for path.' },
                question: { type: 'string', description: 'Specific question to ask about the image.' },
            },
            required: ['question'],
        },
    },
    {
        name: 'generate_image',
        description: 'Generate new image files from a text prompt. Use for requested visual assets, hero images, icons, textures, mockups, and illustrations. Do not use to inspect uploaded images; use analyze_image for that.',
        input_schema: {
            type: 'object',
            properties: {
                prompt: { type: 'string', description: 'Detailed image prompt.' },
                aspect_ratio: { type: 'string', enum: ['1:1', '4:3', '3:4', '16:9', '9:16', '21:9'], description: 'Optional aspect ratio.' },
                resolution: { type: 'string', enum: ['512', '1K', '2K', '4K'], description: 'Optional normalized resolution tier.' },
                quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], description: 'Optional quality hint.' },
                output_format: { type: 'string', enum: ['png', 'jpeg', 'webp', 'svg'], description: 'Optional output format.' },
                n: { type: 'integer', minimum: 1, maximum: 4, description: 'Number of images to generate. Default 1.' },
                output_path: { type: 'string', description: 'Optional path under the current project.' },
            },
            required: ['prompt'],
        },
    },
    {
        name: 'read_attachment',
        description: 'Read a local document attachment (PDF, DOCX, XLSX, Markdown, text) in bounded chunks.',
        input_schema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Path to the local document file' },
                project_id: { type: 'string', description: 'Registered project for relative paths' },
                chunk_no: { type: 'integer', minimum: 1, description: 'Specific chunk number (1-based)' },
                query: { type: 'string', description: 'Optional case-insensitive substring filter' },
            },
            required: ['path'],
        },
    },
    fromToolModule(ReadMcpResourceTool),
    {
        name: 'ask_user',
        description: 'Ask the user a brief multiple-choice clarifying question when genuinely ambiguous (degrades cleanly when non-interactive).',
        input_schema: {
            type: 'object',
            properties: {
                question: { type: 'string', description: 'Concise question to ask' },
                options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4, description: '2 to 4 concrete choices' },
                context: { type: 'string', description: 'Optional brief context' },
            },
            required: ['question', 'options'],
        },
    },
]);

export const CODE_PROFILE_TOOL_NAMES = Object.freeze(
    CODE_PROFILE_TOOL_SCHEMAS.map(schema => schema.name),
);

/**
 * Strict read-only subset of the shared Code profile.
 * Excludes shell execution, file writes/edits/deletes, builds/tests, worktrees, and state mutations.
 */
export const READONLY_CODE_TOOL_NAMES = Object.freeze([
    'bahulam_cli_info',
    'read_file',
    'read_files',
    'get_file_info',
    'list_files',
    'search_files',
    'search_code',
    'search_project_context',
    'query_code_graph',
    'get_project_overview',
    'analyze_code',
    'LSP',
    'git_status',
    'git_diff',
    'validate_file',
    'lint_check',
    'validate_structure',
    'job_output',
    'WebFetch',
    'WebSearch',
    'skill_view',
    'skills_list',
    'analyze_image',
    'read_attachment',
    'ReadMcpResource',
]);

const READONLY_SET = new Set(READONLY_CODE_TOOL_NAMES);

function isStrictExplicitAgent(agent) {
    if (!agent || typeof agent !== 'object') return true;
    if (agent._compiled || agent.compiled_worker || agent.source === 'compiled') return true;
    const slug = String(agent.slug || agent.id || '');
    if (slug.startsWith('plugin:')) return true;
    return false;
}

/**
 * Resolve an agent definition's effective tool allowlist.
 *
 * - Agents with `profile: "code-default"` (or `"bahulam-code"`) inherit the shared
 *   Code tool catalogue (narrowed to read-only when `access === 'read-only'` or
 *   `readOnly === true`), minus `tools_deny`, plus any explicit `tools` (e.g.
 *   `RemoteTrigger` or explicitly allowed plugin tools).
 * - Agents with `profile: "code-read-only"` inherit `READONLY_CODE_TOOL_NAMES`.
 * - Compiled AgentSpec workers, plugin agents, and definitions without `profile`
 *   keep their exact explicit `tools` list untouched.
 */
export function resolveAgentTools(agent) {
    const explicit = Array.isArray(agent?.tools) ? agent.tools.map(String).filter(Boolean) : [];
    const profile = typeof agent?.profile === 'string' ? agent.profile.trim().toLowerCase() : '';
    if (!profile || isStrictExplicitAgent(agent)) {
        return explicit;
    }

    let base = null;
    if (profile === CODE_PROFILE_ID || profile === 'bahulam-code') {
        const readOnly = agent.access === 'read-only' || agent.readOnly === true;
        base = readOnly ? READONLY_CODE_TOOL_NAMES : CODE_PROFILE_TOOL_NAMES;
    } else if (profile === CODE_READONLY_PROFILE_ID) {
        base = READONLY_CODE_TOOL_NAMES;
    } else {
        return explicit;
    }

    const denied = new Set(
        (Array.isArray(agent.tools_deny) ? agent.tools_deny : [])
            .map(item => String(item || '').trim().toLowerCase())
            .filter(Boolean),
    );
    const readOnlyLock = profile === CODE_READONLY_PROFILE_ID || agent.access === 'read-only' || agent.readOnly === true;

    const merged = [];
    const seen = new Set();
    const pushIfAllowed = (name) => {
        const lower = name.toLowerCase();
        if (denied.has(lower) || seen.has(name)) return;
        seen.add(name);
        merged.push(name);
    };

    for (const name of base) pushIfAllowed(name);
    for (const name of explicit) {
        if (readOnlyLock && CODE_PROFILE_TOOL_NAMES.includes(name) && !READONLY_SET.has(name)) continue;
        pushIfAllowed(name);
    }
    return merged;
}
