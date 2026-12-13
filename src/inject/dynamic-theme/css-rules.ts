import {isContainerRuleSupported, isLayerRuleSupported, isSafari} from '../../utils/platform';
import {escapeRegExpSpecialChars} from '../../utils/text';
import {parseURL, getAbsoluteURL} from '../../utils/url';
import {logInfo, logWarn} from '../utils/log';

// Transient cache of rule.style.cssText populated during variables collection
// and consumed by stylesheet modification within the same synchronous pass.
let transientStyleCSSTextCache: WeakMap<CSSStyleRule, string> | null = null;

export function beginStyleCSSTextCache(): void {
    transientStyleCSSTextCache = new WeakMap();
}

export function endStyleCSSTextCache(): void {
    transientStyleCSSTextCache = null;
}

export function setCachedStyleCSSText(rule: CSSStyleRule, cssText: string): void {
    if (transientStyleCSSTextCache) {
        transientStyleCSSTextCache.set(rule, cssText);
    }
}

export function getCachedStyleCSSText(rule: CSSStyleRule): string | undefined {
    return transientStyleCSSTextCache?.get(rule);
}

export function iterateCSSRules(
    rules: CSSRuleList | CSSRule[] | Set<CSSRule>,
    iterate: (rule: CSSStyleRule) => void,
    onImportError?: () => void,
    importedSheets = new Set<CSSStyleSheet>()
): void {
    const handleRule = (rule: CSSRule) => {
        if (isStyleRule(rule)) {
            iterate(rule);
            if (rule.cssRules?.length > 0) {
                iterateCSSRules(rule.cssRules, iterate, onImportError, importedSheets);
            }
        } else if (isImportRule(rule)) {
            try {
                const importedSheet = rule.styleSheet!;
                if (!importedSheets.has(importedSheet)) {
                    importedSheets.add(importedSheet);
                    iterateCSSRules(importedSheet.cssRules, iterate, onImportError, importedSheets);
                }
            } catch (err) {
                logInfo(`Found a non-loaded link.`);
                onImportError?.();
            }
        } else if (isMediaRule(rule)) {
            const media = Array.from(rule.media);
            const isScreenOrAllOrQuery = media.some((m) => m.startsWith('screen') || m.startsWith('all') || m.startsWith('('));
            const isNotScreen = !isScreenOrAllOrQuery && media.some((m) => ignoredMedia.some((i) => m.startsWith(i)));

            if (isScreenOrAllOrQuery || !isNotScreen) {
                iterateCSSRules(rule.cssRules, iterate, onImportError, importedSheets);
            }
        } else if (isSupportsRule(rule)) {
            if (CSS.supports(rule.conditionText)) {
                iterateCSSRules(rule.cssRules, iterate, onImportError, importedSheets);
            }
        } else if (isLayerRule(rule)) {
            iterateCSSRules(rule.cssRules, iterate, onImportError, importedSheets);
        } else if (isContainerRule(rule)) {
            iterateCSSRules(rule.cssRules, iterate, onImportError, importedSheets);
        } else {
            logWarn(`CSSRule type not supported`, rule);
        }
    };
    if (rules instanceof Set) {
        rules.forEach(handleRule);
    } else {
        for (let i = 0, len = rules.length; i < len; i++) {
            handleRule(rules[i]);
        }
    }
}

export const ignoredMedia = [
    'aural',
    'braille',
    'embossed',
    'handheld',
    'print',
    'projection',
    'speech',
    'tty',
    'tv',
];

// These properties are not iterable
// when they depend on variables
const shorthandVarDependantProperties = [
    'background',
    'border',
    'border-color',
    'border-bottom',
    'border-left',
    'border-right',
    'border-top',
    'outline',
    'outline-color',
];

const shorthandVarDepPropRegexps = isSafari ? shorthandVarDependantProperties.map((prop) => {
    const regexp = new RegExp(`${prop}:\\s*(.*?)\\s*;`);
    return [prop, regexp] as [string, RegExp];
}) : null;

type CSSDeclarationEntry = [property: string, value: string];

// Stylesheet rules are inspected more than once (variables store, stylesheet modifier,
// re-renders), and enumerating every longhand via getPropertyValue() is expensive.
// Entries are reused only while the rule's serialized text is unchanged,
// so CSSOM modifications invalidate the cache.
const ruleDeclarationsCache = new WeakMap<CSSStyleDeclaration, {cssText: string; entries: CSSDeclarationEntry[]}>();

