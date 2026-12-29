"use strict";
// searchFiles.js - File search query parsing, scan limits and file scoring.
const GLib = imports.gi.GLib;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const _singleLine = AppSearch.singleLine;
const HOME_DIR = GLib.get_home_dir();
const FILE_SEARCH_MAX_DEPTH = 5;
const FILE_SEARCH_MAX_DIRECTORIES = 800;
const FILE_SEARCH_MAX_TIME_MS = 420;
const FILE_SEARCH_MAX_CANDIDATES = 36;
const _normalizeSearchPhrase = AppSearch.normalizeSearchPhrase;
var COMMON_FILE_EXTENSIONS = new Set([
    'txt', 'md', 'pdf', 'doc', 'docx', 'odt', 'xls', 'xlsx', 'ods',
    'ppt', 'pptx', 'odp', 'csv', 'rtf', 'json', 'xml', 'yaml', 'yml',
    'toml', 'ini', 'conf', 'cfg', 'log', 'bak', 'tmp', 'png', 'jpg',
    'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico', 'mp3', 'wav', 'flac',
    'ogg', 'aac', 'm4a', 'mp4', 'mkv', 'avi', 'mov', 'webm', 'zip',
    'tar', 'gz', 'bz2', 'xz', '7z', 'rar', 'deb', 'rpm', 'appimage',
    'iso', 'sh', 'bash', 'py', 'js', 'ts', 'tsx', 'jsx', 'css', 'scss',
    'less', 'html', 'htm', 'sql', 'db', 'sqlite', 'c', 'cpp', 'h', 'hpp',
    'rs', 'go', 'java', 'kt', 'rb', 'php'
]);
function _prepareFileSearchQuery(value) {
    const raw = _singleLine(value, 256);
    const normalized = _normalizeSearchPhrase(raw);
    const words = normalized
        ? normalized.split(' ').filter(word => word.length > 0)
        : [];
    const extMatch = /(?:^|\S\.)([a-z0-9]{1,10})$/i.exec(raw);
    const dotPrefixMatch = raw.startsWith('.') && words.length === 1 ? words[0] : '';
    const extensionHint = dotPrefixMatch || (extMatch ? extMatch[1].toLowerCase() : '');
    return {
        normalized: normalized,
        words: words,
        compactLength: words.join('').length,
        extensionHint: extensionHint
    };
}
function _searchParentWords(pathOrUri) {
    if (!pathOrUri)
        return [];
    let normalizedPath = pathOrUri;
    if (normalizedPath === HOME_DIR)
        return [];
    if (normalizedPath.startsWith(HOME_DIR + '/'))
        normalizedPath = normalizedPath.slice(HOME_DIR.length + 1);
    const normalized = _normalizeSearchPhrase(normalizedPath);
    return normalized ? normalized.split(' ').filter(word => word.length > 0) : [];
}
function _scoreFileWithParent(name, parentWords, queryInfo) {
    if (!queryInfo || queryInfo.words.length <= 1 || !parentWords.length)
        return null;
    const displayName = _singleLine(name, 320);
    const normalizedName = _normalizeSearchPhrase(displayName);
    if (!normalizedName)
        return null;
    const nameWords = normalizedName.split(' ');
    let nameMatches = 0;
    let totalScore = 0;
    for (let i = 0; i < queryInfo.words.length; i++) {
        const token = queryInfo.words[i];
        const nameScore = _bestFileWordScore(nameWords, token);
        if (nameScore > 0) {
            nameMatches++;
            totalScore += nameScore;
            continue;
        }
        const parentScore = _bestFileWordScore(parentWords, token);
        if (parentScore <= 0)
            return null;
        totalScore += Math.round(parentScore * 0.65);
    }
    if (nameMatches === 0)
        return null;
    return 100 + totalScore + nameMatches * 25;
}
function _bestFileWordScore(words, token) {
    let best = 0;
    for (let i = 0; i < words.length; i++) {
        let word = words[i];
        let score = 0;
        if (word === token)
            score = 112;
        else if (word.indexOf(token) === 0)
            score = 94;
        else if (word.indexOf(token) !== -1)
            score = 62;
        if (score > 0)
            score -= Math.min(10, i * 2);
        if (score > best)
            best = score;
    }
    return best;
}
function _scoreFileName(name, queryInfo) {
    if (!queryInfo || queryInfo.words.length === 0)
        return null;
    let displayName = _singleLine(name, 320);
    let normalizedName = _normalizeSearchPhrase(displayName);
    if (!normalizedName)
        return null;
    // Reject nonmatching names before normalizing the extension-free stem.
    // Most enumerated files never become candidates, so that extra Unicode
    // normalization should be paid only by actual token matches.
    let words = normalizedName.split(' ');
    let tokenScore = 0;
    for (let i = 0; i < queryInfo.words.length; i++) {
        let best = _bestFileWordScore(words, queryInfo.words[i]);
        if (best <= 0)
            return null;
        tokenScore += best;
    }
    let lastDot = displayName.lastIndexOf('.');
    let stem = lastDot > 0
        ? _normalizeSearchPhrase(displayName.slice(0, lastDot))
        : normalizedName;
    let score = 0;
    let phraseIndex = normalizedName.indexOf(queryInfo.normalized);
    let stemIndex = stem.indexOf(queryInfo.normalized);
    let containsIndex = -1;
    if (phraseIndex > 0)
        containsIndex = phraseIndex;
    if (stemIndex > 0 &&
        (containsIndex < 0 || stemIndex < containsIndex))
        containsIndex = stemIndex;
    if (normalizedName === queryInfo.normalized)
        score += 1260;
    else if (stem === queryInfo.normalized)
        score += 1230;
    else if (phraseIndex === 0 || stemIndex === 0)
        score += 1020;
    else if (containsIndex > 0)
        score += 760 - Math.min(160, containsIndex * 4);
    score += 160 + tokenScore;
    if (queryInfo.words.length > 1)
        score += 70;
    return score;
}
function _getFileSearchLimits(queryInfo) {
    if (queryInfo.compactLength <= 2) {
        return {
            maxDepth: 2,
            maxDirectories: 120,
            maxTimeMs: 160,
            maxCandidates: 18
        };
    }
    if (queryInfo.compactLength <= 4) {
        return {
            maxDepth: 4,
            maxDirectories: 420,
            maxTimeMs: 280,
            maxCandidates: 28
        };
    }
    return {
        maxDepth: FILE_SEARCH_MAX_DEPTH,
        maxDirectories: FILE_SEARCH_MAX_DIRECTORIES,
        maxTimeMs: FILE_SEARCH_MAX_TIME_MS,
        maxCandidates: FILE_SEARCH_MAX_CANDIDATES
    };
}
function _scoreFileCandidate(name, queryInfo, options, baseScore = undefined) {
    let score = baseScore === undefined ? _scoreFileName(name, queryInfo) : baseScore;
    if (score === null)
        return null;
    options = options || {};
    score += Math.max(0, Number(options.priorityBonus || 0));
    score -= Math.max(0, Number(options.depth || 0)) * 4;
    if (options.recentRank !== undefined)
        score += Math.max(34, 126 - Number(options.recentRank) * 6);
    if (queryInfo.extensionHint &&
        name.toLowerCase().endsWith('.' + queryInfo.extensionHint))
        score += 350;
    let modifiedSeconds = Number(options.modifiedSeconds || 0);
    if (modifiedSeconds > 0) {
        let nowSeconds = Date.now() / 1000;
        let ageDays = Math.max(0, (nowSeconds - modifiedSeconds) / 86400);
        if (ageDays <= 7)
            score += 28;
        else if (ageDays <= 30)
            score += 18;
        else if (ageDays <= 365)
            score += 7;
    }
    return score;
}
function _compareFileCandidates(left, right) {
    if (right.score !== left.score)
        return right.score - left.score;
    if (!!right.recent !== !!left.recent)
        return right.recent ? 1 : -1;
    return left.name.localeCompare(right.name);
}
var prepareFileSearchQuery = _prepareFileSearchQuery;
var searchParentWords = _searchParentWords;
var scoreFileWithParent = _scoreFileWithParent;
var scoreFileName = _scoreFileName;
var getFileSearchLimits = _getFileSearchLimits;
var scoreFileCandidate = _scoreFileCandidate;
var compareFileCandidates = _compareFileCandidates;
