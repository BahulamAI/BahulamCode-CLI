import { registeredAgentSpec } from './managed-runtime.mjs';
import { createControlPlaneHttpAdapter } from './control-plane-client.mjs';
import { defaultRegistryPath, loadAgentRegistry, writeAgentRegistry } from '../sandbox/registry.mjs';
import { readWorkstationConfig, writeWorkstationConfig, workstationConfigPath } from '../factory/workstation-config.mjs';
import { probeAgentCard } from '../sandbox/agent-boot.mjs';
import { activateWorkbenchRoutes } from '../factory/workbench-routes.mjs';

/** Publish the current local root registry when managed Workbench mode is enabled. */
export async function syncConfiguredWorkbench({ enable = false, registryPath = defaultRegistryPath() } = {}) {
    const configPath = workstationConfigPath();
    const config = readWorkstationConfig({ filePath: configPath });
    if (!enable && config.control_plane?.enabled !== true) return { skipped: true };

    const registry = activateWorkbenchRoutes(loadAgentRegistry(registryPath), 'managed');
    const adapter = createControlPlaneHttpAdapter();
    const receipt = await adapter.syncWorkbenchRoots(registry);
    await resyncLiveRuntimes(adapter, registry);
    writeAgentRegistry(registry, registryPath);
    const savedUrl = process.env.BAHULAM_CONTROL_PLANE_URL || config.control_plane?.url || null;
    writeWorkstationConfig({
        ...config,
        control_plane: {
            ...(config.control_plane || {}),
            enabled: true,
            workbench_id: receipt.workbenchId,
            ...(savedUrl ? { url: savedUrl } : {}),
        },
    }, { filePath: configPath });
    return receipt;
}

async function resyncLiveRuntimes(adapter, registry) {
    for (const row of registry.agents) {
        if (row.managed !== true || !row.process_instance_id || !row.agent_card_url) continue;
        let url;
        try { url = new URL(row.agent_card_url); } catch { continue; }
        if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) continue;
        const probe = await probeAgentCard(row.agent_card_url);
        const managedCard = probe.ok && probe.managed === true && (!row.compiled_worker
            || probe.capabilities?.extensions?.includes('bahulam:agent-spec-sha256:' + row.compiled_worker.definition_hash));
        await adapter.registerRuntime({
            agentId: row.id,
            processInstanceId: row.process_instance_id,
            role: row.kind === 'repository' ? 'worker' : 'orchestrator',
            ...(row.compiled_worker && { agentSpec: registeredAgentSpec(row.compiled_worker) }),
            rootId: row.kind === 'repository' ? row.id : null,
            agentCardUrl: row.agent_card_url,
            status: managedCard ? 'ready' : 'unavailable',
            observedAt: new Date().toISOString(),
            capabilities: managedCard ? probe.skills.map(skill => skill.id).filter(Boolean) : [],
        });
    }
}