// Only properties that Dark Reader's variables store, stylesheet modifier,
// or inline style handler can inspect or modify.
function isRelevantCSSProperty(property: string, hasVar: boolean): boolean {
    if (property.charCodeAt(0) === 45 && property.charCodeAt(1) === 45) {
        return true; // '--*' custom property
    }
    if (
        property.includes('color') ||
        property === 'fill' ||
        property === 'stroke' ||
        property === 'background-image' ||
        property === 'list-style-image' ||
        property.includes('shadow') ||
        property === 'background-clip' ||
        property === 'background-position' ||
        property === 'background-repeat' ||
        property === 'background-size'
    ) {
        return true;
    }
    if (hasVar && (
        property.startsWith('background') ||
        property.startsWith('border') ||
        property.startsWith('outline')
    )) {
        return true;
    }
    return false;
}

// Shorthands that expand to color/image/shadow longhands in CSSStyleDeclaration
// and therefore cannot be parsed purely as single declarations from cssText.
const expandableShorthands = new Set([
    'background',
    'border',
    'border-top',
    'border-right',
    'border-bottom',
    'border-left',
    'border-color',
    'border-block',
    'border-inline',
    'border-block-start',
    'border-block-end',
    'border-inline-start',
    'border-inline-end',
    'border-block-color',
    'border-inline-color',
    'outline',
    'column-rule',
    'text-decoration',
    'text-emphasis',
    'list-style',
    '-webkit-text-stroke',
    'all',
]);

const simpleBorderColorRegex = /^\S+\s+(?:solid|dashed|dotted|double|groove|ridge|inset|outset)\s+(rgba?\([^)]+\))$/;

// Fast pure-JS declaration parser for normalized `style.cssText`.
// Returns false if the rule contains syntax/shorthands that require CSSOM longhand enumeration.
function tryParseSimpleCSSText(
    style: CSSStyleDeclaration,
    cssText: string,
    hasVar: boolean,
    iterate: (property: string, value: string) => void,
): boolean {
    if (
        cssText.includes('"') ||
        cssText.includes("'") ||
        cssText.includes('url(') ||
        cssText.includes(': ;')
    ) {
        return false;
    }
    const parsed: CSSDeclarationEntry[] = [];
    const len = cssText.length;
    let pos = 0;
    while (pos < len) {
        while (pos < len && cssText.charCodeAt(pos) <= 32) {
            pos++;
        }
        if (pos >= len) {
            break;
        }
        const colon = cssText.indexOf(':', pos);
        if (colon === -1) {
            return false;
        }
        const prop = cssText.slice(pos, colon).trim();
        let semi = cssText.indexOf(';', colon + 1);
        if (semi === -1) {
            semi = len;
        }
        // If there are parentheses before the semicolon, ensure they're balanced
        let valStart = colon + 1;
        while (valStart < semi && cssText.charCodeAt(valStart) <= 32) {
            valStart++;
        }
        let valEnd = semi;
        while (valEnd > valStart && cssText.charCodeAt(valEnd - 1) <= 32) {
            valEnd--;
        }
        let val = cssText.slice(valStart, valEnd);
        if (val.includes('(') && !val.includes(')')) {
            return false;
        }
        if (val.endsWith('!important')) {
            val = val.slice(0, -10).trim();
        }
        pos = semi + 1;
        if (!val) {
            continue;
        }
        if (prop === 'border' && !hasVar) {
            const borderMatch = simpleBorderColorRegex.exec(val);
            if (borderMatch) {
                const c = borderMatch[1];
                parsed.push(['border-top-color', c], ['border-right-color', c], ['border-bottom-color', c], ['border-left-color', c]);
                continue;
            }
            const topColor = style.getPropertyValue('border-top-color').trim();
            const rightColor = style.getPropertyValue('border-right-color').trim();
            const bottomColor = style.getPropertyValue('border-bottom-color').trim();
            const leftColor = style.getPropertyValue('border-left-color').trim();
            if (topColor) {
                parsed.push(['border-top-color', topColor]);
            }
            if (rightColor) {
                parsed.push(['border-right-color', rightColor]);
            }
            if (bottomColor) {
                parsed.push(['border-bottom-color', bottomColor]);
            }
            if (leftColor) {
                parsed.push(['border-left-color', leftColor]);
            }
            continue;
        }
        if (expandableShorthands.has(prop)) {
            if (hasVar && prop === 'background' && val.includes('var(')) {
                parsed.push([prop, val]);
                continue;
            }
            return false;
        }
        if (isRelevantCSSProperty(prop, hasVar)) {
            parsed.push([prop, val]);
        }
    }
    for (let i = 0, n = parsed.length; i < n; i++) {
        iterate(parsed[i][0], parsed[i][1]);
    }
    return true;
}

