import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWorkflowResponse, parseRoute, workflowResponseContext } from '../server/roboflow/result-parser.mjs';
import { normalizeWorkflow } from '../server/roboflow/graph.mjs';
import { generationPrompt, creatorPrompt, routingPrompt, buildWorkflowTaskPrompt } from '../copilot/src/lib/prompts.mjs';

const graph = { edges: [{ id: 'Go', sourceTaskId: 'a', targetTaskId: 'b' }] };
const report = text => `<<human-report>>\n${text}\n<<human-report>>`;
const parseGraph = text => parseWorkflowResponse(text, { generation: true });
const draft = '# name\nExample\n# description\nA draft\n# entryTaskId\na\n# task\na\n# name\nFirst\n# executionType\nterminal\n# skillsets\n# prompt\nDo the work.';

test('correctable response errors identify the invalid field and the expected value', () => {
    for (const [source, detail] of [
        ['Done', /headings on separate lines.*nextNodePrompt.*no recognized fields/],
        ['# nextNodePrompt\nDone', /nextEdgeId is missing.*Go/],
        ['# nextEdgeId\nUnknown', /nextEdgeId is not outgoing.*Go/],
        ['# nextEdgeId\nGo\nExtra prose', /nextEdgeId must have one value at line 1/],
        ['# prompt\nOrphaned', /Unexpected field prompt at line 1.*record first/],
        ['# nextNodePrompt\n```text\nunclosed', /Unclosed code fence in field nextnodeprompt.*line 1/],
    ]) assert.throws(() => parseRoute(source, graph, 'a'), error => {
        assert.equal(error.code, 'WORKFLOW_RESPONSE_INVALID');
        assert.match(error.message, detail);
        return true;
    });
});

test('routing accepts header depth, casing, separators, closing hashes and quoted IDs', () => {
    for (let depth = 1; depth <= 6; depth++) {
        for (const key of ['nextEdgeId', 'NEXTEDGE', 'Edge', 'next_edge_id', 'Next-Edge-Id', 'Next Edge Id']) {
            for (const value of ['Go', '"Go"', "'Go'", '`Go`', '```text\nGo\n```']) {
                const source = `\uFEFF${'#'.repeat(depth)}${key}: ###\n${value}\n`;
                assert.equal(parseRoute(source.replaceAll('\n', '\r\n'), graph, 'a').nextEdgeId, 'Go');
            }
        }
    }
    assert.throws(() => parseRoute('# edge\ngo', graph, 'a'), /not outgoing/);
    assert.equal(parseRoute('# nextEdgeId\nGo\n# EDGE\nGo', graph, 'a').nextEdgeId, 'Go');
});

test('creator Markdown returns ordered objects and preserves multiline prompts without JSON escaping', () => {
    const prompt = 'Inspect "quoted" values and C:\\work.\n\n## Acceptance criteria\n  Keep indentation.\nworkflowName#prompt is text.';
    const parsed = parseWorkflowResponse(report(`# nextNodePrompt\nA plan\n# nextEdgeId\nGo\n# after-workflows-edge-id\nAfter\n##Workflow\ndefault\n# execution_type\nterminal\n# Prompt\n${prompt}\n# WORKFLOW\nreview\n# prompt\nVerify it.`));
    assert.deepEqual(parsed, {
        nextNodePrompt: 'A plan', nextEdgeId: 'Go', afterWorkflowsEdgeId: 'After',
        workflows: [{ workflowTypeId: 'default', executionType: 'terminal', prompt }, { workflowTypeId: 'review', prompt: 'Verify it.' }],
    });
    assert.deepEqual(parseWorkflowResponse('# workflows\n# workflow\n# workflowTypeId\nreview\n# prompt\nCheck').workflows,
        [{ workflowTypeId: 'review', prompt: 'Check' }]);
});

test('fenced prose protects all reserved headings, embedded code and human-report examples', () => {
    const literal = '# workflow\nfake\n# nextEdgeId\nwrong\n# prompt\nExample:\n```js\nconst a = "quoted";\n```\n<<human-report>>\n  indented\n<<human-report>>';
    for (const fence of ['````', '~~~~']) {
        const parsed = parseWorkflowResponse(report(`# nextNodePrompt\n${fence}markdown\n# nextEdgeId\nwrong\n${fence}\n# nextEdgeId\nGo\n# workflow\nreview\n# prompt\n${fence}text\n${literal}\n${fence}`));
        assert.equal(parsed.nextNodePrompt, '# nextEdgeId\nwrong');
        assert.equal(parsed.nextEdgeId, 'Go');
        assert.deepEqual(parsed.workflows, [{ workflowTypeId: 'review', prompt: literal }]);
    }
    const mixed = parseWorkflowResponse('# nextEdgeId\nGo\n# nextNodePrompt\nExample:\n```markdown\n# nextEdgeId\nwrong\n```\nEnd.');
    assert.equal(mixed.nextNodePrompt, 'Example:\n```markdown\n# nextEdgeId\nwrong\n```\nEnd.');
});

