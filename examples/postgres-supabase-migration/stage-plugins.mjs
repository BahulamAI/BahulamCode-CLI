import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const example = fileURLToPath(new URL('.', import.meta.url));
const packages = ['postgres', 'supabase', 'postgres-supabase-migration'];

export async function stagePlugins(destination) {
    await fs.mkdir(destination, { recursive: true });
    for (const name of packages) {
        const target = path.join(destination, name);
        await fs.mkdir(target);
        const source = name === 'postgres-supabase-migration' ? example : path.join(example, 'plugins', name);
        await fs.copyFile(path.join(source, 'plugin.yaml'), path.join(target, 'plugin.yaml'));
        await fs.cp(path.join(source, 'tools'), path.join(target, 'tools'), { recursive: true });
        await fs.copyFile(path.join(example, 'tools', 'migration.mjs'), path.join(target, 'tools', 'migration.mjs'));
        if (name === 'postgres-supabase-migration') {
            await fs.cp(path.join(example, 'agents'), path.join(target, 'agents'), { recursive: true });
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const output = process.argv[2] ? path.resolve(process.argv[2])
        : await fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-migration-plugins-'));
    await stagePlugins(output);
    console.log(output);
}
