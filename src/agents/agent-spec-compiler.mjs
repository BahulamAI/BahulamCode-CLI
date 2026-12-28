import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix as path } from 'node:path';
import Ajv from 'ajv';
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml';

const schema = JSON.parse(readFileSync(new URL('./agent-definition.schema.json', import.meta.url), 'utf8'));
const validator = new Ajv({ allErrors: true, ownProperties: true });
const validateDefinition = validator.compile(schema);
const SPEC_VERSION = 'agents.bahulam.ai/spec/v1';
const COMPILER_VERSION = 1;
const byteOrder = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const hash = value => createHash('sha256').update(value).digest('hex');

function jsonValue(value) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map(jsonValue);
    if (typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw new Error('Expected JSON data');
    }
    return Object.fromEntries(Object.keys(value).sort(byteOrder).map(key => [key, jsonValue(value[key])]));
}

function canonicalJson(value) {
    return JSON.stringify(jsonValue(value));
}

function relativePath(filename, { root = false } = {}) {
    if (typeof filename !== 'string' || !filename || /[\\:\u0000-\u001f]/u.test(filename) || path.isAbsolute(filename)) {
        throw new Error('Expected a scope-relative path');
    }
    const normalized = path.normalize(filename);
    if ((!root && normalized === '.') || normalized === '..' || normalized.startsWith('../')) {
        throw new Error('Path escapes its scope or does not name a file');
    }
    return normalized;
}

export function parseDefinition({ filename, yaml }) {
    try {
        if (typeof yaml !== 'string') throw new Error('Expected authored YAML text');
        filename = relativePath(filename);
        const definition = loadYaml(yaml, { schema: JSON_SCHEMA });
        if (!validateDefinition(definition)) {
            const errors = validateDefinition.errors.map(issue => {
                const property = issue.params.additionalProperty;
                return [issue.instancePath || '/', issue.message, property].filter(Boolean).join(' ');
            });
            throw new Error(errors.join('; '));
        }
        return { filename, definition };
    } catch (error) {
        throw new Error(String(filename) + ': ' + error.message);
    }
}

function registerIdentities(entries) {
    const owners = new Map();
    for (const { filename, definition } of entries) {
        for (const identity of [definition.metadata.id, ...(definition.metadata.aliases || [])]) {
            const previous = owners.get(identity);
            if (previous) throw new Error('Duplicate agent identity "' + identity + '" in ' + previous + ' and ' + filename);
            owners.set(identity, filename);
        }
    }
}

export function resolveToolBinding(toolId, providers) {
    const matches = providers.filter(tool => tool.id === toolId);
    if (matches.length !== 1) {
        throw new Error(toolId + (matches.length ? ' has ambiguous providers' : ' has no registered provider'));
    }
    const { provider, enabled, allowed, inputSchema, permissions, implementation } = matches[0];
    const [kind, providerName] = toolId.split('.');
    if (enabled !== true || allowed !== true) throw new Error(toolId + ' is disabled or denied by policy');
    if (provider?.id !== (kind === 'builtin' ? 'builtin' : providerName)
        || typeof provider.version !== 'string' || !provider.version.trim()
        || typeof implementation !== 'string' || !implementation.trim()
        || !Array.isArray(permissions) || permissions.some(permission => typeof permission !== 'string' || !permission.trim())
        || !inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema) || !validator.validateSchema(inputSchema)) {
        throw new Error(toolId + ' has incomplete or invalid provider metadata');
    }
    const binding = {
        id: toolId, provider: { id: provider.id, version: provider.version },
        inputSchema, schemaHash: hash(canonicalJson(inputSchema)), implementation,
        ...(matches[0].implementationHash ? { implementationHash: matches[0].implementationHash } : {}), permissions: [...new Set(permissions)].sort(byteOrder),
    };
    return binding;
}

/**
 * Compile authored v1 definitions for one scope, in memory. The host supplies
 * a trusted, policy-filtered tool catalog and the scope's instruction texts.
 * This step performs no installation, activation, or runtime registration.
 */