test('complete Markdown wrappers and historical report placement remain accepted', () => {
    for (const source of ['# nextEdgeId\nGo', '```markdown\n# nextEdgeId\nGo\n```', '~~~md\n# nextEdgeId\nGo\n~~~']) {
        assert.equal(parseRoute(source, graph, 'a').nextEdgeId, 'Go');
        assert.equal(parseRoute(report(source), graph, 'a').nextEdgeId, 'Go');
        assert.equal(parseRoute(source + '\n' + report('Done'), graph, 'a').nextEdgeId, 'Go');
        assert.equal(parseRoute(report('Done') + '\n\n' + source, graph, 'a').nextEdgeId, 'Go');
    }
});

test('downstream context excludes reports for every node and historical report-only output', () => {
    const payload = '# nextNodePrompt\nValidated index.html; no broken links.\n# nextEdgeId\nGo';
    for (const source of [report('User-only findings.') + '\n\n' + payload, payload + '\n\n' + report('User-only findings.'), payload]) {
        assert.deepEqual(workflowResponseContext(source), { response: payload });
    }
    for (const source of [report('User-only findings.'), report(payload), report('{"nextEdgeId":"Go"}')]) {
        assert.deepEqual(workflowResponseContext(source), { response: '' });
    }
    assert.deepEqual(workflowResponseContext('Legacy unmarked answer'), { response: 'Legacy unmarked answer' });
    assert.deepEqual(workflowResponseContext(report('Done.') + '\n# nextNodePrompt\nBuilt index.html.'), { response: '# nextNodePrompt\nBuilt index.html.' });
});

