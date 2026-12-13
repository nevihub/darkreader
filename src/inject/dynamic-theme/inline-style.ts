import {setInlineStyleValue} from '@plus/dynamic/inject';
import type {Theme} from '../../definitions';
import {push} from '../../utils/array';
import {isShadowDomSupported} from '../../utils/platform';
import {throttle} from '../../utils/throttle';
import {getDuration} from '../../utils/time';
import {getAbsoluteURL} from '../../utils/url';
import {iterateShadowHosts, createOptimizedTreeObserver, isReadyStateComplete, addReadyStateCompleteListener, addDOMReadyListener, isDOMReady} from '../utils/dom';
import {logWarn} from '../utils/log';

import {iterateCSSDeclarations} from './css-rules';
import {getImageDetails} from './image';
import {getModifiableCSSDeclaration} from './modify-css';
import type {CSSVariableModifier, ModifiedVarDeclaration} from './variables';
import {hasSiteCustomProperties, variablesStore} from './variables';

declare const __PLUS__: boolean;

interface Overrides {
    [cssProp: string]: {
        customProp: string;
        cssProp: string;
        dataAttr: string;
    };
}

const overrides: Overrides = {
    'background-color': {
        customProp: '--darkreader-inline-bgcolor',
        cssProp: 'background-color',
        dataAttr: 'data-darkreader-inline-bgcolor',
    },
    'background-image': {
        customProp: '--darkreader-inline-bgimage',
        cssProp: 'background-image',
        dataAttr: 'data-darkreader-inline-bgimage',
    },
    'border-color': {
        customProp: '--darkreader-inline-border',
        cssProp: 'border-color',
        dataAttr: 'data-darkreader-inline-border',
    },
    'border-bottom-color': {
        customProp: '--darkreader-inline-border-bottom',
        cssProp: 'border-bottom-color',
        dataAttr: 'data-darkreader-inline-border-bottom',
    },
    'border-left-color': {
        customProp: '--darkreader-inline-border-left',
        cssProp: 'border-left-color',
        dataAttr: 'data-darkreader-inline-border-left',
    },
    'border-right-color': {
        customProp: '--darkreader-inline-border-right',
        cssProp: 'border-right-color',
        dataAttr: 'data-darkreader-inline-border-right',
    },
    'border-top-color': {
        customProp: '--darkreader-inline-border-top',
        cssProp: 'border-top-color',
        dataAttr: 'data-darkreader-inline-border-top',
    },
    'box-shadow': {
        customProp: '--darkreader-inline-boxshadow',
        cssProp: 'box-shadow',
        dataAttr: 'data-darkreader-inline-boxshadow',
    },
    'color': {
        customProp: '--darkreader-inline-color',
        cssProp: 'color',
        dataAttr: 'data-darkreader-inline-color',
    },
    'fill': {
        customProp: '--darkreader-inline-fill',
        cssProp: 'fill',
        dataAttr: 'data-darkreader-inline-fill',
    },
    'stroke': {
        customProp: '--darkreader-inline-stroke',
        cssProp: 'stroke',
        dataAttr: 'data-darkreader-inline-stroke',
    },
    'outline-color': {
        customProp: '--darkreader-inline-outline',
        cssProp: 'outline-color',
        dataAttr: 'data-darkreader-inline-outline',
    },
    'stop-color': {
        customProp: '--darkreader-inline-stopcolor',
        cssProp: 'stop-color',
        dataAttr: 'data-darkreader-inline-stopcolor',
    },
};

const shorthandOverrides: Overrides = {
    'background': {
        customProp: '--darkreader-inline-bg',
        cssProp: 'background',
        dataAttr: 'data-darkreader-inline-bg',
    },
    'border': {
        customProp: '--darkreader-inline-border-short',
        cssProp: 'border',
        dataAttr: 'data-darkreader-inline-border-short',
    },
    'border-bottom': {
        customProp: '--darkreader-inline-border-bottom-short',
        cssProp: 'border-bottom',
        dataAttr: 'data-darkreader-inline-border-bottom-short',
    },
    'border-left': {
        customProp: '--darkreader-inline-border-left-short',
        cssProp: 'border-left',
        dataAttr: 'data-darkreader-inline-border-left-short',
    },
    'border-right': {
        customProp: '--darkreader-inline-border-right-short',
        cssProp: 'border-right',
        dataAttr: 'data-darkreader-inline-border-right-short',
    },
    'border-top': {
        customProp: '--darkreader-inline-border-top-short',
        cssProp: 'border-top',
        dataAttr: 'data-darkreader-inline-border-top-short',
    },
};

const overridesList = Object.values(overrides);
const overrideBits: Record<string, number> = {};
overridesList.forEach(({cssProp}, index) => {
    overrideBits[cssProp] = 1 << index;
});
const FILL_BIT = overrideBits['fill'];
const normalizedPropList: Record<string, string> = {};
overridesList.forEach(({cssProp, customProp}) => normalizedPropList[customProp] = cssProp);

const INLINE_STYLE_ATTRS = ['style', 'fill', 'stop-color', 'stroke', 'bgcolor', 'color', 'background'];
export const INLINE_STYLE_SELECTOR = INLINE_STYLE_ATTRS.map((attr) => `[${attr}]`).join(', ');

export function getInlineOverrideStyle(): string {
    const allOverrides = overridesList.concat(Object.values(shorthandOverrides));
    return allOverrides.map(({dataAttr, customProp, cssProp}) => {
        return [
            `[${dataAttr}] {`,
            `  ${cssProp}: var(${customProp}) !important;`,
            '}',
        ].join('\n');
    }).concat([
        '[data-darkreader-inline-invert] {',
        '    filter: invert(100%) hue-rotate(180deg);',
        '}',
    ]).join('\n');
}

