import fs from 'node:fs';
import path from 'node:path';
import { indexDir, projectDir } from '../src/core/paths.mjs';
import { knowledgeIndexPath, linkV1Index, unlinkV1Index } from '../src/core/index-storage.mjs';

const [operation, project, ...extra] = process.argv.slice(2);
try {
    if (!['status', 'link', 'rollback'].includes(operation) || !project || extra.length
        || !path.isAbsolute(project) || !process.env.BAHULAM_HOME
        || !path.isAbsolute(process.env.BAHULAM_HOME)) {
        throw new Error('Set an absolute BAHULAM_HOME and pass status, link or rollback followed by one absolute project path.');
    }
    const root = fs.realpathSync(project);
    if (!fs.statSync(root).isDirectory()) throw new Error('The project path must be a directory.');
    const storage = projectDir(root);
    const canonical = knowledgeIndexPath(storage, 'v1');
    if (operation === 'link') linkV1Index(storage);
    if (operation === 'rollback') unlinkV1Index(storage);
    const active = indexDir(root);
    console.log(JSON.stringify({ project: root, active, canonical,
        state: active === canonical ? 'versioned' : fs.existsSync(active) ? 'legacy' : 'missing' }));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
