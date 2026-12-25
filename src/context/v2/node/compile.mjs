import ts from 'typescript';
import { createRequire } from 'node:module';
import { build } from './compiler.cjs';
import { fail } from './common.mjs';
const require = createRequire(import.meta.url);
// Python ast.walk traverses statement bodies directly. Tree-sitter exposes
// structural block/decorator wrappers which must not add a traversal level.
function astChildren(node) {
    return node.namedChildren.flatMap(child => {
        if (child.type === 'decorated_definition')
            return [child.childForFieldName('definition')];
        if (['block', 'else_clause', 'finally_clause'].includes(child.type))
            return astChildren(child);
        return [child];
    }).filter(Boolean);
}
let grammarPromise;
async function pythonParser() {
    grammarPromise ??= (async () => {
        const { default: Parser } = await import('v2-tree-sitter');
        await Parser.init();
        const grammar = await Parser.Language.load(require.resolve('tree-sitter-wasms/out/tree-sitter-python.wasm'));
        return { Parser, grammar };
    })();
    const { Parser, grammar } = await grammarPromise;
    const parser = new Parser();
    parser.setLanguage(grammar);
    return parser;
}
export async function compileSnapshot(snapshot) {
    if (ts.version !== '5.8.3')
        throw fail('Original V2 requires TypeScript 5.8.3.', 'CONFIG');
    const result = build(ts, snapshot.compilerInput());
    if (!snapshot.policy)
        return result;
    let parsed = 0, skipped = 0;
    const files = Object.entries(snapshot.lines).filter(([file]) => file.endsWith('.py'));
    if (files.length) {
        const parser = await pythonParser();
        try {
            for (const [file, lines] of files) {
                const source = lines.join(''), tree = parser.parse(source);
                try {
                    if (tree.rootNode.hasError()) {
                        skipped++;
                        continue;
                    }
                    parsed++;
                    const queue = [tree.rootNode];
                    for (let i = 0; i < queue.length; i++) {
                        const node = queue[i];
                        if (['function_definition', 'class_definition'].includes(node.type)) {
                            const name = node.childForFieldName('name')?.text;
                            if (name)
                                result.symbols.push({ name, file, line: node.startPosition.row + 1,
                                    column: Buffer.byteLength(lines[node.startPosition.row].slice(0, node.startPosition.column), 'utf8') + 1,
                                    kind: node.type === 'class_definition' ? 'ClassDeclaration' : 'FunctionDeclaration',
                                    exported: !name.startsWith('_'), parser: 'python-ast' });
                        }
                        queue.push(...astChildren(node));
                    }
                }
                finally {
                    tree.delete();
                }
            }
        }
        finally {
            parser.delete();
        }
    }
    // Preserve the historical public route name. The parser implementation is
    // now an in-process Python grammar; differential tests cover its outputs.
    result.python_ast = { parsed, skipped, roles: ['definition'] };
    return result;
}