function getInlineStyleElements(root: Node) {
    const results: HTMLElement[] = [];
    if (root instanceof Element && root.matches(INLINE_STYLE_SELECTOR)) {
        results.push(root as HTMLElement);
    }
    if (root instanceof Element || (isShadowDomSupported && root instanceof ShadowRoot) || root instanceof Document) {
        push(results, root.querySelectorAll(INLINE_STYLE_SELECTOR));
    }
    return results;
}

const treeObservers = new Map<Node, {disconnect(): void}>();
const attrObservers = new Map<Node, MutationObserver>();

let asyncCancelled = true;

function isAsyncCancelled() {
    return asyncCancelled;
}

export function watchForInlineStyles(
    elementStyleDidChange: (element: HTMLElement) => void,
    shadowRootDiscovered: (root: ShadowRoot) => void,
): void {
    deepWatchForInlineStyles(document, elementStyleDidChange, shadowRootDiscovered);
    iterateShadowHosts(document.documentElement, (host) => {
        deepWatchForInlineStyles(host.shadowRoot!, elementStyleDidChange, shadowRootDiscovered);
    });
}

function deepWatchForInlineStyles(
    root: Document | ShadowRoot,
    elementStyleDidChange: (element: HTMLElement) => void,
    shadowRootDiscovered: (root: ShadowRoot) => void,
): void {
    if (treeObservers.has(root)) {
        treeObservers.get(root)!.disconnect();
        attrObservers.get(root)!.disconnect();
    }

    const discoveredNodes = new WeakSet<Node>();

    function discoverNodes(node: Node) {
        getInlineStyleElements(node).forEach((el: HTMLElement) => {
            if (discoveredNodes.has(el)) {
                return;
            }
            discoveredNodes.add(el);
            elementStyleDidChange(el);
        });
        iterateShadowHosts(node, (n) => {
            if (discoveredNodes.has(n)) {
                return;
            }
            discoveredNodes.add(n);
            shadowRootDiscovered(n.shadowRoot!);
            deepWatchForInlineStyles(n.shadowRoot!, elementStyleDidChange, shadowRootDiscovered);
        });
    }

    const treeObserver = createOptimizedTreeObserver(root, {
        onMinorMutations: (_root, {additions}) => {
            if (isReadyStateComplete()) {
                additions.forEach((added) => premeasureSVGFills(added));
            }
            additions.forEach((added) => discoverNodes(added));
            variablesStore.matchVariablesAndDependents();
        },
        onHugeMutations: () => {
            if (isReadyStateComplete()) {
                premeasureSVGFills(root);
            }
            discoverNodes(root);
            variablesStore.matchVariablesAndDependents();
        },
    });
    treeObservers.set(root, treeObserver);

    let attemptCount = 0;
    let start: number | null = null;
    const ATTEMPTS_INTERVAL = getDuration({seconds: 10});
    const RETRY_TIMEOUT = getDuration({seconds: 2});
    const MAX_ATTEMPTS_COUNT = 50;
    let cache: MutationRecord[] = [];
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const handleAttributeMutations = throttle((mutations: MutationRecord[]) => {
        const handledTargets = new Set<Node>();
        mutations.forEach((m) => {
            const target = m.target as HTMLElement;
            if (handledTargets.has(target)) {
                return;
            }
            if (INLINE_STYLE_ATTRS.includes(m.attributeName!)) {
                handledTargets.add(target);
                elementStyleDidChange(target);
            }
        });
        variablesStore.matchVariablesAndDependents();
    });
    const attrObserver = new MutationObserver((mutations) => {
        if (timeoutId) {
            cache.push(...mutations);
            return;
        }
        attemptCount++;
        const now = Date.now();
        if (start == null) {
            start = now;
        } else if (attemptCount >= MAX_ATTEMPTS_COUNT) {
            if (now - start < ATTEMPTS_INTERVAL) {
                timeoutId = setTimeout(() => {
                    start = null;
                    attemptCount = 0;
                    timeoutId = null;
                    const attributeCache = cache;
                    cache = [];
                    handleAttributeMutations(attributeCache);
                }, RETRY_TIMEOUT);
                cache.push(...mutations);
                return;
            }
            start = now;
            attemptCount = 1;
        }
        handleAttributeMutations(mutations);
    });
    attrObserver.observe(root, {
        attributes: true,
        attributeFilter: INLINE_STYLE_ATTRS.concat(overridesList.map(({dataAttr}) => dataAttr)),
        subtree: true,
    });
    attrObservers.set(root, attrObserver);
}

export function stopWatchingForInlineStyles(): void {
    asyncCancelled = true;
    stopDeferredInlineStyles();
    treeObservers.forEach((o) => o.disconnect());
    attrObservers.forEach((o) => o.disconnect());
    treeObservers.clear();
    attrObservers.clear();
    inlineStringValueCache.clear();
    inlineStyleParsedCache.clear();
    pendingSVGFillMeasurements = [];
    inlineStyleCache = new WeakMap();
    appliedDataAttrsMask = new WeakMap();
    svgElementIsBgCache = new WeakMap();
    svgInversionCache = new WeakSet();
    svgAnalysisConditionCache = new WeakMap();
    resetInlineStyleLoopDetection();
}

