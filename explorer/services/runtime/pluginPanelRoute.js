import { readPluginPanelRequest } from '../../shared/ui/plugin-panel-navigation.js';
import { resolveAgentRuntimeTarget } from '../../shared/ui/agent-runtime-loader/agent-runtime-wait-route.js';
import { openPluginPanel, resolvePluginPanelDescriptor } from '../../web-components/pages/file-exp/file-exp-application-plugins.js';

export async function openPluginPanelFromLocation({ location, openModal, openStandalone }) {
    const request = readPluginPanelRequest(location);
    if (!request) return false;
    if (request.view === 'standalone') {
        const descriptor = resolvePluginPanelDescriptor(request.pluginKey);
        const mode = descriptor.mode || (descriptor.component ? 'component' : 'iframe');
        const target = descriptor.url || descriptor.iframeUrl;
        if (mode !== 'iframe' || !descriptor.agentRef || !target) {
            throw new Error('This plugin has no managed standalone page.');
        }
        const targetUrl = resolveAgentRuntimeTarget({ agentRef: descriptor.agentRef, target }, new URL(location.href).origin);
        await openStandalone({ agentRef: descriptor.agentRef, label: descriptor.title, targetUrl });
        return 'standalone';
    }
    const opening = openPluginPanel(request.pluginKey, { panelNavigation: { path: request.path } }, openModal);
    const dialog = await opening?.opened;
    if (dialog === null) throw new Error('This plugin panel could not be opened. Please try again.');
    return true;
}
