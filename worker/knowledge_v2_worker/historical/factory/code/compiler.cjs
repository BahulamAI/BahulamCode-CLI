const fs = require("node:fs");
const path = require("node:path").posix;

function build(ts, chunks) {
    const files = new Map();
    for (const chunk of chunks) {
        const file = `/repo/${chunk.file}`;
        if (!files.has(file)) files.set(file, { lines: [], chunks: [] });
        const entry = files.get(file);
        entry.chunks.push(chunk);
        chunk.lines.forEach((text, offset) => {
            const index = chunk.start_line - 1 + offset;
            if (entry.lines[index] !== undefined && entry.lines[index] !== text) {
                throw new Error(`Conflicting chunk overlap in ${chunk.file}:${index + 1}`);
            }
            entry.lines[index] = text;
        });
    }

    const source = new Map();
    for (const [file, entry] of files) {
        for (let i = 0; i < entry.lines.length; i++) {
            if (entry.lines[i] === undefined) throw new Error(`Missing line ${file}:${i + 1}`);
        }
        source.set(file, entry.lines.join(""));
        entry.chunks.sort((a, b) => a.start_line - b.start_line || a.id.localeCompare(b.id));
    }

    const packages = new Map();
    const aliases = new Map();
    for (const [file, text] of source) {
        if (file.endsWith("/package.json")) {
            let manifest;
            try {
                manifest = JSON.parse(text.replace(/^\uFEFF/, ""));
            } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
            }
            if (typeof manifest?.name === "string") {
                packages.set(manifest.name, { dir: path.dirname(file), manifest });
            }
        }
        if (file.endsWith("/tsconfig.json")) {
            const dir = path.dirname(file);
            const options = ts.parseConfigFileTextToJson(file, text).config?.compilerOptions;
            if (options?.paths) {
                aliases.set(dir, {
                    baseUrl: path.resolve(dir, options.baseUrl || "."),
                    paths: options.paths,
                });
            }
        }
    }

    const options = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.Preserve,
        allowJs: true,
        resolveJsonModule: true,
        noLib: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        types: [],
    };
    const host = {
        fileExists: file => source.has(file),
        readFile: file => source.get(file),
        getSourceFile: (file, target) => source.has(file)
            ? ts.createSourceFile(file, source.get(file), target, true) : undefined,
        getCurrentDirectory: () => "/repo",
        getDefaultLibFileName: () => "/repo/lib.d.ts",
        getCanonicalFileName: file => file,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        writeFile: () => { throw new Error("Compiler emission is disabled"); },
    };

    function resolve(specifier, from) {
        let dir = path.dirname(from);
        while (dir.startsWith("/repo/") && !aliases.has(dir)) dir = path.dirname(dir);
        const resolveWith = name => ts.resolveModuleName(
            name, from, { ...options, ...aliases.get(dir) }, host,
        ).resolvedModule;

        const match = /^(@[^/]+\/[^/]+|[^/]+)(\/.*)?$/.exec(specifier);
        const workspace = match && packages.get(match[1]);
        if (!workspace) return resolveWith(specifier);

        const { manifest } = workspace;
        const subpath = match[2] ? `.${match[2]}` : ".";
        const exports = manifest.exports;
        let target = typeof exports === "string"
            ? (subpath === "." ? exports : undefined)
            : exports?.[subpath];
        if (target && typeof target === "object") {
            target = [target.types, target.import, target.default, target.require]
                .find(value => typeof value === "string");
        }
        if (!exports && subpath === ".") target = manifest.types || manifest.main;
        const resolved = target?.startsWith("./")
            ? resolveWith(path.resolve(workspace.dir, target)) : undefined;
        return resolved && { ...resolved, resolvedUsingTsExtension: false };
    }

    host.resolveModuleNames = (names, from) => names.map(name => resolve(name, from));
    const rootNames = [...source.keys()].filter(file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file));
    const program = ts.createProgram(rootNames, options, host);
    const checker = program.getTypeChecker();
    const edges = new Map();
    const symbols = new Map();
    const sites = new Map();

    function lineOf(node) {
        const sf = node.getSourceFile();
        return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    }

    function covering(file, line) {
        return files.get(file)?.chunks.filter(
            chunk => chunk.start_line <= line && line <= chunk.end_line,
        ) || [];
    }

    function edge(kind, node, targetFile, targetLine, targetColumn = 1) {
        const sourceFile = node.getSourceFile().fileName;
        const sourceLine = lineOf(node);
        const target = covering(targetFile, targetLine)[0];
        if (!target) return;
        sites.set(JSON.stringify([kind, sourceFile, sourceLine, targetFile, targetLine, targetColumn]), {
            kind, file: sourceFile.slice(6), line: sourceLine,
            target_file: targetFile.slice(6), target_line: targetLine, target_column: targetColumn,
        });
        for (const chunk of covering(sourceFile, sourceLine)) {
            if (chunk.id === target.id) continue;
            const key = `${chunk.id}:${target.id}:${kind}`;
            if (!edges.has(key)) edges.set(key, {
                kind, from: chunk.id, to: target.id, sourceLine, targetLine,
            });
        }
    }

    function declarationEdge(kind, node, declaration) {
        const target = declaration.name || declaration;
        const sf = target.getSourceFile();
        const point = sf.getLineAndCharacterOfPosition(target.getStart(sf));
        edge(kind, node, sf.fileName, point.line + 1, point.character + 1);
    }

    function visit(node) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            const specifier = node.moduleSpecifier;
            if (specifier && ts.isStringLiteralLike(specifier)) {
                const target = resolve(specifier.text, node.getSourceFile().fileName);
                if (target) edge("import", specifier, target.resolvedFileName, 1);
            }
            return;
        }

        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
            const specifier = node.arguments?.[0];
            if (node.expression.kind === ts.SyntaxKind.ImportKeyword &&
                specifier && ts.isStringLiteralLike(specifier)) {
                const target = resolve(specifier.text, node.getSourceFile().fileName);
                if (target) edge("import", specifier, target.resolvedFileName, 1);
            } else {
                const declaration = checker.getResolvedSignature(node)?.declaration;
                if (declaration && declaration.pos >= 0) {
                    declarationEdge("resolved-call", node.expression, declaration);
                }
            }
        }

        if (ts.isIdentifier(node)) {
            let symbol = checker.getSymbolAtLocation(node);
            const isDeclaration = symbol?.declarations?.some(declaration => declaration.name === node);
            if (isDeclaration && !ts.isImportSpecifier(node.parent) &&
                !ts.isImportClause(node.parent) && !ts.isNamespaceImport(node.parent)) {
                const file = node.getSourceFile().fileName.slice(6);
                const line = lineOf(node);
                const column = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).character + 1;
                const declaration = ts.isVariableDeclaration(node.parent) &&
                    ts.isVariableStatement(node.parent.parent.parent)
                    ? node.parent.parent.parent : node.parent;
                const modifiers = ts.canHaveModifiers(declaration) ? ts.getModifiers(declaration) : [];
                const exported = !!modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
                symbols.set(JSON.stringify([file, line, column]), {
                    file, line, column, name: node.text, exported, kind: ts.SyntaxKind[node.parent.kind],
                });
            }
            if (symbol && !isDeclaration && symbol.flags & ts.SymbolFlags.Alias) {
                symbol = checker.getAliasedSymbol(symbol);
            }
            const declaration = !isDeclaration && (
                symbol?.valueDeclaration ||
                (symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined)
            );
            if (declaration && declaration.pos >= 0) {
                declarationEdge("reference", node, declaration);
            }
        }
        ts.forEachChild(node, visit);
    }

    for (const file of rootNames) {
        const sf = program.getSourceFile(file);
        if (sf) visit(sf);
    }
    return {edges: [...edges.values()], sites: [...sites.values()], symbols: [...symbols.values()]};
}

try {
    let ts;
    try {
        ts = require(process.argv[2]);
    } catch (error) {
        console.error(`BLOCKED: TypeScript unavailable: ${error.message}`);
        process.exit(2);
    }
    if (ts.version !== "5.8.3") {
        console.error(`BLOCKED: expected TypeScript 5.8.3, found ${ts.version}`);
        process.exit(2);
    }
    const chunks = JSON.parse(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(build(ts, chunks)));
} catch (error) {
    console.error(error.stack);
    process.exit(1);
}