export function iterateCSSDeclarations(
    style: CSSStyleDeclaration,
    iterate: (property: string, value: string) => void,
    shouldIterate?: (cssText: string) => boolean,
    preloadedCSSText?: string,
): void {
    const cssText = preloadedCSSText !== undefined ? preloadedCSSText : style.cssText;
    if (!cssText) {
        return;
    }
    if (shouldIterate && !shouldIterate(cssText)) {
        return;
    }
    // Inline styles are not cached: they are modified while being iterated
    if (!style.parentRule) {
        collectCSSDeclarations(style, cssText, iterate);
        return;
    }
    let cached = ruleDeclarationsCache.get(style);
    if (!cached || cached.cssText !== cssText) {
        const entries: CSSDeclarationEntry[] = [];
        collectCSSDeclarations(style, cssText, (property, value) => entries.push([property, value]));
        cached = {cssText, entries};
        ruleDeclarationsCache.set(style, cached);
    }
    const entries = cached.entries;
    for (let i = 0, len = entries.length; i < len; i++) {
        iterate(entries[i][0], entries[i][1]);
    }
}

function collectCSSDeclarations(style: CSSStyleDeclaration, cssText: string, iterate: (property: string, value: string) => void): void {
    const hasVar = cssText.includes('var(');
    if (tryParseSimpleCSSText(style, cssText, hasVar, iterate)) {
        return;
    }
    if (hasVar) {
        if (isSafari) {
            // Safari doesn't show shorthand properties' values
            shorthandVarDepPropRegexps!.forEach(([prop, regexp]) => {
                if (cssText.includes(prop)) {
                    const match = cssText.match(regexp);
                    if (match && match[1]) {
                        const val = match[1].trim();
                        iterate(prop, val);
                    }
                }
            });
        } else {
            for (let i = 0, len = shorthandVarDependantProperties.length; i < len; i++) {
                const prop = shorthandVarDependantProperties[i];
                if (cssText.includes(prop)) {
                    const val = style.getPropertyValue(prop);
                    if (val && val.includes('var(')) {
                        iterate(prop, val);
                    }
                }
            }
        }
    }

    if (
        (
            cssText.includes('background-color: ;') ||
            cssText.includes('background-image: ;')
        ) && !style.getPropertyValue('background')
    ) {
        handleEmptyShorthand('background', style, iterate);
    }
    if (cssText.includes('border-') && cssText.includes('-color: ;') && !style.getPropertyValue('border')) {
        handleEmptyShorthand('border', style, iterate);
    }

    for (let i = 0, len = style.length; i < len; i++) {
        const property = style[i];
        if (!isRelevantCSSProperty(property, hasVar)) {
            continue;
        }
        const value = style.getPropertyValue(property).trim();
        if (!value) {
            continue;
        }
        iterate(property, value);
    }
}

// `rule.cssText` fails when the rule has both
// `background: var()` and `background-*`.
// This fix retrieves the source value from CSS text,
// but will only work for <style> elements and
// there is a chance of multiple matches.
// https://issues.chromium.org/issues/40252592
function handleEmptyShorthand(shorthand: string, style: CSSStyleDeclaration, iterate: (property: string, value: string) => void) {
    const parentRule = style.parentRule;
    if (isStyleRule(parentRule)) {
        const sourceCSSText = parentRule.parentStyleSheet?.ownerNode?.textContent;
        if (sourceCSSText) {
            let escapedSelector = escapeRegExpSpecialChars(parentRule.selectorText);
            escapedSelector = escapedSelector.replaceAll(/\s+/g, '\\s*'); // Space count can differ
            escapedSelector = escapedSelector.replaceAll(/::/g, '::?'); // ::before can be :before
            const regexp = new RegExp(`${escapedSelector}\\s*{[^}]*${shorthand}:\\s*([^;}]+)`);
            const match = sourceCSSText.match(regexp);
            if (match) {
                iterate(shorthand, match[1]);
            }
        } else if (shorthand === 'background') {
            iterate('background-color', '#ffffff');
            iterate('background-image', 'none');
        }
    }
}

export const cssURLRegex = /url\((('.*?')|(".*?")|([^\)]*?))\)/g;
export const cssImportRegex = /@import\s*(url\()?(('.+?')|(".+?")|([^\)]*?))\)? ?(screen)?;?/gi;

