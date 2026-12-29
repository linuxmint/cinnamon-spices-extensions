"use strict";
// appSearch.js - Application search: normalized metadata, scoring and fuzzy matching.
// Query-time work compares short prepared strings, fast enough for every keystroke.
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppUsage = Extension.appUsage;
function _normalize(text) {
    // Not toLocaleLowerCase(): in Turkish and Azeri it folds "I" to a dotless
    // "ı", so typing "ink" would never find Inkscape.
    let value = String(text || '').toLowerCase();
    try {
        return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');
    }
    catch (e) {
        return value;
    }
}
function _singleLine(text, maxLength) {
    let value = String(text || '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (maxLength > 0 && value.length > maxLength)
        // Never half of a surrogate pair: such text cannot be encoded.
        return value.slice(0, Math.max(1, maxLength - 1)).replace(/[\ud800-\udbff]$/, '') + '…';
    return value;
}
const MAX_FUZZY_APP_COMPARISONS = 3600;
function _normalizeSearchPhrase(text) {
    return _normalize(text)
        .replace(/[._\-\/:;,()\[\]{}]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function _searchWords(text) {
    let normalized = _normalizeSearchPhrase(text);
    return normalized ? normalized.split(' ').filter(word => word.length > 0) : [];
}
function _makeInitials(words) {
    let initials = '';
    for (let i = 0; i < words.length; i++) {
        if (words[i])
            initials += words[i].charAt(0);
    }
    return initials;
}
function _buildAppSearchMetadata(displayName, description, keywords, desktopId) {
    let safeName = _singleLine(displayName, 160);
    let safeDescription = _singleLine(description, 240);
    let safeKeywords = _singleLine(keywords, 320);
    let safeDesktopId = _singleLine(desktopId, 240);
    let name = _normalizeSearchPhrase(safeName);
    let descriptionSearch = _normalizeSearchPhrase(safeDescription);
    let keywordsSearch = _normalizeSearchPhrase(safeKeywords);
    let idSearch = _normalizeSearchPhrase(safeDesktopId.replace(/\.desktop$/i, ''));
    let nameWords = name ? name.split(' ') : [];
    let descriptionWords = descriptionSearch ? descriptionSearch.split(' ') : [];
    let keywordWords = keywordsSearch ? keywordsSearch.split(' ') : [];
    let idWords = idSearch ? idSearch.split(' ') : [];
    return {
        displayName: safeName,
        description: safeDescription,
        keywords: safeKeywords,
        desktopId: safeDesktopId,
        name: name,
        descriptionSearch: descriptionSearch,
        keywordsSearch: keywordsSearch,
        idSearch: idSearch,
        nameWords: nameWords,
        descriptionWords: descriptionWords,
        keywordWords: keywordWords,
        idWords: idWords,
        initials: _makeInitials(nameWords),
        compactName: nameWords.join(''),
        searchText: [
            name,
            descriptionSearch,
            keywordsSearch,
            idSearch
        ].filter(value => value.length > 0).join(' ')
    };
}
var prepareAppSearchQuery = function prepareAppSearchQuery(value) {
    let normalized = _normalizeSearchPhrase(_singleLine(value, 256));
    let words = normalized
        ? normalized.split(' ').filter(word => word.length > 0)
        : [];
    return {
        normalized: normalized,
        words: words,
        compact: words.join('')
    };
};
function _bestWordScore(words, token, exactScore, prefixScore, containsScore) {
    let best = 0;
    for (let i = 0; i < words.length; i++) {
        let word = words[i];
        let score = 0;
        if (word === token)
            score = exactScore;
        else if (word.indexOf(token) === 0)
            score = prefixScore;
        else if (word.indexOf(token) !== -1)
            score = containsScore;
        // Earlier words are normally more representative of the app's title.
        if (score > 0)
            score -= Math.min(12, i * 2);
        if (score > best)
            best = score;
    }
    return best;
}
function _scoreDirectAppEntry(entry, query) {
    if (!entry || query.words.length === 0)
        return null;
    let name = entry.name || _normalizeSearchPhrase(entry.displayName || '');
    let score = 0;
    let phraseIndex = name.indexOf(query.normalized);
    if (name === query.normalized) {
        score += 1400;
    }
    else if (phraseIndex === 0) {
        score += 1100 - Math.min(120, name.length - query.normalized.length);
    }
    else if (phraseIndex > 0) {
        const atWordStart = name.charAt(phraseIndex - 1) === ' ';
        score += (atWordStart ? 820 : 660) - Math.min(180, phraseIndex * 5);
    }
    let nameWords = entry.nameWords || _searchWords(entry.displayName || '');
    let keywordWords = entry.keywordWords || _searchWords(entry.keywords || '');
    let descriptionWords = entry.descriptionWords ||
        _searchWords(entry.description || '');
    let idWords = entry.idWords || _searchWords(entry.desktopId || '');
    let compactMatched = false;
    if (query.compact.length >= 2) {
        let initials = entry.initials || _makeInitials(nameWords);
        let compactName = entry.compactName || nameWords.join('');
        if (initials === query.compact) {
            score += 880;
            compactMatched = true;
        }
        else if (initials.indexOf(query.compact) === 0) {
            score += 680;
            compactMatched = true;
        }
        else if (phraseIndex !== 0 &&
            ((query.words.length > 1 && nameWords.length === 1) ||
                (query.words.length === 1 && query.compact.length >= 4 && nameWords.length > 1)) &&
            compactName.indexOf(query.compact) === 0) {
            score += 420;
            compactMatched = true;
        }
    }
    let tokenScore = 0;
    let allTokensInName = true;
    for (let i = 0; i < query.words.length; i++) {
        let token = query.words[i];
        let nameScore = _bestWordScore(nameWords, token, 138, 120, 84);
        let keywordScore = _bestWordScore(keywordWords, token, 92, 76, 50);
        let idScore = _bestWordScore(idWords, token, 66, 52, 32);
        let descriptionScore = _bestWordScore(descriptionWords, token, 48, 38, 22);
        let best = Math.max(nameScore, keywordScore, idScore, descriptionScore);
        if (best <= 0) {
            if (query.words.length === 1 && compactMatched)
                continue;
            return null;
        }
        if (nameScore <= 0)
            allTokensInName = false;
        tokenScore += best;
    }
    score += 180 + tokenScore;
    if (allTokensInName && query.words.length > 1)
        score += 120;
    // Keep the hot search path purely metadata-based. Crossing from JS into
    // Cinnamon for each matching application's window state is surprisingly
    // visible on broad first-character queries and does not improve relevance
    // enough to justify blocking the compositor.
    return score;
}
// Bounded optimal-string-alignment distance. It handles a single adjacent
// transposition ("firefxo" -> "firefox") while abandoning rows that already
// exceed the allowed distance.
function _boundedDamerauLevenshtein(left, right, maxDistance) {
    if (left === right)
        return 0;
    if (!left || !right)
        return Math.max(left.length, right.length);
    if (Math.abs(left.length - right.length) > maxDistance)
        return maxDistance + 1;
    let previousPrevious = null;
    let previous = [];
    for (let j = 0; j <= right.length; j++)
        previous[j] = j;
    for (let i = 1; i <= left.length; i++) {
        let current = [i];
        let rowMinimum = current[0];
        for (let j = 1; j <= right.length; j++) {
            let substitutionCost = left.charAt(i - 1) === right.charAt(j - 1)
                ? 0
                : 1;
            let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + substitutionCost);
            if (previousPrevious && i > 1 && j > 1 &&
                left.charAt(i - 1) === right.charAt(j - 2) &&
                left.charAt(i - 2) === right.charAt(j - 1)) {
                value = Math.min(value, previousPrevious[j - 2] + 1);
            }
            current[j] = value;
            if (value < rowMinimum)
                rowMinimum = value;
        }
        if (rowMinimum > maxDistance)
            return maxDistance + 1;
        previousPrevious = previous;
        previous = current;
    }
    return previous[right.length];
}
// Characters of a word as a 32-bit set (code point modulo 32). An edit
// removes, replaces, inserts or swaps one character, so every distinct
// character of the token that the word lacks costs at least one edit, and the
// same holds the other way round. Hash collisions only hide differences, so
// the count is a lower bound of the distance and the filter never drops a
// match _boundedDamerauLevenshtein() would accept; it only skips the table.
function _characterMask(text) {
    let mask = 0;
    for (let i = 0; i < text.length; i++)
        mask |= 1 << (text.charCodeAt(i) & 31);
    return mask;
}
function _bitCount(value) {
    value -= (value >>> 1) & 0x55555555;
    value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
    return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
// Name words of catalog entries are stable arrays; their masks are computed
// once per catalog build.
const _wordMasks = new WeakMap();
function _wordMasksFor(words) {
    let masks = _wordMasks.get(words);
    if (!masks) {
        masks = words.map(_characterMask);
        _wordMasks.set(words, masks);
    }
    return masks;
}
function _scoreFuzzyTokenWords(words, token, comparisonBudget) {
    let maxDistance = token.length >= 8 ? 2 : 1;
    const tokenMask = _characterMask(token);
    const wordMasks = _wordMasksFor(words);
    let bestDistance = maxDistance + 1;
    let bestWordIndex = words.length;
    let bestLengthDelta = maxDistance + 1;
    for (let i = 0; i < words.length; i++) {
        if (comparisonBudget.count >= MAX_FUZZY_APP_COMPARISONS)
            break;
        let word = words[i];
        let lengthDelta = Math.abs(word.length - token.length);
        if (word.length < 3 || lengthDelta > maxDistance)
            continue;
        if (_bitCount(tokenMask & ~wordMasks[i]) > maxDistance ||
            _bitCount(wordMasks[i] & ~tokenMask) > maxDistance)
            continue;
        comparisonBudget.count++;
        let distance = _boundedDamerauLevenshtein(token, word, maxDistance);
        if (distance < bestDistance ||
            (distance === bestDistance && i < bestWordIndex) ||
            (distance === bestDistance && i === bestWordIndex &&
                lengthDelta < bestLengthDelta)) {
            bestDistance = distance;
            bestWordIndex = i;
            bestLengthDelta = lengthDelta;
        }
        // A perfect match in the first word cannot be improved.
        if (bestDistance === 0 && bestWordIndex === 0)
            break;
    }
    if (bestDistance > maxDistance)
        return null;
    // A typo in the first (or only) title word is usually a much stronger
    // signal than the same typo in a later generic word. This also keeps a
    // query such as "firefxo" focused on Firefox instead of a helper whose
    // title merely ends in "Firefox".
    let score = 360 - bestDistance * 90;
    score -= Math.min(72, bestWordIndex * 18);
    score -= Math.min(24, bestLengthDelta * 4);
    if (bestWordIndex === 0)
        score += 44;
    if (words.length === 1)
        score += 56;
    return score;
}
function _scoreFuzzyAppEntry(entry, words, comparisonBudget) {
    const nameWords = entry.nameWords || _searchWords(entry.displayName || '');
    if (words.length === 1)
        return _scoreFuzzyTokenWords(nameWords, words[0], comparisonBudget);
    const keywordWords = entry.keywordWords || _searchWords(entry.keywords || '');
    const idWords = entry.idWords || _searchWords(entry.desktopId || '');
    let total = 0;
    let fuzzyUsed = 0;
    for (let i = 0; i < words.length; i++) {
        const token = words[i];
        const direct = Math.max(_bestWordScore(nameWords, token, 138, 120, 84), _bestWordScore(keywordWords, token, 92, 76, 50), _bestWordScore(idWords, token, 66, 52, 32));
        if (direct > 0) {
            total += direct;
            continue;
        }
        if (token.length < 4 || token.length > 24)
            return null;
        const fuzzy = _scoreFuzzyTokenWords(nameWords, token, comparisonBudget);
        if (fuzzy === null)
            return null;
        fuzzyUsed++;
        total += Math.round(fuzzy * 0.4);
    }
    return fuzzyUsed > 0 ? Math.max(1, total - fuzzyUsed * 20) : null;
}
function _isWordStartNameMatch(entry, query) {
    const name = entry.name || _normalizeSearchPhrase(entry.displayName || '');
    const index = name.indexOf(query.normalized);
    return index === 0 || (index > 0 && name.charAt(index - 1) === ' ');
}
function _compareScoredApps(left, right) {
    if (right.score !== left.score)
        return right.score - left.score;
    return left.entry.displayName.localeCompare(right.entry.displayName);
}
// Direct matches of the previous query, so typing on narrows the set instead
// of rescanning the catalog. A direct match needs every query word inside a
// name, keyword, id or description word, or a single word that starts the
// initials: a longer query can only lose entries. The exception is the joined
// name rule (a single word of four or more characters, "vsco" for "VS Code"),
// which a shorter single word does not apply, so a single word must already
// have had four characters. Entries are compared by identity: callers pass a
// new array when the catalog changes and never edit one in place.
let _directCache = null;
function _directCandidates(entries, query) {
    const previous = _directCache;
    if (!previous || previous.entries !== entries ||
        !query.normalized.startsWith(previous.query.normalized))
        return entries;
    if (previous.query.words.length === 1 && query.words.length === 1 &&
        previous.query.compact.length < 4)
        return entries;
    return previous.matches;
}
// Drops the catalog the cache holds, with its App handles (on disable).
var forgetDirectMatches = function forgetDirectMatches() {
    _directCache = null;
};
var findAppMatches = function findAppMatches(entries, value, limit) {
    let query = prepareAppSearchQuery(value);
    let maximum = Math.max(0, Math.floor(limit || 0));
    const now = AppUsage.usageNow();
    if (!Array.isArray(entries) || maximum === 0 || query.words.length === 0)
        return [];
    const candidates = _directCandidates(entries, query);
    const directMatches = [];
    let scored = [];
    let directEntries = new Set();
    let directMatchCount = 0;
    let fuzzyTarget = Math.min(maximum, 6);
    // Search results request a small top-K; the full Apps grid still needs
    // every match. Bound sorting work only for the short-results path.
    let boundedResults = maximum <= 16 && maximum < entries.length;
    for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        let score = _scoreDirectAppEntry(entry, query);
        if (score === null)
            continue;
        directMatches.push(entry);
        const bonus = AppUsage.appUsageBonus(entry.desktopId, now);
        if (bonus)
            score += _isWordStartNameMatch(entry, query) ? bonus : Math.min(bonus, AppUsage.weakMatchUsageBonus);
        directMatchCount++;
        // We only need this set if fuzzy fallback can still run. Once there are
        // enough direct matches, stop retaining references for that purpose.
        if (directMatchCount <= fuzzyTarget)
            directEntries.add(entry);
        else if (directEntries.size > 0)
            directEntries.clear();
        let candidate = { entry, score: score };
        if (!boundedResults) {
            scored.push(candidate);
        }
        else if (scored.length < maximum ||
            _compareScoredApps(candidate, scored[scored.length - 1]) < 0) {
            let position = scored.length;
            while (position > 0 &&
                _compareScoredApps(candidate, scored[position - 1]) < 0)
                position--;
            scored.splice(position, 0, candidate);
            if (scored.length > maximum)
                scored.pop();
        }
    }
    if (!boundedResults)
        scored.sort(_compareScoredApps);
    _directCache = { entries, query, matches: directMatches };
    // Typo tolerance is a fallback, never the primary algorithm. Even when the
    // grid asks for every match, fuzzy results are capped to a short launcher-
    // sized list so one misspelling cannot fill the screen with weak guesses.
    if (directMatchCount < fuzzyTarget &&
        ((query.words.length === 1 &&
            query.words[0].length >= 4 &&
            query.words[0].length <= 24) ||
            (query.words.length >= 2 &&
                query.words.length <= 4 &&
                query.compact.length >= 6 &&
                query.compact.length <= 40))) {
        let comparisonBudget = { count: 0 };
        let fuzzy = [];
        for (let i = 0; i < entries.length; i++) {
            // The budget only grows: once spent, no later entry can be scored.
            if (comparisonBudget.count >= MAX_FUZZY_APP_COMPARISONS)
                break;
            if (directEntries.has(entries[i]))
                continue;
            let score = _scoreFuzzyAppEntry(entries[i], query.words, comparisonBudget);
            if (score !== null)
                fuzzy.push({ entry: entries[i], score: score + Math.min(AppUsage.weakMatchUsageBonus, AppUsage.appUsageBonus(entries[i].desktopId, now)) });
        }
        fuzzy.sort(_compareScoredApps);
        let fuzzySlots = Math.max(0, fuzzyTarget - directMatchCount);
        scored = scored.concat(fuzzy.slice(0, fuzzySlots));
        scored.sort(_compareScoredApps);
    }
    return scored.slice(0, maximum).map(item => item.entry);
};
var singleLine = _singleLine;
var normalize = _normalize;
var normalizeSearchPhrase = _normalizeSearchPhrase;
var buildAppSearchMetadata = _buildAppSearchMetadata;