let inlineStyleCache = new WeakMap<HTMLElement, string>();
let appliedDataAttrsMask = new WeakMap<Element, number>();
let svgInversionCache = new WeakSet<SVGSVGElement>();
let svgAnalysisConditionCache = new WeakMap<SVGSVGElement, boolean>();
const themeProps: Array<keyof Theme> = ['brightness', 'contrast', 'grayscale', 'sepia', 'mode'];

function shouldAnalyzeSVGAsImage(svg: SVGSVGElement) {
    if (svgAnalysisConditionCache.has(svg)) {
        return svgAnalysisConditionCache.get(svg);
    }
    const shouldAnalyze = Boolean(
        svg && (
            svg.getAttribute('class')?.includes('logo') ||
            svg.parentElement?.getAttribute('class')?.includes('logo')
        )
    );
    svgAnalysisConditionCache.set(svg, shouldAnalyze);
    return shouldAnalyze;
}

let prevTheme: Theme | null = null;
let themeKey = '';

function getThemeKey(theme: Theme): string {
    if (theme === prevTheme) {
        return themeKey;
    }
    themeKey = '';
    for (let i = 0; i < themeProps.length; i++) {
        const prop = themeProps[i];
        themeKey += `${prop}="${theme[prop]}" `;
    }
    prevTheme = theme;
    return themeKey;
}

function getInlineStyleCacheKey(el: HTMLElement, theme: Theme): string {
    let attrKey = '';
    for (let i = 0, len = INLINE_STYLE_ATTRS.length; i < len; i++) {
        const attr = INLINE_STYLE_ATTRS[i];
        const val = el.getAttribute(attr);
        if (val !== null) {
            attrKey += `${attr}="${val}",`;
        }
    }
    return `${attrKey} ${getThemeKey(theme)}`;
}

function shouldIgnoreInlineStyle(element: HTMLElement, selectors: string[]): boolean {
    for (let i = 0, len = selectors.length; i < len; i++) {
        const ingnoredSelector = selectors[i];
        if (element.matches(ingnoredSelector)) {
            return true;
        }
    }
    return false;
}

const SMALL_SVG_THRESHOLD = 32;
const svgNodesRoots = new WeakMap<Node, SVGSVGElement | null>();
const svgRootSizeTestResults = new WeakMap<SVGSVGElement, boolean>();
let svgElementIsBgCache = new WeakMap<SVGElement, boolean>();

const SVG_NS = 'http://www.w3.org/2000/svg';

// Pre-measures SVG roots and (for large SVGs) their [fill] descendants in a single
// read-only pass before Dark Reader mutates any styles, avoiding forced synchronous layouts.
// When `viewportOnly` is true on large pages, off-screen SVGs are skipped so they can be
// measured lazily when they approach the viewport or during idle chunks.
export function premeasureSVGFills(root: Document | Element | ShadowRoot, viewportOnly = false): void {
    if (!isReadyStateComplete()) {
        return;
    }
    let svgs: HTMLCollectionOf<Element> | NodeListOf<Element>;
    if (root instanceof Document || root instanceof Element) {
        svgs = root.getElementsByTagNameNS(SVG_NS, 'svg');
    } else {
        svgs = root.querySelectorAll('svg');
    }
    const len = svgs.length;
    if (len === 0) {
        if (root instanceof SVGSVGElement && !svgRootSizeTestResults.has(root)) {
            const bounds = root.getBoundingClientRect();
            const isSmall = bounds.width * bounds.height <= SMALL_SVG_THRESHOLD ** 2;
            svgRootSizeTestResults.set(root, isSmall);
            if (!isSmall) {
                const filled = root.querySelectorAll('[fill]');
                for (let j = 0, flen = filled.length; j < flen; j++) {
                    const el = filled[j] as SVGElement;
                    if (!(el instanceof SVGTextElement) && !svgElementIsBgCache.has(el)) {
                        const {width, height} = el.getBoundingClientRect();
                        svgElementIsBgCache.set(el, width > SMALL_SVG_THRESHOLD || height > SMALL_SVG_THRESHOLD);
                    }
                }
            }
        }
        return;
    }
    const maxY = viewportOnly ? (window.innerHeight + VIEWPORT_PRELOAD_MARGIN) : Infinity;
    const minY = viewportOnly ? -200 : -Infinity;
    for (let i = 0; i < len; i++) {
        const svg = svgs[i] as SVGSVGElement;
        let isSmall = svgRootSizeTestResults.get(svg);
        let bounds: DOMRect | null = null;
        if (isSmall === undefined) {
            bounds = svg.getBoundingClientRect();
            if (viewportOnly && (bounds.top > maxY || bounds.bottom < minY)) {
                continue;
            }
            isSmall = bounds.width * bounds.height <= SMALL_SVG_THRESHOLD ** 2;
            svgRootSizeTestResults.set(svg, isSmall);
        }
        if (!isSmall) {
            if (viewportOnly && !bounds) {
                bounds = svg.getBoundingClientRect();
                if (bounds.top > maxY || bounds.bottom < minY) {
                    continue;
                }
            }
            const filled = svg.querySelectorAll('[fill]');
            for (let j = 0, flen = filled.length; j < flen; j++) {
                const el = filled[j] as SVGElement;
                if (!(el instanceof SVGTextElement) && !svgElementIsBgCache.has(el)) {
                    const {width, height} = el.getBoundingClientRect();
                    svgElementIsBgCache.set(el, width > SMALL_SVG_THRESHOLD || height > SMALL_SVG_THRESHOLD);
                }
            }
        }
    }
}