test('every workflow task requests a self-contained technical handoff outside the user report', () => {
    const input = JSON.parse(buildWorkflowTaskPrompt({ objective: 'Work', currentTaskId: 'a', graph, previousFinalResponses: [] }));
    assert.match(input.instruction, /including tasks with zero or one outgoing edge/);
    assert.match(input.instruction, /Include # nextNodePrompt/);
    assert.match(input.instruction, /checks and their outcomes/);
    assert.match(input.instruction, /without the human report/);
    assert.match(input.instruction, /excluded from this context/);
    assert.doesNotMatch(input.instruction, /Read both fields/);
});

test('JSON fallback supports decisions, child plans and graph objects without changing prose', () => {
    const input = { Message: 'Literal "quotes"\n# workflow\nnot a child', Edge: 'Go', afterWorkflowsEdgeId: 'After',
        workflows: [{ workflowTypeId: 'default', executionType: 'terminal', prompt: '```\n# prompt\n```' }] };
    for (const source of [JSON.stringify(input), '```JSON\n' + JSON.stringify(input, null, 2) + '\n```', 'Legacy result:\n~~~json\n' + JSON.stringify(input) + '\n~~~']) {
        const parsed = parseWorkflowResponse(report(source));
        assert.equal(parsed.nextEdgeId, 'Go');
        assert.equal(parsed.nextNodePrompt, input.Message);
        assert.deepEqual(parsed.workflows, input.workflows);
    }
    const expected = normalizeWorkflow(parseGraph(draft));
    expected.name = 'The "Example"';
    expected.tasks[0].name = '"Quoted name"';
    assert.deepEqual(normalizeWorkflow(parseGraph(JSON.stringify(expected))), expected);
});

test('generation produces typed task, edge and layout objects', () => {
    const source = draft.replace('# skillsets\n', '# skillsets\n- `repo/build`\n* "repo/review"\n')
        + '\n# allows_human_input\nTRUE\n# creator\nfalse'
        + '\n##TASK\nb\n# name\nSecond\n# executionType\nbrowser\n# skillsets\n[]\n# prompt\nVerify.'
        + '\n# edge\nGo\n# sourceTaskId\na\n# targetTaskId\nb\n# sourcePort\nleft\n# targetPort\nright'
        + '\n# layout\n# position\na\n# x\n120.5\n# y\n240';
    const parsed = parseGraph(source);
    assert.deepEqual(parsed.tasks[0].skillsets, ['repo/build', 'repo/review']);
    assert.equal(parsed.tasks[0].allowsHumanInput, true);
    assert.equal(parsed.tasks[0].creator, false);
    assert.deepEqual(parsed.edges, [{ id: 'Go', sourceTaskId: 'a', targetTaskId: 'b', sourcePort: 'left', targetPort: 'right' }]);
    assert.deepEqual(parsed.layout, { a: { x: 120.5, y: 240 } });
    assert.equal(normalizeWorkflow(parsed).tasks.length, 2);
    assert.deepEqual(normalizeWorkflow(parseGraph(draft)).edges, []);
    assert.deepEqual(parseGraph(draft.replace('# skillsets\n', '# skillsets\n`repo/build`\n`repo/review`\n')).tasks[0].skillsets,
        ['repo/build', 'repo/review']);
});

test('generated task prompts protect nested routing examples and managed coordinator fields', () => {
    const prompt = 'Return:\n# nextEdgeId\nGo\n# task\nThis is an example.\n```js\nconst x = 1;\n```';
    const source = draft.replace('Do the work.', `~~~~text\n${prompt}\n~~~~`)
        + '\n# creator\ntrue\n# task\nrun-workflows\n# name\nRun workflows\n# kind\nrun-workflows\n# skillsets'
        + '\n# edge\nGo\n# sourceTaskId\na\n# targetTaskId\nrun-workflows';
    const parsed = normalizeWorkflow(parseGraph(source));
    assert.equal(parsed.tasks[0].prompt, prompt);
    assert.equal(parsed.tasks[1].kind, 'run-workflows');
});

test('ambiguous or malformed fields fail instead of choosing a partial response', () => {
    for (const source of [
        '# nextEdgeId\nGo\n# Edge\nother', '{"Edge":"Go","nextEdgeId":"other"}',
        '# nextEdgeId\nGo\n# misspelled\nother', '# nextEdgeId\nGo\n# workflow\n',
        '# nextEdgeId\nGo\n# workflow\nfirst\n# prompt\n```text\nunclosed',
        '# nextEdgeId\nGo\n# prompt\nNo workflow', '# nextEdgeId\nGo\nExtra prose',
        '[]', 'null', '```json\n{"Edge":"Go"}\n```\n```json\n{"Edge":"other"}\n```',
    ]) assert.throws(() => parseWorkflowResponse(source), { statusCode: 400, message: /^Error parsing response: ".+"$/ }, source);
    for (const suffix of ['\n# creator\nyes', '\n# position\na\n# x\nNaN', '\n# task',
        '\n# position\na\n# x\n1\n# position\na\n# x\n2']) {
        assert.throws(() => parseGraph(draft + suffix), { statusCode: 400, message: /^Error parsing response: ".+"$/ });
    }
});

test('conflicting prompts identify response parsing and retain the payload line number', () => {
    const source = '# workflow\ndefault\n# prompt\nFirst prompt.</think># workflow\ndefault\n# prompt\nSecond prompt.';
    assert.throws(() => parseWorkflowResponse(report('Plan ready.') + '\n\n' + source), {
        statusCode: 400,
        message: 'Error parsing response: "Conflicting prompt in line 6"',
    });
});

test('a handoff written before and after one delegation keeps both values', () => {
    const reserved = 'Reserved one batch and claimed item-1 (execution-1).\n\nDurable paths: tasks/item-1/run-state/claimed.json.';
    const dispatched = 'The create-book child is dispatched for item-1. Reconcile it from the service status.';
    const prompt = 'Process this one reserved request; do not claim another.\n\nSteps:\n1. Read claimed.json and handoff.json.';
    const source = report('I started the book batch. No book content has been created yet.')
        + `\n\n# nextNodePrompt\n${reserved}\n# nextEdgeId\nbatch-to-book\n# afterWorkflowsEdgeId\nbook-to-reconcile\n# workflow\ncreate-book\n# prompt\n${prompt}\n# nextNodePrompt\n${dispatched}`;
    assert.deepEqual(parseWorkflowResponse(source), {
        nextNodePrompt: `${reserved}\n\n${dispatched}`, nextEdgeId: 'batch-to-book', afterWorkflowsEdgeId: 'book-to-reconcile',
        workflows: [{ workflowTypeId: 'create-book', prompt }],
    });
    assert.match(workflowResponseContext(source).response, /Reserved one batch[\s\S]*is dispatched for item-1/);
    const branch = { edges: [{ id: 'batch-to-book', sourceTaskId: 'select-task', targetTaskId: 'run-workflows' }] };
    assert.equal(parseRoute(source, branch, 'select-task').nextNodePrompt, `${reserved}\n\n${dispatched}`);
});

test('repeated handoffs keep each distinct value once, in order', () => {
    for (const [source, expected] of [
        ['# nextNodePrompt\nFirst\n# nextEdgeId\nGo\n# nextNodePrompt\nSecond\n# next-node-prompt\nFirst', 'First\n\nSecond'],
        ['# nextNodePrompt\nFirst\n# nextEdgeId\nGo\n# NEXT_NODE_PROMPT\nFirst', 'First'],
        ['# nextNodePrompt\n\n# nextEdgeId\nGo\n# nextNodePrompt\nSecond', 'Second'],
        ['# message\nFirst\n# nextEdgeId\nGo\n# message\nSecond', 'First\n\nSecond'],
        ['# nextEdgeId\nGo\n# workflow\na\n# prompt\nOne\n# workflow\nb\n# prompt\nTwo\n# nextNodePrompt\nFirst\n# nextNodePrompt\nSecond', 'First\n\nSecond'],
    ]) assert.equal(parseWorkflowResponse(source).nextNodePrompt, expected, source);
});

test('a different handoff in a repeated payload or under its legacy name still conflicts', () => {
    const payload = (handoff, prompt) => `# nextNodePrompt\n${handoff}\n# nextEdgeId\nGo\n# afterWorkflowsEdgeId\nAfter\n# workflow\nchild\n# prompt\n${prompt}\n`;
    const trailing = (handoff, prompt) => `# nextEdgeId\nGo\n# afterWorkflowsEdgeId\nAfter\n# workflow\nchild\n# prompt\n${prompt}\n# nextNodePrompt\n${handoff}\n`;
    for (const [source, line] of [
        [payload('Draft', 'One') + payload('Final', 'Two'), 11],
        [trailing('Draft', 'One') + trailing('Final', 'Two'), 19],
        [payload('Draft', 'One') + trailing('Final', 'Two'), 19],
        ['# nextNodePrompt\nDraft\n# nextEdgeId\nGo\n# workflow\nchild\n# prompt\nOne\n# nextNodePrompt\nFinal\n# workflow\nchild\n# prompt\nTwo', 9],
        ['# nextEdgeId\nGo\n# nextNodePrompt\nFirst\n# message\nSecond', 5],
    ]) {
        assert.throws(() => parseWorkflowResponse(source), {
            statusCode: 400, message: `Error parsing response: "Conflicting nextNodePrompt in line ${line}"`,
        }, source);
    }
    for (const [source, field] of [
        ['# nextEdgeId\nGo\n# nextNodePrompt\nFirst\n# nextNodePrompt\nSecond\n# nextEdgeId\nOther', 'nextEdgeId'],
        ['# workflow\nchild\n# prompt\nOne\n# nextNodePrompt\nFirst\n# workflow\nchild\n# prompt\nOne\n# prompt\nTwo', 'prompt'],
    ]) assert.throws(() => parseWorkflowResponse(source), new RegExp(`Conflicting ${field}`), source);
});

test('structured Markdown wins over JSON examples inside prose', () => {
    const parsed = parseWorkflowResponse('# nextNodePrompt\nExample:\n```json\n{"nextEdgeId":"wrong"}\n```\n# nextEdgeId\nGo');
    assert.equal(parsed.nextEdgeId, 'Go');
    assert.match(parsed.nextNodePrompt, /wrong/);
});

test('generation prompt example is parseable and system instructions request Markdown', () => {
    const prompt = generationPrompt({ skillsets: [] });
    const example = prompt.split('Technical payload example, placed after the human report:\n')[1];
    assert.equal(normalizeWorkflow(parseGraph(example)).tasks.length, 2);
    for (const text of [prompt, creatorPrompt(graph, 'a', []), routingPrompt(graph, 'a')]) {
        assert.match(text, /Markdown/);
        assert.doesNotMatch(text, /Return one JSON object/);
        assert.match(text, /fenced text block/);
        assert.match(text, /human report first/);
        assert.match(text, /after the closing marker/);
    }
});

test('nextNodePrompt normalizes Markdown and JSON names, including the legacy message alias', () => {
    for (const key of ['nextNodePrompt', 'NEXT_NODE_PROMPT', 'next-node-prompt', 'message', 'Message']) {
        for (const source of [`##${key}\nBuilt index.html.\n# nextEdgeId\nGo`, JSON.stringify({ [key]: 'Built index.html.', nextEdgeId: 'Go' })]) {
            const parsed = parseWorkflowResponse(source);
            assert.equal(parsed.nextNodePrompt, 'Built index.html.');
            assert.ok(!Object.hasOwn(parsed, 'message'));
            assert.equal(parseRoute(source, graph, 'a').nextNodePrompt, 'Built index.html.');
        }
    }
    assert.throws(() => parseWorkflowResponse('# nextNodePrompt\nFirst\n# message\nSecond'), /Conflicting nextNodePrompt/);
});