export function compileAgentDefinitions({ sources, scope, catalog, instructions }) {
    if (!Array.isArray(sources) || !sources.length) throw new Error('At least one agent definition is required');
    if (!['project', 'workbench', 'global', 'plugin', 'tenant'].includes(scope?.kind) || typeof scope.id !== 'string' || !scope.id.trim()) {
        throw new Error('An explicit agent source scope is required');
    }
    if (!catalog || typeof catalog.version !== 'string' || !catalog.version.trim() || !Array.isArray(catalog.tools)) {
        throw new Error('A versioned tool catalog is required');
    }
    if (!(instructions instanceof Map)) throw new Error('Scope instruction texts must be supplied as a Map');

    const entries = [...sources]
        .sort((left, right) => byteOrder(String(left.filename), String(right.filename)))
        .map(parseDefinition)
        .sort((left, right) => byteOrder(left.filename, right.filename));
    const filenames = new Set();
    for (const { filename } of entries) {
        if (filenames.has(filename)) throw new Error('Duplicate agent source path: ' + filename);
        filenames.add(filename);
    }
    registerIdentities(entries);
    return entries.map(({ filename, definition }) => {
        const { metadata, spec } = definition;
        try {
            const instructionPath = resolveInstructionPath(filename, spec.instructions);
            const text = instructions.get(instructionPath);
            if (typeof text !== 'string') throw new Error('Missing instructions: ' + instructionPath);
            const prompt = text.replace(/\r\n/g, '\n');
            const root = spec.execution.root !== undefined ? relativePath(spec.execution.root, { root: true }) : '.';
            const bindings = [...spec.tools.allow].sort(byteOrder).map(id => resolveToolBinding(id, catalog.tools));
            const skillIds = new Set();
            for (const skill of spec.skills || []) {
                if (skillIds.has(skill.id)) throw new Error('Duplicate skill id: ' + skill.id);
                skillIds.add(skill.id);
            }
            const resolved = {
                apiVersion: SPEC_VERSION, compilerVersion: COMPILER_VERSION, catalogVersion: catalog.version,
                metadata, scope: { kind: scope.kind, id: scope.id },
                source: { file: filename, instructions: instructionPath, hash: hash(canonicalJson({ definition, prompt })) },
                role: spec.role, prompt, model: spec.model, skills: spec.skills || [],
                tools: { allow: bindings.map(tool => tool.id), bindings },
                execution: { ...spec.execution, root }, limits: spec.limits,
                delegation: spec.delegation || { allowed: false },
                runtime: spec.runtime || { capabilities: [] },
            };
            const definitionHash = hash(canonicalJson(resolved));
            const json = canonicalJson({ ...resolved, definitionHash }) + '\n';
            return { id: metadata.id, definitionHash, json };
        } catch (error) {
            throw new Error(filename + ': ' + error.message);
        }
    });
}


export function resolveInstructionPath(filename, reference) {
    return relativePath(path.join(path.dirname(filename), relativePath(reference)));
}

export function verifyAgentSpec(json) {
    const spec = JSON.parse(json);
    const { definitionHash, ...resolved } = spec;
    if (resolved.apiVersion !== SPEC_VERSION || resolved.compilerVersion !== COMPILER_VERSION
        || definitionHash !== hash(canonicalJson(resolved))) {
        throw new Error('Invalid or incompatible compiled AgentSpec hash');
    }

    const authored = {
        apiVersion: 'agents.bahulam.ai/v1', kind: 'Agent', metadata: spec.metadata,
        spec: { role: spec.role, instructions: spec.source?.instructions, model: spec.model, skills: spec.skills,
            tools: { allow: spec.tools?.allow }, delegation: spec.delegation, execution: spec.execution,
            limits: spec.limits, runtime: spec.runtime },
    };
    if (!validateDefinition(authored) || typeof spec.prompt !== 'string'
        || !Array.isArray(spec.tools.bindings)
        || canonicalJson(spec.tools.bindings.map(pin => pin.id)) !== canonicalJson(spec.tools.allow)) {
        throw new Error('Invalid compiled AgentSpec fields');
    }
    return spec;
}
