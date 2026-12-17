// Workflow groups are a view over repository-qualified individual skills.
// Built-in selections retain their runtime-owned identity.
export function selectionMembers(entry) {
    if (entry?.kind !== 'skillset' || entry.repositoryKind === 'builtin'
        || entry.repositoryId === 'copilot' || !entry.skills?.length) return [entry.id];
    const repository = entry.repositoryId || entry.repositoryName || entry.id.split('/')[0];
    return entry.skills.map(name => `${repository}/${name}`);
}

export function flattenSelections(ids, catalog) {
    const entries = new Map(catalog.map(entry => [entry.id, entry]));
    return [...new Set(ids.flatMap(id => entries.has(id) ? selectionMembers(entries.get(id)) : [id]))];
}

export function selectionState(entry, selected) {
    const members = selectionMembers(entry);
    const count = members.filter(id => selected.includes(id)).length;
    return { selected: count === members.length, partial: count > 0 && count < members.length };
}

export function toggleWorkflowSelection(ids, entry, checked, catalog) {
    const selected = flattenSelections(ids, catalog);
    const members = selectionMembers(entry);
    return checked ? [...new Set([...selected, ...members])] : selected.filter(id => !members.includes(id));
}

export function groupedSelections(ids, catalog) {
    const selected = flattenSelections(ids, catalog);
    const covered = new Set();
    const groups = catalog.filter(entry => entry.kind === 'skillset' && selectionState(entry, selected).selected)
        .sort((a, b) => selectionMembers(b).length - selectionMembers(a).length);
    const result = [];
    for (const group of groups) {
        const members = selectionMembers(group);
        if (members.every(id => covered.has(id))) continue;
        result.push(group.id);
        for (const id of members) covered.add(id);
    }
    return [...result, ...selected.filter(id => !covered.has(id))];
}

export function workflowWithIndividualSkills(graph, catalog) {
    return { ...graph, tasks: graph.tasks.map(task => Array.isArray(task.skillsets)
        ? { ...task, skillsets: flattenSelections(task.skillsets, catalog) } : task) };
}
