import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const sourcePath = path.resolve(
    import.meta.dirname,
    '../../IDE-plugins/marketplace/components/marketplace-modal/marketplace-modal.js'
);

export async function loadMarketplaceModal() {
    const source = await fs.readFile(sourcePath, 'utf8');
    const visibilityUrl = pathToFileURL(path.join(path.dirname(sourcePath), 'marketplaceVisibility.js')).href;
    const modelUrl = pathToFileURL(path.join(path.dirname(sourcePath), 'marketplaceAgentModel.js')).href;
    const activationUrl = pathToFileURL(path.resolve(path.dirname(sourcePath), '../../../../services/infrastructure/marketplaceActivation.mjs')).href;
    const updateUrl = pathToFileURL(path.resolve(path.dirname(sourcePath), '../../../../services/infrastructure/marketplaceUpdate.js')).href;
    const statusUrl = pathToFileURL(path.resolve(path.dirname(sourcePath), '../../../../services/infrastructure/runtimeStatusEvents.js')).href;
    // The modules under test are imported as they are, with whatever names the presenter lists;
    // the browser-only imports are replaced by the stubs below.
    const real = new Map([
        ['./marketplaceVisibility.js', visibilityUrl],
        ['./marketplaceAgentModel.js', modelUrl],
        ['/explorer/services/infrastructure/marketplaceActivation.mjs', activationUrl],
        ['/explorer/services/infrastructure/marketplaceUpdate.js', updateUrl],
        ['/explorer/services/infrastructure/runtimeStatusEvents.js', statusUrl],
    ]);
    const withoutImports = source.replace(/import\s+\{([\s\S]*?)\}\s+from\s+'([^']+)';\s*/g,
        (_match, names, from) => (real.has(from) ? `import {${names}} from '${real.get(from)}';\n` : ''));
    const dependencies = `
        const callExplorerTool = async () => ({});
        const parseToolResult = (value) => value;
        const buildAgentSettingsItems = () => [];
        const ensureSettingsComponentRegistered = async () => {};
        const resolvePluginSettingsUrl = (item) => globalThis.__marketplaceResolveSettingsUrl?.(item) ?? '';
        const flattenPluginsByKey = () => [];
        const getCachedRuntimePlugins = () => null;
        const fetchMarketplaceProof = (...args) => globalThis.__marketplaceFetchMarketplaceProof(...args);
    `;
    const url = `data:text/javascript;base64,${Buffer.from(withoutImports + dependencies).toString('base64')}`;
    return import(url);
}