const VIEWPORT_FIRST_THRESHOLD = 250;
const VIEWPORT_PRELOAD_MARGIN = 600;
const IDLE_CHUNK_SIZE = 150;

let deferredQueue: HTMLElement[] = [];
let deferredIdleId: number | null = null;
let deferredTimeoutId: ReturnType<typeof setTimeout> | null = null;
let deferredScrollFrameId: number | null = null;
let deferredScrollHandler: (() => void) | null = null;
let deferredApply: ((el: HTMLElement) => void) | null = null;
let precomputedVisibleInlineElements: WeakSet<Element> | null = null;

// Runs before Dark Reader injects any stylesheets (while layout is still clean)
// to measure visible SVGs and identify which inline-styled elements are near the viewport.
export function prepareViewportInlineStyles(root: Document): void {
    precomputedVisibleInlineElements = null;
    if (!isReadyStateComplete()) {
        premeasureSVGFills(root, false);
        return;
    }
    const maxY = window.innerHeight + VIEWPORT_PRELOAD_MARGIN;
    const minY = -200;
    const elements = root.querySelectorAll(INLINE_STYLE_SELECTOR);
    const len = elements.length;
    if (len <= VIEWPORT_FIRST_THRESHOLD) {
        premeasureSVGFills(root, false);
        return;
    }
    premeasureSVGFills(root, true);
    const visible = new WeakSet<Element>();
    for (let i = 0; i < len; i++) {
        const el = elements[i];
        if (el === root.documentElement || el === root.body) {
            visible.add(el);
            continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.top <= maxY && rect.bottom >= minY) {
            visible.add(el);
        }
    }
    precomputedVisibleInlineElements = visible;
}

function stopDeferredInlineStyles(): void {
    if (deferredScrollHandler) {
        window.removeEventListener('scroll', deferredScrollHandler, true);
        deferredScrollHandler = null;
    }
    if (deferredScrollFrameId !== null) {
        cancelAnimationFrame(deferredScrollFrameId);
        deferredScrollFrameId = null;
    }
    if (deferredIdleId !== null && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(deferredIdleId);
        deferredIdleId = null;
    }
    if (deferredTimeoutId !== null) {
        clearTimeout(deferredTimeoutId);
        deferredTimeoutId = null;
    }
    deferredQueue = [];
    deferredApply = null;
}

function premeasureBatchSVGs(batch: HTMLElement[]): void {
    if (!isReadyStateComplete()) {
        return;
    }
    for (let i = 0, len = batch.length; i < len; i++) {
        const el = batch[i];
        if (el instanceof SVGElement && el.hasAttribute('fill') && !(el instanceof SVGTextElement)) {
            const root = getSVGElementRoot(el);
            if (!root) {
                continue;
            }
            let isSmall = svgRootSizeTestResults.get(root);
            if (isSmall === undefined) {
                const bounds = root.getBoundingClientRect();
                isSmall = bounds.width * bounds.height <= SMALL_SVG_THRESHOLD ** 2;
                svgRootSizeTestResults.set(root, isSmall);
            }
            if (!isSmall && !svgElementIsBgCache.has(el)) {
                const {width, height} = el.getBoundingClientRect();
                svgElementIsBgCache.set(el, width > SMALL_SVG_THRESHOLD || height > SMALL_SVG_THRESHOLD);
            }
        }
    }
}

function flushVisibleDeferredOnScroll(): void {
    deferredScrollFrameId = null;
    const apply = deferredApply;
    if (!apply || deferredQueue.length === 0) {
        stopDeferredInlineStyles();
        return;
    }
    const maxY = window.innerHeight + VIEWPORT_PRELOAD_MARGIN;
    const minY = -200;
    const visibleBatch: HTMLElement[] = [];
    const remaining: HTMLElement[] = [];
    // Read phase
    for (let i = 0, len = deferredQueue.length; i < len; i++) {
        const el = deferredQueue[i];
        if (!el.isConnected) {
            continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.top <= maxY && rect.bottom >= minY) {
            visibleBatch.push(el);
        } else {
            remaining.push(el);
        }
    }
    deferredQueue = remaining;
    // Write phase
    if (visibleBatch.length > 0) {
        premeasureBatchSVGs(visibleBatch);
        for (let i = 0, len = visibleBatch.length; i < len; i++) {
            apply(visibleBatch[i]);
        }
        variablesStore.matchVariablesAndDependents();
    }
    if (deferredQueue.length === 0) {
        stopDeferredInlineStyles();
    }
}

function scheduleDeferredIdleDrain(): void {
    if (deferredQueue.length === 0 || !deferredApply) {
        stopDeferredInlineStyles();
        return;
    }
    const runChunk = (deadline?: IdleDeadline) => {
        deferredIdleId = null;
        deferredTimeoutId = null;
        const apply = deferredApply;
        if (!apply || deferredQueue.length === 0) {
            stopDeferredInlineStyles();
            return;
        }
        const batch: HTMLElement[] = [];
        while (deferredQueue.length > 0 && batch.length < IDLE_CHUNK_SIZE) {
            const el = deferredQueue.pop()!;
            if (el.isConnected) {
                batch.push(el);
            }
            if (deadline && batch.length >= 32 && deadline.timeRemaining() < 3) {
                break;
            }
        }
        if (batch.length > 0) {
            // Read SVG bounds for this chunk before mutating styles in the chunk
            premeasureBatchSVGs(batch);
            for (let i = 0, len = batch.length; i < len; i++) {
                apply(batch[i]);
            }
            variablesStore.matchVariablesAndDependents();
        }
        if (deferredQueue.length > 0) {
            scheduleDeferredIdleDrain();
        } else {
            stopDeferredInlineStyles();
        }
    };

    if (typeof requestIdleCallback === 'function') {
        deferredIdleId = requestIdleCallback(runChunk, {timeout: 250});
    } else {
        deferredTimeoutId = setTimeout(() => runChunk(), 16);
    }
}

