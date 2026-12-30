import { restoreTable } from './migration.mjs';

export async function call(args) {
    try {
        return { success: true, output: JSON.stringify(await restoreTable(args)) };
    } catch (error) {
        return { success: false, output: error.message };
    }
}
