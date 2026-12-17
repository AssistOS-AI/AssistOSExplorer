export function objectiveReviewRanges(findings) {
    return findings.flatMap(finding => {
        const { reason, field, range } = finding ?? {};
        const { start, end } = range ?? {};
        if (field !== 'objective' || typeof reason !== 'string' || !/^[a-z_-]+$/.test(reason)
            || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return [];
        return [{ reason, start, end }];
    });
}

export function objectiveReviewExcerpts(objective, ranges) {
    const contextLength = 80;
    return ranges.flatMap(({ reason, start, end }) => {
        if (end > objective.length) return [];
        const left = Math.max(0, start - contextLength);
        const right = Math.min(objective.length, end + contextLength);
        const match = end - start > contextLength * 2
            ? objective.slice(start, start + contextLength) + '…' + objective.slice(end - contextLength, end)
            : objective.slice(start, end);
        const excerpt = (left ? '…' : '') + objective.slice(left, start) + match + objective.slice(end, right)
            + (right < objective.length ? '…' : '');
        return [{ reason, field: 'objective', excerpt: excerpt.toWellFormed().replace(/\s+/gu, ' ').trim() }];
    });
}