// Themes elements near the viewport synchronously, and defers off-screen elements
// to idle background chunks + a passive scroll listener that prioritizes anything scrolled into view.
export function overrideInlineStylesViewportFirst(
    elements: HTMLElement[],
    theme: Theme,
    ignoreInlineSelectors: string[],
    ignoreImageSelectors: string[],
): void {
    stopDeferredInlineStyles();
    const len = elements.length;
    if (len <= VIEWPORT_FIRST_THRESHOLD) {
        for (let i = 0; i < len; i++) {
            overrideInlineStyle(elements[i], theme, ignoreInlineSelectors, ignoreImageSelectors);
        }
        return;
    }

    const apply = (el: HTMLElement) => overrideInlineStyle(el, theme, ignoreInlineSelectors, ignoreImageSelectors);
    const precomputed = precomputedVisibleInlineElements;
    precomputedVisibleInlineElements = null;

    // Partition visible vs off-screen (using clean-layout precomputed set when available)
    const immediate: HTMLElement[] = [];
    const deferred: HTMLElement[] = [];
    if (precomputed) {
        for (let i = 0; i < len; i++) {
            const el = elements[i];
            if (el === document.documentElement || el === document.body || precomputed.has(el)) {
                immediate.push(el);
            } else {
                deferred.push(el);
            }
        }
    } else {
        const maxY = window.innerHeight + VIEWPORT_PRELOAD_MARGIN;
        const minY = -200;
        for (let i = 0; i < len; i++) {
            const el = elements[i];
            if (el === document.documentElement || el === document.body) {
                immediate.push(el);
                continue;
            }
            const rect = el.getBoundingClientRect();
            if (rect.top <= maxY && rect.bottom >= minY) {
                immediate.push(el);
            } else {
                deferred.push(el);
            }
        }
    }

    // Write phase for visible elements
    for (let i = 0, ilen = immediate.length; i < ilen; i++) {
        apply(immediate[i]);
    }

    if (deferred.length === 0) {
        return;
    }

    deferredApply = apply;
    // Reverse so pop() processes top-to-bottom in document order
    deferredQueue = deferred.reverse();

    deferredScrollHandler = () => {
        if (deferredScrollFrameId === null) {
            deferredScrollFrameId = requestAnimationFrame(flushVisibleDeferredOnScroll);
        }
    };
    window.addEventListener('scroll', deferredScrollHandler, {passive: true, capture: true});
    scheduleDeferredIdleDrain();
}

function getSVGElementRoot(svgElement: SVGElement): SVGSVGElement | null {
    if (!svgElement) {
        return null;
    }

    if (svgNodesRoots.has(svgElement)) {
        return svgNodesRoots.get(svgElement)!;
    }

    if (svgElement instanceof SVGSVGElement) {
        return svgElement;
    }

    const parent = svgElement.parentNode as SVGElement;
    const root = getSVGElementRoot(parent!);
    svgNodesRoots.set(svgElement, root);
    return root;
}

// Returns `null` if the element is not inside an SVG root.
// Only reads layout, never writes styles.
function measureSVGFillIsBackground(element: SVGElement): boolean | null {
    const root = getSVGElementRoot(element);
    if (!root) {
        return null;
    }
    let isSVGSmall: boolean;
    if (svgRootSizeTestResults.has(root)) {
        isSVGSmall = svgRootSizeTestResults.get(root)!;
    } else {
        const svgBounds = root.getBoundingClientRect();
        isSVGSmall = svgBounds.width * svgBounds.height <= SMALL_SVG_THRESHOLD ** 2;
        svgRootSizeTestResults.set(root, isSVGSmall);
    }
    if (isSVGSmall) {
        return false;
    }
    const {width, height} = element.getBoundingClientRect();
    return width > SMALL_SVG_THRESHOLD || height > SMALL_SVG_THRESHOLD;
}

let pendingSVGFillMeasurements: Array<{element: SVGElement; apply: (isBg: boolean) => void}> = [];

function flushSVGFillMeasurements() {
    const batch = pendingSVGFillMeasurements;
    pendingSVGFillMeasurements = [];
    // Read phase: a single style/layout pass serves every measurement
    const results = batch.map(({element}) => measureSVGFillIsBackground(element));
    // Write phase
    batch.forEach(({apply}, i) => {
        const isBg = results[i];
        if (isBg != null) {
            apply(isBg);
        }
    });
}

function queueSVGFillMeasurement(element: SVGElement, apply: (isBg: boolean) => void) {
    if (pendingSVGFillMeasurements.length === 0) {
        queueMicrotask(flushSVGFillMeasurements);
    }
    pendingSVGFillMeasurements.push({element, apply});
}

const inlineStringValueCache = new Map<string, Map<string, string>>();
interface CachedInlineStyleResult {
    dataAttrs: string[];
    mask: number;
    styleSuffix: string;
}
const MAX_INLINE_STYLE_PARSED_CACHE = 4096;
const inlineStyleParsedCache = new Map<string, CachedInlineStyleResult>();

const MAX_LOOP_TEARDOWNS = 10;
const inlineStyleParents = new Map<HTMLElement, Node>();
let parentTeardownCounts = new WeakMap<Node, number>();

