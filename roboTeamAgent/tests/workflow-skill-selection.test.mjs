import assert from 'node:assert/strict';
import test from 'node:test';
import { flattenSelections, groupedSelections, selectionState, toggleWorkflowSelection, workflowWithIndividualSkills } from '../public/workflow-skill-selection.js';

const skill = (name, repository = 'bizanso') => ({ id: `${repository}/${name}`, name, kind: 'skill', repositoryId: repository });
const group = (name, skills, repository = 'bizanso') => ({ id: `${repository}/${name}`, name, skills, kind: 'skillset', repositoryId: repository });
const draft = group('Draft opportunities', ['list-categories', 'list-domains', 'opportunity-schema']);
const review = group('Review and publish opportunities', ['check-opportunities', 'find-similar-opportunities', 'create-opportunities', 'list-categories', 'list-domains']);
const catalog = [draft, review, ...[...new Set([...draft.skills, ...review.skills])].map(name => skill(name)), skill('add-comments', 'PromotionScoutV2')];
const reviewIds = review.skills.map(name => `bizanso/${name}`);

test('existing Review and publish skills display as their group alongside Scout skills', () => {
    const ids = [...reviewIds, 'PromotionScoutV2/add-comments'];
    assert.deepEqual(groupedSelections(ids, catalog), [review.id, 'PromotionScoutV2/add-comments']);
    assert.deepEqual(selectionState(review, ids), { selected: true, partial: false });
    assert.deepEqual(ids, [...reviewIds, 'PromotionScoutV2/add-comments']);
});

test('individual changes make a complete group partial and restore it without persisting its name', () => {
    const selected = toggleWorkflowSelection([], review, true, catalog);
    assert.deepEqual(selected, reviewIds);
    const removed = toggleWorkflowSelection(selected, skill('list-domains'), false, catalog);
    assert.deepEqual(selectionState(review, removed), { selected: false, partial: true });
    assert.ok(!groupedSelections(removed, catalog).includes(review.id));
    const restored = toggleWorkflowSelection(removed, skill('list-domains'), true, catalog);
    assert.deepEqual(groupedSelections(restored, catalog), [review.id]);
    assert.ok(!restored.includes(review.id));
});

test('overlapping groups share individual selections and removing a group preserves unrelated skills', () => {
    const both = toggleWorkflowSelection([...reviewIds, 'PromotionScoutV2/add-comments'], draft, true, catalog);
    assert.equal(both.filter(id => id === 'bizanso/list-domains').length, 1);
    assert.deepEqual(groupedSelections(both, catalog), [review.id, draft.id, 'PromotionScoutV2/add-comments']);
    const remaining = toggleWorkflowSelection(both, review, false, catalog);
    assert.deepEqual(new Set(remaining), new Set(['bizanso/opportunity-schema', 'PromotionScoutV2/add-comments']));
    assert.equal(selectionState(draft, remaining).partial, true);
});

test('nested and duplicate groups do not duplicate the same pills', () => {
    const nested = group('Catalogs', ['list-domains', 'list-categories']);
    const duplicate = group('Review alias', review.skills);
    assert.deepEqual(groupedSelections(reviewIds, [nested, review, duplicate, ...catalog]), [review.id]);
});

test('matching stays repository scoped and unavailable selections remain removable', () => {
    const foreign = review.skills.map(name => `other/${name}`);
    assert.equal(selectionState(review, foreign).selected, false);
    assert.deepEqual(flattenSelections(['removed/unknown'], catalog), ['removed/unknown']);
    assert.deepEqual(toggleWorkflowSelection(['removed/unknown'], { id: 'removed/unknown' }, false, catalog), []);
});

test('editor save expands existing group selections without mutating input or changing builtins', () => {
    const builtin = { ...group('copilot', ['bash'], 'copilot'), repositoryKind: 'builtin' };
    const graph = { id: 'example', tasks: [{ id: 'review', skillsets: [review.id, reviewIds[0], builtin.id] }, { id: 'children', kind: 'run-workflows' }] };
    const saved = workflowWithIndividualSkills(graph, [...catalog, builtin]);
    assert.deepEqual(saved.tasks[0].skillsets, [...reviewIds, builtin.id]);
    assert.deepEqual(graph.tasks[0].skillsets, [review.id, reviewIds[0], builtin.id]);
    assert.deepEqual(saved.tasks[1], graph.tasks[1]);
});
