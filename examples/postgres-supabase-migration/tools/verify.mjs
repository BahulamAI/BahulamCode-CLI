import { verifyRun } from './migration.mjs';

export async function call(args) {
    try {
        const result = await verifyRun(args);
        return { success: result.matched, output: JSON.stringify(result) };
    } catch (error) {
        return { success: false, output: error.message };
    }
}