function trackInlineStyleTeardown(element: HTMLElement): void {
    const parent = element.parentNode;
    if (!parent) {
        return;
    }
    if (inlineStyleParents.size === 0) {
        queueMicrotask(checkForTeardown);
    }
    inlineStyleParents.set(element, parent);
}

function checkForTeardown() {
    inlineStyleParents.forEach((parent, element) => {
        if (element.isConnected || !parent.isConnected) {
            return;
        }
        const count = (parentTeardownCounts.get(parent) ?? 0) + 1;
        parentTeardownCounts.set(parent, count);
        if (count === MAX_LOOP_TEARDOWNS) {
            logWarn('Inline style change causes DOM teardown. Suspending changes for the container', parent);
        }
    });
    inlineStyleParents.clear();
}

function parentHadTeardown(element: HTMLElement): boolean {
    const parent = element.parentNode;
    if (!parent) {
        return true;
    }
    return (parentTeardownCounts.get(parent) ?? 0) >= MAX_LOOP_TEARDOWNS;
}

function resetInlineStyleLoopDetection() {
    inlineStyleParents.clear();
    parentTeardownCounts = new WeakMap();
}

export function overrideInlineStyle(element: HTMLElement, theme: Theme, ignoreInlineSelectors: string[], ignoreImageSelectors: string[]): void {
    if (parentHadTeardown(element)) {
        return;
    }

    // ProseMirror editor rebuilds entire HTML after style changes
    if (element.parentElement?.dataset.nodeViewContent) {
        return;
    }

    const isSVGElement = element instanceof SVGElement;
    const isRootOrBody = element === document.documentElement || element === document.body;

    // Read relevant attributes once instead of re-reading for cache key, processing, and cache update
    const styleAttr = element.getAttribute('style');
    const fillAttr = isSVGElement ? element.getAttribute('fill') : null;
    const stopColorAttr = isSVGElement ? element.getAttribute('stop-color') : null;
    const strokeAttr = element.getAttribute('stroke');
    const bgcolorAttr = element.getAttribute('bgcolor');
    const colorAttr = element.getAttribute('color');
    const bgAttr = isRootOrBody ? element.getAttribute('background') : null;

    const currentThemeKey = getThemeKey(theme);
    const buildCacheKey = (currentStyleAttr: string | null) => {
        let key = '';
        if (currentStyleAttr !== null) {
            key += `style="${currentStyleAttr}",`;
        }
        if (fillAttr !== null) {
            key += `fill="${fillAttr}",`;
        }
        if (stopColorAttr !== null) {
            key += `stop-color="${stopColorAttr}",`;
        }
        if (strokeAttr !== null) {
            key += `stroke="${strokeAttr}",`;
        }
        if (bgcolorAttr !== null) {
            key += `bgcolor="${bgcolorAttr}",`;
        }
        if (colorAttr !== null) {
            key += `color="${colorAttr}",`;
        }
        if (bgAttr !== null) {
            key += `background="${bgAttr}",`;
        }
        return `${key} ${currentThemeKey}`;
    };

    const prevCacheKey = inlineStyleCache.get(element);
    if (prevCacheKey !== undefined && buildCacheKey(styleAttr) === prevCacheKey) {
        return;
    }

    const prevMask = appliedDataAttrsMask.get(element) ?? 0;
    let nextMask = 0;
    let didMutateStyle = false;
    let knownFinalStyleAttr: string | null = styleAttr;
    let recordedOverrides: Array<{customProp: string; dataAttr: string; bit: number; value: string}> | null = null;

    function applyStaticOverride(customProp: string, dataAttr: string, bit: number, value: string) {
        element.style.setProperty(customProp, value);
        if ((prevMask & bit) === 0 || !element.hasAttribute(dataAttr)) {
            element.setAttribute(dataAttr, '');
        }
        didMutateStyle = true;
        knownFinalStyleAttr = null;
        nextMask |= bit;
    }

    function overrideValue(sourceAttr: string, sourceCSSProp: string, targetCSSProp: string, modifierCSSProp: string, srcVal: string, cssVal: string) {
        if (sourceAttr !== 'style' && cssVal.includes('var(')) {
            variablesStore.addVarDependantForMatching(modifierCSSProp, cssVal);
        }

        const cachedStringValue = inlineStringValueCache.get(modifierCSSProp)?.get(cssVal);
        if (cachedStringValue) {
            setStaticValue(cachedStringValue);
            return;
        }

        asyncCancelled = false;
        const mod = getModifiableCSSDeclaration(
            modifierCSSProp,
            cssVal,
            {style: element.style} as CSSStyleRule,
            variablesStore,
            ignoreImageSelectors,
            isAsyncCancelled,
            false,
            false,
        );
        if (!mod) {
            return;
        }

        function setStaticValue(value: string) {
            if (__PLUS__) {
                setInlineStyleValue(element, sourceAttr, sourceCSSProp, targetCSSProp, srcVal, value);
                return;
            }

            const {customProp, dataAttr} = overrides[targetCSSProp] ?? shorthandOverrides[targetCSSProp];
            const bit = overrideBits[targetCSSProp] ?? 0;
            applyStaticOverride(customProp, dataAttr, bit, value);
            if (recordedOverrides) {
                recordedOverrides.push({customProp, dataAttr, bit, value});
            }
        }

        function setVarDeclaration(mod: ReturnType<CSSVariableModifier>) {
            let prevDeclarations: ModifiedVarDeclaration[] = [];

            function setProps(declarations: ModifiedVarDeclaration[]) {
                prevDeclarations.forEach(({property}) => {
                    element.style.removeProperty(property);
                });
                declarations.forEach(({property, value}) => {
                    if (!(value instanceof Promise)) {
                        if (__PLUS__) {
                            setInlineStyleValue(element, sourceAttr, sourceCSSProp, property, srcVal, value);
                            return;
                        }
                        element.style.setProperty(property, value);
                    }
                });
                prevDeclarations = declarations;
            }

            setProps(mod.declarations);
            mod.onTypeChange.addListener(setProps);
        }

        function setAsyncValue(promise: Promise<string | null>, sourceValue: string) {
            promise.then((value) => {
                if (value && targetCSSProp === 'background' && value.startsWith('var(--darkreader-bg--')) {
                    setStaticValue(value);
                }
                if (value && targetCSSProp === 'background-image') {
                    if ((element === document.documentElement || element === document.body) && value === sourceValue) {
                        // Remove big bright backgrounds from root or body
                        value = 'none';
                    }
                    setStaticValue(value);
                }
                inlineStyleCache.set(element, getInlineStyleCacheKey(element, theme));
            });
        }

        const value = typeof mod.value === 'function' ? mod.value(theme) : mod.value;
        if (typeof value === 'string') {
            setStaticValue(value);
            if (!inlineStringValueCache.has(modifierCSSProp)) {
                inlineStringValueCache.set(modifierCSSProp, new Map());
            }
            inlineStringValueCache.get(modifierCSSProp)!.set(cssVal, value);
        } else if (value instanceof Promise) {
            setAsyncValue(value, cssVal);
        } else if (typeof value === 'object') {
            setVarDeclaration(value);
        }
    }

    if (ignoreInlineSelectors.length > 0) {
        if (shouldIgnoreInlineStyle(element, ignoreInlineSelectors)) {
            for (let i = 0, len = overridesList.length; i < len; i++) {
                if (prevMask === 0 || (prevMask & (1 << i))) {
                    element.removeAttribute(overridesList[i].dataAttr);
                }
            }
            appliedDataAttrsMask.set(element, 0);
            return;
        }
    }

    const svg = isSVGElement ? element.ownerSVGElement ?? (element instanceof SVGSVGElement ? element : null) : null;
    if (isSVGElement && theme.mode === 1 && svg) {
        if (svgInversionCache.has(svg)) {
            return;
        }
        if (shouldAnalyzeSVGAsImage(svg)) {
            svgInversionCache.add(svg);
            const analyzeSVGAsImage = () => {
                let svgString = svg.outerHTML;
                svgString = svgString.replaceAll('<style class="darkreader darkreader--sync" media="screen"></style>', '');
                const dataURL = `data:image/svg+xml;base64,${btoa(svgString)}`;
                getImageDetails(dataURL).then((details) => {
                    if (
                        (details.isDark && details.isTransparent) ||
                        (details.isLarge && details.isLight && !details.isTransparent)
                    ) {
                        svg.setAttribute('data-darkreader-inline-invert', '');
                    } else {
                        svg.removeAttribute('data-darkreader-inline-invert');
                    }
                });
            };
            analyzeSVGAsImage();
            if (!isDOMReady()) {
                addDOMReadyListener(analyzeSVGAsImage);
            }
            return;
        }
    }

    if (bgcolorAttr !== null) {
        let value = bgcolorAttr;
        if (value.match(/^[0-9a-f]{3}$/i) || value.match(/^[0-9a-f]{6}$/i)) {
            value = `#${value}`;
        }
        overrideValue('bgcolor', '', 'background-color', 'background-color', bgcolorAttr, value);
    }

    if (isRootOrBody && bgAttr) {
        const url = getAbsoluteURL(location.href, bgAttr);
        const value = `url("${url}")`;
        overrideValue('background', '', 'background-image', 'background-image', url, value);
    }

    // We can catch some link elements here, that are from `<link rel="mask-icon" color="#000000">`.
    // It's valid HTML code according to the specs, https://html.spec.whatwg.org/#attr-link-color
    // We don't want to touch such links, as it cause weird browser behavior (silent DOMException).
    if (colorAttr !== null && (element as HTMLLinkElement).rel !== 'mask-icon') {
        let value = colorAttr;
        if (value.match(/^[0-9a-f]{3}$/i) || value.match(/^[0-9a-f]{6}$/i)) {
            value = `#${value}`;
        } else if (value.match(/^#?[0-9a-f]{4}$/i)) {
            const hex = value.startsWith('#') ? value.substring(1) : value;
            value = `#${hex}00`;
        }
        overrideValue('color', '', 'color', 'color', colorAttr, value);
    }

    if (isSVGElement) {
        if (fillAttr !== null) {
            if (fillAttr !== 'none' && fillAttr !== 'currentColor') {
                if (!(element instanceof SVGTextElement)) {
                    const cachedRootSmall = svg ? svgRootSizeTestResults.get(svg) : undefined;
                    if (cachedRootSmall === true) {
                        overrideValue('fill', '', 'fill', 'color', fillAttr, fillAttr);
                    } else if (cachedRootSmall === false && svgElementIsBgCache.has(element)) {
                        const isBg = svgElementIsBgCache.get(element)!;
                        overrideValue('fill', '', 'fill', isBg ? 'background-color' : 'color', fillAttr, fillAttr);
                    } else {
                        // getBoundingClientRect forces a layout change. And when it happens and
                        // the DOM is not in the `complete` readystate, it will cause the layout to be drawn
                        // and it will cause a layout of unstyled content which results in white flashes.
                        // Therefore, check if the DOM is at the `complete` readystate.
                        // Measurements are batched, so that all reads happen before all writes;
                        // otherwise every SVG element would force a separate style recalculation.
                        const handleSVGElement = () => {
                            queueSVGFillMeasurement(element, (isBg) => {
                                overrideValue('fill', '', 'fill', isBg ? 'background-color' : 'color', fillAttr, fillAttr);
                                trackInlineStyleTeardown(element);
                                appliedDataAttrsMask.set(element, (appliedDataAttrsMask.get(element) ?? 0) | FILL_BIT);
                            });
                        };

                        // The fill override is applied later, so don't reset it meanwhile
                        nextMask |= (prevMask & FILL_BIT);
                        if (isReadyStateComplete()) {
                            handleSVGElement();
                        } else {
                            addReadyStateCompleteListener(handleSVGElement);
                        }
                    }
                } else {
                    overrideValue('fill', '', 'fill', 'color', fillAttr, fillAttr);
                }
            }
        }
        if (stopColorAttr !== null) {
            overrideValue('stop-color', '', 'stop-color', 'background-color', stopColorAttr, stopColorAttr);
        }
    }

    if (strokeAttr !== null) {
        const cssProp = element instanceof SVGLineElement || element instanceof SVGTextElement ? 'border-color' : 'color';
        overrideValue('stroke', '', 'stroke', cssProp, strokeAttr, strokeAttr);
    }

    if (styleAttr && element.style) {
        const isCacheableStyle = (
            !__PLUS__ &&
            !isSVGElement &&
            !didMutateStyle &&
            !styleAttr.includes('--') &&
            !styleAttr.includes('var(') &&
            !styleAttr.includes('url(') &&
            !styleAttr.includes('mask')
        );
        const styleCacheKey = isCacheableStyle ? `${styleAttr}\0${currentThemeKey}` : null;
        const cachedStyleResult = styleCacheKey ? inlineStyleParsedCache.get(styleCacheKey) : undefined;
        if (cachedStyleResult) {
            if (cachedStyleResult.styleSuffix) {
                const trimmed = styleAttr.trimEnd();
                const sep = trimmed.endsWith(';') ? ' ' : '; ';
                const updatedStyle = `${trimmed}${sep}${cachedStyleResult.styleSuffix}`;
                element.setAttribute('style', updatedStyle);
                knownFinalStyleAttr = updatedStyle;
                didMutateStyle = true;
                const attrs = cachedStyleResult.dataAttrs;
                for (let i = 0, len = attrs.length; i < len; i++) {
                    element.setAttribute(attrs[i], '');
                }
                nextMask |= cachedStyleResult.mask;
            }
        } else {
            if (styleCacheKey && inlineStyleParsedCache.size < MAX_INLINE_STYLE_PARSED_CACHE) {
                recordedOverrides = [];
            }
            iterateCSSDeclarations(element.style, (property, value) => {
                // Temporarily ignore background images due to the possible performance
                // issues and complexity of handling async requests.
                if (property === 'background-image' && value.includes('url')) {
                    if (isRootOrBody) {
                        overrideValue('style', property, property, property, value, value);
                    }
                    return;
                }
                if (overrides.hasOwnProperty(property) || (property.startsWith('--') && !normalizedPropList[property])) {
                    overrideValue('style', property, property, property, value, value);
                } else if (shorthandOverrides[property] && value.includes('var(')) {
                    overrideValue('style', property, property, property, value, value);
                } else {
                    const overriddenProp = normalizedPropList[property];
                    if (overriddenProp &&
                        (!element.style.getPropertyValue(overriddenProp) && !element.hasAttribute(overriddenProp))) {
                        if (overriddenProp === 'background-color' && bgcolorAttr !== null) {
                            return;
                        }
                        element.style.setProperty(property, '');
                        knownFinalStyleAttr = null;
                    }
                }
            });
            if (recordedOverrides && styleCacheKey) {
                const dataAttrs: string[] = [];
                let mask = 0;
                let suffix = '';
                for (let i = 0, len = recordedOverrides.length; i < len; i++) {
                    const {customProp, dataAttr, bit, value} = recordedOverrides[i];
                    if ((mask & bit) === 0) {
                        dataAttrs.push(dataAttr);
                        mask |= bit;
                    }
                    suffix += `${customProp}: ${value}; `;
                }
                inlineStyleParsedCache.set(styleCacheKey, {dataAttrs, mask, styleSuffix: suffix.trimEnd()});
                recordedOverrides = null;
            }
        }

        if (isSVGElement && element instanceof SVGTextElement && element.style.fill) {
            const value = element.style.getPropertyValue('fill');
            overrideValue('style', 'fill', 'fill', 'color', value, value);
        }

        if (hasSiteCustomProperties(styleAttr)) {
            variablesStore.addInlineStyleForMatching(element.style);
        }
    }

    if (didMutateStyle) {
        trackInlineStyleTeardown(element);
    }

    const attrsToRemove = prevMask & ~nextMask;
    if (attrsToRemove !== 0) {
        for (let i = 0, len = overridesList.length; i < len; i++) {
            if (attrsToRemove & (1 << i)) {
                element.removeAttribute(overridesList[i].dataAttr);
            }
        }
    }
    appliedDataAttrsMask.set(element, nextMask);
    const finalStyleAttr = knownFinalStyleAttr !== null ? knownFinalStyleAttr : element.getAttribute('style');
    inlineStyleCache.set(element, buildCacheKey(finalStyleAttr));
}
