import type {Theme} from '../../definitions';
import {isChromium} from '../../utils/platform';
import {createAsyncTasksQueue} from '../../utils/throttle';

import {iterateCSSRules, iterateCSSDeclarations, isMediaRule, isLayerRule, isContainerRule, isStyleRule, getCachedStyleCSSText} from './css-rules';
import {themeCacheKeys} from './modify-colors';
import type {ModifiableCSSDeclaration, ModifiableCSSRule} from './modify-css';
import {getModifiableCSSDeclaration} from './modify-css';
import {variablesStore} from './variables';
import type {CSSVariableModifier} from './variables';

function getThemeKey(theme: Theme) {
    let resultKey = '';
    themeCacheKeys.forEach((key) => {
        resultKey += `${key}:${theme[key]};`;
    });
    return resultKey;
}

const asyncQueue = createAsyncTasksQueue();

interface ModifySheetOptions {
    sourceCSSRules: CSSRuleList | CSSRule[];
    theme: Theme;
    ignoreImageAnalysis: string[];
    force: boolean;
    prepareSheet: () => CSSBuilder;
    setSheetText?: (cssText: string) => CSSBuilder | null;
    isAsyncCancelled: () => boolean;
}

interface StyleSheetModifier {
    modifySheet: (options: ModifySheetOptions) => void;
    shouldRebuildStyle: () => boolean;
}

export interface CSSBuilder {
    deleteRule(index: number): void;
    insertRule(rule: string, index?: number): number;
    cssRules: {
        readonly length: number;
        [index: number]: CSSBuilder | object;
    };
}

