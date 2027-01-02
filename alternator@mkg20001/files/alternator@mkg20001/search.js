const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function isSubsequence(needle, hay) {
    let i = 0;
    for (const c of hay)
        if (c === needle[i])
            i++;
    return i === needle.length;
}

// Lower is better, -1 is no match.
function scoreToken(token, label, path) {
    const at = label.indexOf(token);
    if (at === 0)
        return 0;
    if (at > 0)
        return label[at - 1] === ' ' ? 1 : 2;
    if (path.includes(token))
        return 4;
    return isSubsequence(token, label) ? 8 : -1;
}

/** Items ({label, path: [string]}) matching every word of the query, best first. */
function search(items, query) {
    const tokens = fold(query).split(/\s+/).filter(Boolean);
    const hits = [];
    for (const item of items) {
        const label = fold(item.label), path = fold(item.path.join(' '));
        const scores = tokens.map(t => scoreToken(t, label, path));
        if (!scores.includes(-1))
            hits.push({ item, score: scores.reduce((a, b) => a + b, 0) });
    }
    // sort() is stable, so equal scores stay in menu order
    return hits.sort((a, b) => a.score - b.score).map(h => h.item);
}
