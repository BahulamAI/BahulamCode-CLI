import path from 'node:path';

export function traceDocumentTools(trace, result) {
    if (!result?.success) return;
    const document = (file, action) => {
        if (typeof file !== 'string' || file.length > 600 || /[\u0000-\u001f]/.test(file)) return;
        const normalized = file.replaceAll('\\', '/');
        const name = path.posix.basename(normalized).toLowerCase();
        if (name === 'skill.md' || name === 'agents.md') {
            trace('context.document', { document: name, path: normalized, action });
        }
    };
    if (result.tool === 'read_file' && result.relative_path) document(path.resolve(result.relative_path), 'read');
    for (const diff of result.file_diffs || (result.file_diff ? [result.file_diff] : [])) {
        if (diff.created || diff.lines_added || diff.lines_removed) {
            document(diff.path || diff.relative_path, diff.created ? 'created' : 'updated');
        }
    }
    const tool = result.tool?.toLowerCase();
    if (tool === 'skill' || tool === 'skill_view') {
        const name = result.skill?.name || result.args?.skill || result.args?.name;
        if (typeof name === 'string' && /^[\w.-]{1,100}$/.test(name)) {
            trace('context.document', { document: 'skill.md', path: result.skill?.path || name, action: tool === 'skill' ? 'invoked' : 'viewed' });
        }
    }
    if (tool === 'skill_install' && Array.isArray(result.created)) {
        for (const name of result.created) document(`${result.scope}/${name}/SKILL.md`, 'created');
    }
}