export function createStyleSheetModifier(): StyleSheetModifier {
    let renderId = 0;

    let cssTextCounter = 0;
    const cssTextIds = new Map<string, string>();

    function getCSSTextKey(cssText: string) {
        const existing = cssTextIds.get(cssText);
        if (existing !== undefined) {
            return existing;
        }
        let n = ++cssTextCounter;
        let key = '';
        do {
            key = String.fromCharCode(n & 0xFFFF) + key;
            n >>>= 16;
        } while (n > 0);
        cssTextIds.set(cssText, key);
        return key;
    }

    function getStyleRuleKey(rule: CSSStyleRule, ruleCSSText: string) {
        let key = getCSSTextKey(ruleCSSText);
        const parentRule = rule.parentRule;
        if (parentRule) {
            if (isMediaRule(parentRule)) {
                key = `${getCSSTextKey(parentRule.media.mediaText)}{${key}}`;
            } else if (isLayerRule(parentRule)) {
                key = `${getCSSTextKey(parentRule.name)}{${key}}`;
            } else if (isContainerRule(parentRule)) {
                const {containerName, containerQuery} = parentRule;
                key = `${getCSSTextKey(`${containerName} ${containerQuery}`)}{${key}}`;
            }
        }
        return key;
    }

    const rulesTextCache = new Set<string>();
    const rulesModCache = new Map<string, ModifiableCSSRule>();
    // Cache parsed ModifiableCSSDeclaration[] by declaration body (styleCSSText)
    // for rules without selector-dependent features (url/image filters, custom prop defs, : ;).
    const styleBodyDecsCache = new Map<string, ModifiableCSSDeclaration[]>();
    const customPropDefRegex = /(?:^|;)\s*--/;
    const varTypeChangeCleaners = new Set<() => void>();
    let prevFilterKey: string | null = null;
    let hasNonLoadedLink = false;
    let wasRebuilt = false;
    function shouldRebuildStyle() {
        return hasNonLoadedLink && !wasRebuilt;
    }

    function modifySheet(options: ModifySheetOptions) {
        const rules = options.sourceCSSRules;
        const {theme, ignoreImageAnalysis, force, prepareSheet, setSheetText, isAsyncCancelled} = options;

        let rulesChanged = (rulesModCache.size === 0);
        const notFoundCacheKeys = new Set(rulesModCache.keys());
        const themeKey = getThemeKey(theme);
        const themeChanged = (themeKey !== prevFilterKey);

        if (hasNonLoadedLink) {
            wasRebuilt = true;
        }

        const modRules: ModifiableCSSRule[] = [];
        const hasFilterVars = variablesStore.hasFilterVars();
        iterateCSSRules(rules, (rule) => {
            const cachedStyleText = getCachedStyleCSSText(rule);
            let styleCSSText: string | undefined;
            let key: string;
            if (cachedStyleText !== undefined && !rule.cssRules?.length) {
                styleCSSText = cachedStyleText;
                key = getStyleRuleKey(rule, `${rule.selectorText}{${cachedStyleText}}`);
            } else {
                const ruleCSSText = rule.cssText;
                key = getStyleRuleKey(rule, ruleCSSText);
                if (!rule.cssRules?.length) {
                    const openBrace = ruleCSSText.indexOf('{');
                    if (openBrace !== -1 && ruleCSSText.indexOf('{', openBrace + 1) === -1) {
                        const closeBrace = ruleCSSText.lastIndexOf('}');
                        if (closeBrace > openBrace) {
                            styleCSSText = ruleCSSText.slice(openBrace + 1, closeBrace).trim();
                        }
                    }
                }
            }
            let textDiffersFromPrev = false;

            notFoundCacheKeys.delete(key);
            if (!rulesTextCache.has(key)) {
                rulesTextCache.add(key);
                textDiffersFromPrev = true;
            }

            if (textDiffersFromPrev) {
                rulesChanged = true;
            } else {
                modRules.push(rulesModCache.get(key)!);
                return;
            }

            // A very specific case to skip. This causes a lot of calls to `getModifiableCSSDeclaration`
            // and currently contributes nothing in real-world case.
            // TODO: Allow `setRule` to throw a exception when we're modifying SVGs namespace styles.
            if ((styleCSSText === undefined || styleCSSText.includes('revert')) && rule.style.all === 'revert') {
                return;
            }

            const canCacheByStyleBody = (
                styleCSSText !== undefined &&
                !hasFilterVars &&
                !customPropDefRegex.test(styleCSSText) &&
                !styleCSSText.includes('url(') &&
                !styleCSSText.includes(': ;') &&
                !styleCSSText.includes('mask') &&
                !styleCSSText.includes('revert')
            );
            let modDecs: ModifiableCSSDeclaration[];
            const cachedBodyDecs = canCacheByStyleBody ? styleBodyDecsCache.get(styleCSSText!) : undefined;
            if (cachedBodyDecs !== undefined) {
                modDecs = cachedBodyDecs;
            } else {
                const hasImportant = styleCSSText === undefined ? true : styleCSSText.includes('!important');
                const hasMask = styleCSSText === undefined ? true : styleCSSText.includes('mask');
                modDecs = [];
                rule.style && iterateCSSDeclarations(rule.style, (property, value) => {
                    const mod = getModifiableCSSDeclaration(property, value, rule, variablesStore, ignoreImageAnalysis, isAsyncCancelled, hasImportant, hasMask);
                    if (mod) {
                        modDecs.push(mod);
                    }
                }, undefined, styleCSSText);
                if (canCacheByStyleBody && styleBodyDecsCache.size < 4096) {
                    styleBodyDecsCache.set(styleCSSText!, modDecs);
                }
            }

            let modRule: ModifiableCSSRule | null = null;
            if (modDecs.length > 0) {
                const parentRule = rule.parentRule!;
                modRule = {selector: rule.selectorText, declarations: modDecs, parentRule};
                modRules.push(modRule);
            }
            rulesModCache.set(key, modRule!);
        }, () => {
            hasNonLoadedLink = true;
        });

        notFoundCacheKeys.forEach((key) => {
            rulesTextCache.delete(key);
            rulesModCache.delete(key);
        });
        prevFilterKey = themeKey;

        if (!force && !rulesChanged && !themeChanged) {
            return;
        }

        renderId++;

        interface ReadyGroup {
            isGroup: true;
            rule: CSSRule | null;
            rules: Array<ReadyGroup | ReadyStyleRule>;
        }

        interface ReadyStyleRule {
            isGroup: false;
            selector: string;
            declarations: ReadyDeclaration[];
            prebuiltBody?: string;
        }

        interface ReadyDeclaration {
            property: string;
            value: string | Array<{property: string; value: string}> | null;
            important: boolean;
            sourceValue: string;
            asyncKey?: number;
            varKey?: number;
        }

        function formatRuleText(rule: ReadyStyleRule): string {
            const {selector, declarations} = rule;

            let selectorText = selector;
            // Empty :is() and :where() selectors or
            // selectors like :is(:where(:-unknown))
            // break Chrome 119 when calling deleteRule()
            const emptyIsWhereSelector = isChromium && selector.startsWith(':is(') && (
                selector.includes(':is()') ||
                selector.includes(':where()') ||
                (selector.includes(':where(') && selector.includes(':-moz'))
            );
            const viewTransitionSelector = selector.includes('::view-transition-');
            if (emptyIsWhereSelector || viewTransitionSelector) {
                selectorText = '.darkreader-unsupported-selector';
            }
            // ::picker(select) becomes ::picker,
            // but cannot be parsed later (Chrome bug)
            if (isChromium && selectorText.endsWith('::picker')) {
                selectorText = selectorText.replaceAll('::picker', '::picker(select)');
            }

            if (rule.prebuiltBody !== undefined) {
                return `${selectorText} {${rule.prebuiltBody}}`;
            }

            let ruleText = `${selectorText} {`;
            for (const dec of declarations) {
                const {property, value, important} = dec;
                if (value) {
                    ruleText += ` ${property}: ${value}${important ? ' !important' : ''};`;
                }
            }
            ruleText += ' }';
            return ruleText;
        }

        function setRule(target: CSSBuilder, index: number, rule: ReadyStyleRule) {
            target.insertRule(formatRuleText(rule), index);
        }

        interface RuleInfo {
            rule: ReadyStyleRule;
            target: CSSBuilder;
            index: number;
        }

        const asyncDeclarations = new Map<number, RuleInfo>();
        const varDeclarations = new Map<number, RuleInfo>();
        let asyncDeclarationCounter = 0;
        let varDeclarationCounter = 0;

        const rootReadyGroup: ReadyGroup = {rule: null, rules: [], isGroup: true};
        const groupRefs = new WeakMap<CSSRule, ReadyGroup>();

        function getGroup(rule: CSSRule): ReadyGroup {
            if (rule == null) {
                return rootReadyGroup;
            }

            if (groupRefs.has(rule)) {
                return groupRefs.get(rule)!;
            }

            const group: ReadyGroup = {rule, rules: [], isGroup: true};
            groupRefs.set(rule, group);

            const parentGroup = getGroup(rule.parentRule!);
            parentGroup.rules.push(group);

            return group;
        }

        varTypeChangeCleaners.forEach((clear) => clear());
        varTypeChangeCleaners.clear();

        const evaluatedBodyCache = new Map<ModifiableCSSDeclaration[], string>();

        for (let ri = 0, rlen = modRules.length; ri < rlen; ri++) {
            const modRule = modRules[ri];
            if (!modRule) {
                continue;
            }
            const {selector, declarations, parentRule} = modRule;
            const group = getGroup(parentRule);

            const cachedBody = evaluatedBodyCache.get(declarations);
            if (cachedBody !== undefined) {
                group.rules.push({selector, declarations: [], prebuiltBody: cachedBody, isGroup: false});
                continue;
            }

            const readyStyleRule: ReadyStyleRule = {selector, declarations: [], isGroup: false};
            const readyDeclarations = readyStyleRule.declarations;
            group.rules.push(readyStyleRule);

            let hasDynamicDec = false;

            function handleAsyncDeclaration(property: string, modified: Promise<string | null>, important: boolean, sourceValue: string) {
                hasDynamicDec = true;
                const asyncKey = ++asyncDeclarationCounter;
                const asyncDeclaration: ReadyDeclaration = {property, value: null, important, asyncKey, sourceValue};
                readyDeclarations.push(asyncDeclaration);
                const currentRenderId = renderId;
                modified.then((asyncValue) => {
                    if (!asyncValue || isAsyncCancelled() || currentRenderId !== renderId) {
                        return;
                    }
                    asyncDeclaration.value = asyncValue;
                    asyncQueue.add(() => {
                        if (isAsyncCancelled() || currentRenderId !== renderId) {
                            return;
                        }
                        rebuildAsyncRule(asyncKey);
                    });
                });
            }

            function handleVarDeclarations(property: string, modified: ReturnType<CSSVariableModifier>, important: boolean, sourceValue: string) {
                hasDynamicDec = true;
                const {declarations: varDecs, onTypeChange} = modified;
                const varKey = ++varDeclarationCounter;
                const currentRenderId = renderId;
                const initialIndex = readyDeclarations.length;
                let oldDecs: ReadyDeclaration[] = [];
                if (varDecs.length === 0) {
                    const tempDec = {property: `--darkreader-placeholder-${varKey}`, value: 'none', important: false, sourceValue, varKey};
                    readyDeclarations.push(tempDec);
                    oldDecs = [tempDec];
                }
                varDecs.forEach((mod) => {
                    if (mod.value instanceof Promise) {
                        handleAsyncDeclaration(mod.property, mod.value, important, sourceValue);
                    } else {
                        const readyDec = {property: mod.property, value: mod.value, important, sourceValue, varKey};
                        readyDeclarations.push(readyDec);
                        oldDecs.push(readyDec);
                    }
                });
                onTypeChange.addListener((newDecs) => {
                    if (isAsyncCancelled() || currentRenderId !== renderId) {
                        return;
                    }
                    const readyVarDecs = newDecs.map((mod) => {
                        return {property: mod.property, value: mod.value as string, important, sourceValue, varKey};
                    });
                    // TODO: Don't search for index, store some way or use Linked List.
                    const index = readyDeclarations.indexOf(oldDecs[0], initialIndex);
                    readyDeclarations.splice(index, oldDecs.length, ...readyVarDecs);
                    oldDecs = readyVarDecs;
                    rebuildVarRule(varKey);
                });
                varTypeChangeCleaners.add(() => onTypeChange.removeListeners());
            }

            for (let di = 0, dlen = declarations.length; di < dlen; di++) {
                const {property, value, important, sourceValue} = declarations[di];
                if (typeof value === 'function') {
                    const modified = value(theme);
                    if (modified instanceof Promise) {
                        handleAsyncDeclaration(property, modified, important, sourceValue);
                    } else if (property.startsWith('--')) {
                        handleVarDeclarations(property, modified as any, important, sourceValue);
                    } else {
                        readyDeclarations.push({property, value: modified as string, important, sourceValue});
                    }
                } else {
                    readyDeclarations.push({property, value, important, sourceValue});
                }
            }

            if (!hasDynamicDec) {
                let body = '';
                for (let di = 0, dlen = readyDeclarations.length; di < dlen; di++) {
                    const {property, value, important} = readyDeclarations[di];
                    if (value) {
                        body += ` ${property}: ${value}${important ? ' !important' : ''};`;
                    }
                }
                body += ' ';
                readyStyleRule.prebuiltBody = body;
                evaluatedBodyCache.set(declarations, body);
            }
        }

        function serializeGroup(group: ReadyGroup, parts: string[]): boolean {
            for (let i = 0, len = group.rules.length; i < len; i++) {
                const r = group.rules[i];
                if (r.isGroup) {
                    const {rule} = r;
                    let header: string | null = null;
                    if (isStyleRule(rule)) {
                        header = rule.selectorText;
                    } else if (isMediaRule(rule)) {
                        header = `@media ${rule.media.mediaText}`;
                    } else if (isLayerRule(rule)) {
                        header = `@layer ${rule.name}`;
                    } else if (isContainerRule(rule)) {
                        const {containerName, containerQuery} = rule;
                        const query = containerName ? `${containerName} ${containerQuery}` : containerQuery;
                        header = `@container ${query}`;
                    }
                    if (header != null) {
                        parts.push(`${header} {`);
                        if (!serializeGroup(r, parts)) {
                            return false;
                        }
                        parts.push('}');
                    } else if (!serializeGroup(r, parts)) {
                        return false;
                    }
                } else {
                    parts.push(formatRuleText(r as ReadyStyleRule));
                }
            }
            return true;
        }

        function bindDynamicDeclarations(group: ReadyGroup, target: CSSBuilder): boolean {
            if (target.cssRules.length !== group.rules.length) {
                return false;
            }
            for (let i = 0, len = group.rules.length; i < len; i++) {
                const r = group.rules[i];
                if (r.isGroup) {
                    if (r.rule && (isStyleRule(r.rule) || isMediaRule(r.rule) || isLayerRule(r.rule) || isContainerRule(r.rule))) {
                        const childTarget = target.cssRules[i] as CSSBuilder;
                        if (!childTarget || !childTarget.cssRules || !bindDynamicDeclarations(r, childTarget)) {
                            return false;
                        }
                    } else if (!bindDynamicDeclarations(r, target)) {
                        return false;
                    }
                } else {
                    const rule = r as ReadyStyleRule;
                    for (let j = 0, dlen = rule.declarations.length; j < dlen; j++) {
                        const {asyncKey, varKey} = rule.declarations[j];
                        if (asyncKey != null) {
                            asyncDeclarations.set(asyncKey, {rule, target, index: i});
                        }
                        if (varKey != null) {
                            varDeclarations.set(varKey, {rule, target, index: i});
                        }
                    }
                }
            }
            return true;
        }

        function buildStyleSheet() {
            if (setSheetText && rootReadyGroup.rules.length > 0) {
                const parts: string[] = [];
                if (serializeGroup(rootReadyGroup, parts)) {
                    const bulkSheet = setSheetText(parts.join('\n'));
                    if (bulkSheet) {
                        if (asyncDeclarationCounter === 0 && varDeclarationCounter === 0) {
                            return;
                        }
                        if (bindDynamicDeclarations(rootReadyGroup, bulkSheet)) {
                            return;
                        }
                        asyncDeclarations.clear();
                        varDeclarations.clear();
                    }
                }
            }

            const sheet = prepareSheet();

            function createTarget(group: ReadyGroup, parent: CSSBuilder): CSSBuilder {
                const {rule} = group;
                if (isStyleRule(rule)) {
                    const {selectorText} = rule;
                    const index = parent.cssRules.length;
                    parent.insertRule(`${selectorText} {}`, index);
                    return parent.cssRules[index] as CSSBuilder;
                }
                if (isMediaRule(rule)) {
                    const {media} = rule;
                    const index = parent.cssRules.length;
                    parent.insertRule(`@media ${media.mediaText} {}`, index);
                    return parent.cssRules[index] as CSSBuilder;
                }
                if (isLayerRule(rule)) {
                    const {name} = rule;
                    const index = parent.cssRules.length;
                    parent.insertRule(`@layer ${name} {}`, index);
                    return parent.cssRules[index] as CSSBuilder;
                }
                if (isContainerRule(rule)) {
                    const {containerName, containerQuery} = rule;
                    const index = parent.cssRules.length;
                    const query = containerName ? `${containerName} ${containerQuery}` : containerQuery;
                    parent.insertRule(`@container ${query} {}`, index);
                    return parent.cssRules[index] as CSSBuilder;
                }
                return parent;
            }

            function iterateReadyRules(
                group: ReadyGroup,
                target: CSSBuilder,
                styleIterator: (s: ReadyStyleRule, t: CSSBuilder) => void,
            ) {
                group.rules.forEach((r) => {
                    if (r.isGroup) {
                        const t = createTarget(r, target);
                        iterateReadyRules(r, t, styleIterator);
                    } else {
                        styleIterator(r as ReadyStyleRule, target);
                    }
                });
            }

            iterateReadyRules(rootReadyGroup, sheet, (rule, target) => {
                const index = target.cssRules.length;
                rule.declarations.forEach(({asyncKey, varKey}) => {
                    if (asyncKey != null) {
                        asyncDeclarations.set(asyncKey, {rule, target, index});
                    }
                    if (varKey != null) {
                        varDeclarations.set(varKey, {rule, target, index});
                    }
                });
                setRule(target, index, rule);
            });
        }

        function rebuildAsyncRule(key: number) {
            const {rule, target, index} = asyncDeclarations.get(key)!;
            target.deleteRule(index);
            setRule(target, index, rule);
            asyncDeclarations.delete(key);
        }

        function rebuildVarRule(key: number) {
            const {rule, target, index} = varDeclarations.get(key)!;
            target.deleteRule(index);
            setRule(target, index, rule);
        }

        buildStyleSheet();
    }

    return {modifySheet, shouldRebuildStyle};
}
