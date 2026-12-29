"use strict";
// searchCalculator.js - The calculator result: detecting and safely evaluating arithmetic.
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const _singleLine = AppSearch.singleLine;
const MAX_MATH_EXPRESSION_LENGTH = 128;
function _prepareCalculatorExpression(value) {
    return _singleLine(value, MAX_MATH_EXPRESSION_LENGTH)
        .replace(/^\s*=\s*|\s*=\s*$/g, '')
        .replace(/[−–—]/g, '-')
        .replace(/×/g, '*')
        .replace(/÷/g, '/');
}
// Rewrites one typed number with "." decimals and no thousands separators.
// A separator repeated, or followed by the other one, can only group
// thousands. A lone "1,000" is a thousand in English and one in Portuguese,
// so the session language decides, as in the calculator the result opens.
function _normalizeNumber(text) {
    const last = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','));
    if (last < 0)
        return text;
    const decimal = text[last], group = decimal === ',' ? '.' : ',';
    const whole = text.slice(0, last), grouped = /^[1-9]\d{0,2}([.,])\d{3}(\1\d{3})*$/;
    if (grouped.test(text) && (whole.includes(decimal) || (1.5).toLocaleString().charAt(1) !== decimal))
        return text.replace(/[.,]/g, '');
    if (whole.includes(group) && grouped.test(whole))
        return whole.split(group).join('') + '.' + text.slice(last + 1);
    // Anything else keeps every separator: more than one is not a number.
    return text.replace(/,/g, '.');
}
function _normalizeMathExpression(value) {
    return _prepareCalculatorExpression(value)
        .replace(/\s+/g, '')
        .replace(/[\d.,]+/g, _normalizeNumber)
        .replace(/(\d|\)|%)\(/g, '$1*(')
        .replace(/\)(\d)/g, ')*$1');
}
function _isMathExpression(value) {
    return _isNormalizedMath(_normalizeMathExpression(value));
}
function _isNormalizedMath(normalized) {
    return normalized.length <= MAX_MATH_EXPRESSION_LENGTH &&
        /^[\d\+\-\*\/\^\(\)\.%]+$/.test(normalized) &&
        ((normalized.length >= 2 && normalized.indexOf('%') !== -1) ||
            (normalized.length >= 3 && /[\+\-\*\/\^]/.test(normalized)));
}
// Small recursive-descent parser. It deliberately supports only arithmetic
// tokens, avoids dynamic evaluation, preserves conventional precedence, and
// makes exponentiation right-associative (2^3^2 == 2^(3^2)). Percentages bind
// tightly (50% == 0.5, 200*15% == 30) and adjust additive terms (100+15% == 115).
function _evaluateMathExpression(value) {
    let input = _normalizeMathExpression(value);
    if (!_isNormalizedMath(input))
        return null;
    let position = 0;
    let finiteOrNull = (number) => typeof number === 'number' && isFinite(number) ? number : null;
    let parsePrimary;
    let parsePower;
    let parseUnary;
    let parseMultiplyDivide;
    let parseAddSubtract;
    parsePrimary = () => {
        let value = null;
        if (input.charAt(position) === '(') {
            position++;
            value = parseAddSubtract();
            if (value === null || input.charAt(position) !== ')')
                return null;
            position++;
        }
        else {
            let start = position;
            let hasDigit = false;
            while (/\d/.test(input.charAt(position))) {
                hasDigit = true;
                position++;
            }
            if (input.charAt(position) === '.') {
                position++;
                while (/\d/.test(input.charAt(position))) {
                    hasDigit = true;
                    position++;
                }
            }
            if (!hasDigit)
                return null;
            value = finiteOrNull(Number(input.slice(start, position)));
            if (value === null)
                return null;
        }
        let isPercent = false;
        if (input.charAt(position) === '%') {
            position++;
            const scaled = finiteOrNull(value / 100);
            if (scaled === null)
                return null;
            value = scaled;
            isPercent = true;
        }
        return { value, isPercent };
    };
    parsePower = () => {
        let left = parsePrimary();
        if (left === null)
            return null;
        if (input.charAt(position) === '^') {
            position++;
            let right = parseUnary();
            if (right === null)
                return null;
            const powered = finiteOrNull(Math.pow(left.value, right.value));
            return powered === null ? null : { value: powered, isPercent: false };
        }
        return left;
    };
    parseUnary = () => {
        let token = input.charAt(position);
        if (token === '+' || token === '-') {
            position++;
            let valueAfterSign = parseUnary();
            if (valueAfterSign === null)
                return null;
            return {
                value: token === '-' ? -valueAfterSign.value : valueAfterSign.value,
                isPercent: valueAfterSign.isPercent
            };
        }
        return parsePower();
    };
    parseMultiplyDivide = () => {
        let term = parseUnary();
        if (term === null)
            return null;
        let value = term.value;
        let isPercent = term.isPercent;
        while (position < input.length) {
            let operator = input.charAt(position);
            if (operator !== '*' && operator !== '/')
                break;
            position++;
            let right = parseUnary();
            if (right === null || (operator === '/' && right.value === 0))
                return null;
            const next = operator === '*'
                ? finiteOrNull(value * right.value)
                : finiteOrNull(value / right.value);
            if (next === null)
                return null;
            value = next;
            isPercent = false;
        }
        return { value, isPercent };
    };
    parseAddSubtract = () => {
        let term = parseMultiplyDivide();
        if (term === null)
            return null;
        let value = term.value;
        while (position < input.length) {
            let operator = input.charAt(position);
            if (operator !== '+' && operator !== '-')
                break;
            position++;
            let right = parseMultiplyDivide();
            if (right === null)
                return null;
            const delta = right.isPercent
                ? finiteOrNull(value * right.value)
                : right.value;
            if (delta === null)
                return null;
            const next = operator === '+'
                ? finiteOrNull(value + delta)
                : finiteOrNull(value - delta);
            if (next === null)
                return null;
            value = next;
        }
        return value;
    };
    let result = parseAddSubtract();
    if (result === null || position !== input.length)
        return null;
    const clean = finiteOrNull(Number.isSafeInteger(result)
        ? result
        : Number(result.toPrecision(15)));
    return clean === 0 ? 0 : clean;
}
var prepareCalculatorExpression = _prepareCalculatorExpression;
var isMathExpression = _isMathExpression;
var evaluateMathExpression = _evaluateMathExpression;
