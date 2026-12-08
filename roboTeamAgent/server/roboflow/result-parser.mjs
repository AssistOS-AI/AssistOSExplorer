import { withoutSummaryBlocks, summaryRanges } from '../../shared/impact-summary.mjs';
import { parseJsonObject, parseStructuredResponse, responseError } from './markdown-response.mjs';

const decisionSchema = {
    fields: {
        nextNodePrompt: { type: 'text', aliases: ['message'], joinRepeats: true }, nextEdgeId: { type: 'scalar', aliases: ['nextEdge', 'Edge'], normalizeJson: true }, afterWorkflowsEdgeId: 'scalar',
    },
    groups: [{ heading: 'workflow', collection: 'workflows', identity: 'workflowTypeId', fields: {
        workflowTypeId: 'scalar', prompt: 'text', executionType: 'scalar',
    } }],
};
const generationSchema = {
    fields: { id: 'scalar', name: 'scalar', description: 'text', entryTaskId: 'scalar' },
    groups: [
        { heading: 'task', collection: 'tasks', identity: 'id', fields: {
            id: 'scalar', name: 'scalar', prompt: 'text', executionType: 'scalar', skillsets: 'list',
            creator: 'boolean', continueOnChildFailure: 'boolean', allowsHumanInput: 'boolean', kind: 'scalar', environment: 'scalar',
        } },
        { heading: 'edge', collection: 'edges', identity: 'id', fields: {
            id: 'scalar', sourceTaskId: 'scalar', targetTaskId: 'scalar', sourcePort: 'scalar', targetPort: 'scalar',
        } },
        { heading: 'position', collection: 'layout', identity: 'id', keyed: true, fields: {
            id: 'scalar', x: 'number', y: 'number',
        } },
    ],
};

// Prefer the payload outside reports; retain legacy payloads inside the markers.
function resultSource(source) {
    const text = String(source || '');
    return withoutSummaryBlocks(text).trim() || summaryRanges(text).map(range => text.slice(range.start, range.end)).join('\n').trim();
}

// Reports are user-only, including historical responses with no separate payload.
// Keep the original response intact on disk for display and debugging.
export function workflowResponseContext(source) {
    return { response: withoutSummaryBlocks(String(source || '')).trim() };
}

export function extractJson(source) {
    return parseJsonObject(resultSource(source).replace(/\r\n?/g, '\n'));
}

export function parseWorkflowResponse(source, { generation = false } = {}) {
    const schema = generation ? generationSchema : decisionSchema;
    try {
        return parseStructuredResponse(resultSource(source), schema);
    } catch (error) {
        if (error.code === 'WORKFLOW_RESPONSE_INVALID' && error.message.includes('Expected Markdown fields')) {
            throw responseError(`Expected Markdown fields with headings on separate lines, such as # ${generation ? 'name' : 'nextNodePrompt'} followed by its value; no recognized fields or valid JSON object were found`);
        }
        throw error;
    }
}

export function routeFromResponse(response, graph, taskId) {
    const id = response.nextEdgeId;
    const choices = graph.edges.filter(entry => entry.sourceTaskId === taskId).map(entry => entry.id).join(', ');
    if (typeof id !== 'string' || !id) throw responseError(`nextEdgeId is missing, empty or not a string; return # nextEdgeId followed by one outgoing edge ID: ${choices}`);
    const edge = graph.edges.find(entry => entry.id === id && entry.sourceTaskId === taskId);
    if (!edge) throw responseError(`nextEdgeId is not outgoing from task ${taskId}; choose exactly one of: ${choices}`);
    return { nextNodePrompt: response.nextNodePrompt, nextEdgeId: edge.id, edge };
}

export function parseRoute(source, graph, taskId) {
    return routeFromResponse(parseWorkflowResponse(source), graph, taskId);
}
