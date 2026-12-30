import { describeTable } from './migration.mjs';

export async function call(args) {
    try {
        const result = await describeTable(args, 'BAHULAM_MIGRATION_SOURCE_URL');
        return { success: true, output: JSON.stringify(result) };
    } catch (error) {
        return { success: false, output: error.message };
    }
}