// First try to extract the CSS URL value. Then do some post fixes, like unescaping
// backslashes in the URL. (Chromium don't handle this natively). Remove all newlines
// beforehand, otherwise `.` will fail matching the content within the url, as it
// doesn't match any linebreaks.
export function getCSSURLValue(cssURL: string): string {
    return cssURL.trim().replace(/[\n\r\\]+/g, '').replace(/^url\((.*)\)$/, '$1').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/(?:\\(.))/g, '$1');
}

export function getCSSBaseBath(url: string): string {
    const cssURL = parseURL(url);
    return `${cssURL.origin}${cssURL.pathname.replace(/\?.*$/, '').replace(/(\/)([^\/]+)$/i, '$1')}`;
}

export function replaceCSSRelativeURLsWithAbsolute($css: string, cssBasePath: string): string {
    return $css.replace(cssURLRegex, (match) => {
        try {
            const url = getCSSURLValue(match);
            const absoluteURL = getAbsoluteURL(cssBasePath, url);
            const escapedURL = absoluteURL.replaceAll('\'', '\\\'');
            return `url('${escapedURL}')`;
        } catch (err) {
            logWarn('Not able to replace relative URL with Absolute URL, skipping');
            return match;
        }
    });
}

const fontFaceRegex = /@font-face\s*{[^}]*}/g;

export function replaceCSSFontFace($css: string): string {
    return $css.replace(fontFaceRegex, '');
}

const styleRules = new WeakSet<CSSRule>();
const importRules = new WeakSet<CSSRule>();
const mediaRules = new WeakSet<CSSRule>();
const supportsRules = new WeakSet<CSSRule>();
const layerRules = new WeakSet<CSSRule>();
const containerRules = new WeakSet<CSSRule>();

export function isStyleRule(rule: CSSRule | null): rule is CSSStyleRule {
    if (!rule) {
        return false;
    }
    if (rule.type === 1) {
        return true;
    }
    if (styleRules.has(rule)) {
        return true;
    }
    // Duck typing fallback for synthetic rule objects
    if ((rule as CSSStyleRule).selectorText) {
        styleRules.add(rule);
        return true;
    }
    return false;
}

export function isImportRule(rule: CSSRule | null): rule is CSSImportRule {
    if (!rule) {
        return false;
    }
    if (styleRules.has(rule)) {
        return false;
    }
    if (importRules.has(rule)) {
        return true;
    }
    if ((rule as CSSImportRule).href) {
        importRules.add(rule);
        return true;
    }
    return false;
}

export function isMediaRule(rule: CSSRule | null): rule is CSSMediaRule {
    if (!rule) {
        return false;
    }
    if (styleRules.has(rule)) {
        return false;
    }
    if (mediaRules.has(rule)) {
        return true;
    }
    if ((rule as CSSMediaRule).media) {
        mediaRules.add(rule);
        return true;
    }
    return false;
}

export function isSupportsRule(rule: CSSRule | null): rule is CSSSupportsRule {
    if (!rule) {
        return false;
    }
    if (styleRules.has(rule)) {
        return false;
    }
    if (supportsRules.has(rule)) {
        return true;
    }
    if (rule instanceof CSSSupportsRule) {
        supportsRules.add(rule);
        return true;
    }
    return false;
}

export function isLayerRule(rule: CSSRule | null): rule is CSSLayerBlockRule {
    if (!rule) {
        return false;
    }
    if (styleRules.has(rule)) {
        return false;
    }
    if (layerRules.has(rule)) {
        return true;
    }
    if (isLayerRuleSupported && rule instanceof CSSLayerBlockRule) {
        layerRules.add(rule);
        return true;
    }
    return false;
}

export function isContainerRule(rule: CSSRule | null): rule is CSSContainerRule {
    if (!rule) {
        return false;
    }
    if (styleRules.has(rule)) {
        return false;
    }
    if (containerRules.has(rule)) {
        return true;
    }
    if (isContainerRuleSupported && rule instanceof CSSContainerRule) {
        containerRules.add(rule);
        return true;
    }
    return false;
}

export function getRuleMediaText(rule: CSSRule): string {
    const media: string[] = [];
    let parent = rule.parentRule;
    while (parent) {
        if (isMediaRule(parent)) {
            media.unshift(parent.media.mediaText);
        }
        parent = parent.parentRule;
    }
    return media.join(' and ');
}
