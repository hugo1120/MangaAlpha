/*
 * Copyright (C) fake-komga-115 contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { useEffect, useRef, useState } from 'react';
import { requestManager, type ImageRequest } from '@/lib/requests/RequestManager.ts';
import { ReadingMode, ReaderPageScaleMode } from '@/features/reader/Reader.types.ts';
import { KomgaHostBridge } from '@/host/KomgaHostBridge.ts';
import { useReaderPageURL } from '@/host/StreamingLoadStatus.tsx';
import {
    getMangaFilterSignature,
    hasActiveAdvancedFilter,
    type ReaderCustomFilterLike,
} from '@/host/ReaderFilterTypes.ts';
import {
    WebGLFilterRenderer,
    type FilterRendererKind,
} from '@/host/WebGLFilterRenderer.ts';

const FILTER_CACHE_LIMIT = 120;
const FILTER_BAKE_DEBOUNCE_MS = 75;
const MAX_TARGET_DIMENSION = 8192;
const MAX_TARGET_PIXELS = 32_000_000;

export interface TargetFilterSizeOptions {
    /** When anti-moire is off the page should keep its original pixel size. */
    antiMoireEnabled?: boolean;
    /** Avoid upscaling beyond the source resolution. */
    dotKeep?: boolean;
    maxDimension?: number;
}

export interface TargetFilterSizeResult {
    width: number;
    height: number;
    cssWidth: number;
    cssHeight: number;
    devicePixelRatio: number;
}

interface FilterCacheEntry {
    key: string;
    url: string;
    width: number;
    height: number;
    renderer: FilterRendererKind;
}

interface BakeConsumer {
    aborted: boolean;
    priority: number;
    reject: (reason: unknown) => void;
}

interface InflightBake {
    key: string;
    controller: AbortController;
    consumers: Set<BakeConsumer>;
    imageRequest?: ImageRequest;
    priority: number;
    cancelled: boolean;
    promise: Promise<FilterCacheEntry>;
}

const filterCache = new Map<string, FilterCacheEntry>();
const inflightBakes = new Map<string, InflightBake>();

function abortError(reason?: unknown): Error {
    if (reason instanceof Error) return reason;
    return new DOMException('Reader image filter aborted', 'AbortError');
}

function isAbortError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function roundTo8(value: number): number {
    return Math.max(8, Math.round(value / 8) * 8);
}

function normalizeScaleMode(pageScaleMode: ReaderPageScaleMode | number | string | undefined): number {
    if (typeof pageScaleMode === 'number') return pageScaleMode;
    switch (pageScaleMode) {
        case 'HEIGHT':
            return ReaderPageScaleMode.HEIGHT;
        case 'SCREEN':
            return ReaderPageScaleMode.SCREEN;
        case 'ORIGINAL':
            return ReaderPageScaleMode.ORIGINAL;
        default:
            return ReaderPageScaleMode.WIDTH;
    }
}

function normalizeReadingMode(readingMode: ReadingMode | number | string | undefined): number {
    if (typeof readingMode === 'number') return readingMode;
    switch (readingMode) {
        case 'DOUBLE_PAGE':
            return ReadingMode.DOUBLE_PAGE;
        case 'CONTINUOUS_VERTICAL':
            return ReadingMode.CONTINUOUS_VERTICAL;
        case 'CONTINUOUS_HORIZONTAL':
            return ReadingMode.CONTINUOUS_HORIZONTAL;
        case 'WEBTOON':
            return ReadingMode.WEBTOON;
        default:
            return ReadingMode.SINGLE_PAGE;
    }
}

/**
 * Computes the pixel size of the baked page. The page is sized exactly like
 * the CSS placeholder (reader width, double page slot, nav bar and safe area
 * insets) and then multiplied by a capped device pixel ratio.
 */
export function computeTargetFilterSize(
    origWidth: number,
    origHeight: number,
    pageScaleMode: ReaderPageScaleMode | number | string | undefined,
    readingMode: ReadingMode | number | string | undefined,
    doublePage: boolean,
    readerWidth: { value: number; enabled: boolean } | number | undefined,
    shouldStretchPage: boolean,
    readerNavBarWidth: number,
    safeAreaInset: number,
    viewport: { width: number; height: number },
    devicePixelRatio: number,
    options: TargetFilterSizeOptions = {},
): TargetFilterSizeResult {
    const sourceWidth = Math.max(1, Math.round(origWidth || 1));
    const sourceHeight = Math.max(1, Math.round(origHeight || 1));
    const dpr = clamp(Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1, 1, 2.5);

    if (options.antiMoireEnabled === false) {
        return {
            width: sourceWidth,
            height: sourceHeight,
            cssWidth: sourceWidth,
            cssHeight: sourceHeight,
            devicePixelRatio: dpr,
        };
    }

    const safeArea = Math.max(0, safeAreaInset || 0);
    const navBar = Math.max(0, readerNavBarWidth || 0);
    const viewportWidth = Math.max(1, viewport?.width || sourceWidth);
    const viewportHeight = Math.max(1, viewport?.height || sourceHeight);
    const availableWidth = Math.max(1, viewportWidth - navBar - safeArea * 2);
    const availableHeight = Math.max(1, viewportHeight - safeArea * 2);

    const widthSetting =
        typeof readerWidth === 'number'
            ? { value: readerWidth, enabled: true }
            : readerWidth ?? { value: 100, enabled: false };
    const widthFraction = clamp(
        shouldStretchPage ? 1 : widthSetting.enabled ? widthSetting.value / 100 : 1,
        0.1,
        1,
    );

    const scaleMode = normalizeScaleMode(pageScaleMode);
    const mode = normalizeReadingMode(readingMode);
    const isVertical = mode === ReadingMode.CONTINUOUS_VERTICAL || mode === ReadingMode.WEBTOON;
    const aspectRatio = sourceWidth / sourceHeight;
    const slotWidth = doublePage && !isVertical ? availableWidth / 2 : availableWidth;

    let cssWidth = slotWidth * widthFraction;
    let cssHeight = cssWidth / aspectRatio;

    if (isVertical) {
        cssHeight = cssWidth / aspectRatio;
    } else if (scaleMode === ReaderPageScaleMode.ORIGINAL) {
        cssWidth = sourceWidth / dpr;
        cssHeight = sourceHeight / dpr;
    } else if (scaleMode === ReaderPageScaleMode.HEIGHT) {
        cssHeight = availableHeight;
        cssWidth = cssHeight * aspectRatio;
        if (cssWidth > slotWidth) {
            const scale = slotWidth / cssWidth;
            cssWidth *= scale;
            cssHeight *= scale;
        }
    } else if (scaleMode === ReaderPageScaleMode.SCREEN) {
        const scale = Math.min(slotWidth / cssWidth, availableHeight / cssHeight, 1);
        cssWidth *= scale;
        cssHeight *= scale;
    }

    let targetWidth = cssWidth * dpr;
    let targetHeight = cssHeight * dpr;

    if (scaleMode === ReaderPageScaleMode.ORIGINAL && !isVertical) {
        targetWidth = sourceWidth;
        targetHeight = sourceHeight;
    }

    const maxDimension = Math.max(512, options.maxDimension ?? MAX_TARGET_DIMENSION);
    if (targetWidth > maxDimension || targetHeight > maxDimension) {
        const scale = Math.min(maxDimension / targetWidth, maxDimension / targetHeight);
        targetWidth *= scale;
        targetHeight *= scale;
    }
    const pixelScale = Math.min(1, Math.sqrt(MAX_TARGET_PIXELS / (targetWidth * targetHeight)));
    if (pixelScale < 1) {
        targetWidth *= pixelScale;
        targetHeight *= pixelScale;
    }

    if (options.dotKeep) {
        const scale = Math.min(1, sourceWidth / targetWidth, sourceHeight / targetHeight);
        targetWidth *= scale;
        targetHeight *= scale;
    }

    return {
        width: roundTo8(targetWidth),
        height: roundTo8(targetHeight),
        cssWidth,
        cssHeight,
        devicePixelRatio: dpr,
    };
}

export function buildFilterCacheKey(
    inputSrc: string,
    filterSignature: string,
    targetWidth: number,
    targetHeight: number,
): string {
    return `${inputSrc}|${filterSignature}|${Math.round(targetWidth)}x${Math.round(targetHeight)}`;
}

function peekFilterCache(key: string): FilterCacheEntry | undefined {
    return filterCache.get(key);
}

function touchFilterCache(key: string): FilterCacheEntry | undefined {
    const entry = filterCache.get(key);
    if (!entry) return undefined;
    filterCache.delete(key);
    filterCache.set(key, entry);
    return entry;
}

function putFilterCache(entry: FilterCacheEntry): void {
    const previous = filterCache.get(entry.key);
    if (previous && previous.url !== entry.url) {
        URL.revokeObjectURL(previous.url);
    }
    filterCache.delete(entry.key);
    filterCache.set(entry.key, entry);
    while (filterCache.size > FILTER_CACHE_LIMIT) {
        const oldestKey = filterCache.keys().next().value as string | undefined;
        if (oldestKey === undefined) break;
        const oldest = filterCache.get(oldestKey);
        filterCache.delete(oldestKey);
        if (oldest) URL.revokeObjectURL(oldest.url);
    }
}

/** Low-bandwidth mode changes the page URL, so every baked page is stale. */
export function clearReaderImageFilterCache(): void {
    for (const entry of filterCache.values()) {
        URL.revokeObjectURL(entry.url);
    }
    filterCache.clear();
    for (const bake of inflightBakes.values()) {
        bake.cancelled = true;
        bake.controller.abort(abortError('Low bandwidth changed'));
        try {
            bake.imageRequest?.abortRequest(abortError('Low bandwidth changed'));
        } catch {
            // Ignore abort races.
        }
    }
    inflightBakes.clear();
}

let lowBandwidthUnsubscribe: (() => void) | undefined;

export function ensureReaderImageFilterService(): void {
    if (lowBandwidthUnsubscribe) return;
    lowBandwidthUnsubscribe = KomgaHostBridge.subscribeLowBandwidthInvalidation(() => {
        clearReaderImageFilterCache();
    });
}

function loadImageElement(src: string, signal: AbortSignal): Promise<HTMLImageElement> {
    return new Promise<HTMLImageElement>((resolve, reject) => {
        if (signal.aborted) {
            reject(abortError(signal.reason));
            return;
        }
        const image = new Image();
        image.decoding = 'async';
        if (!src.startsWith('blob:') && !src.startsWith('data:')) {
            image.crossOrigin = 'anonymous';
        }
        const cleanup = () => {
            image.onload = null;
            image.onerror = null;
            signal.removeEventListener('abort', handleAbort);
        };
        const handleAbort = () => {
            cleanup();
            image.src = '';
            reject(abortError(signal.reason));
        };
        image.onload = () => {
            cleanup();
            resolve(image);
        };
        image.onerror = () => {
            cleanup();
            reject(new Error('Failed to decode reader filter source image'));
        };
        signal.addEventListener('abort', handleAbort, { once: true });
        image.src = src;
    });
}

async function bakeToEntry(
    bake: InflightBake,
    inputSrc: string,
    customFilter: ReaderCustomFilterLike,
    targetWidth: number,
    targetHeight: number,
): Promise<FilterCacheEntry> {
    const mangaFilter = customFilter.mangaFilter;
    if (!mangaFilter) throw new Error('Missing manga filter configuration');
    const localSource = inputSrc.startsWith('blob:') || inputSrc.startsWith('data:');
    let imageRequest: ImageRequest | undefined;
    let resolvedSrc = inputSrc;

    try {
        if (!localSource) {
            imageRequest = await requestManager.requestImage(inputSrc, {
                priority: bake.priority,
                shouldDecode: true,
            });
            bake.imageRequest = imageRequest;
            if (bake.cancelled || bake.controller.signal.aborted) {
                imageRequest.abortRequest(abortError(bake.controller.signal.reason));
                throw abortError(bake.controller.signal.reason);
            }
            resolvedSrc = await imageRequest.response;
        }

        if (bake.cancelled) throw abortError(bake.controller.signal.reason);
        const image = await loadImageElement(resolvedSrc, bake.controller.signal);
        const sourceWidth = image.naturalWidth || image.width || targetWidth;
        const sourceHeight = image.naturalHeight || image.height || targetHeight;
        const result = await WebGLFilterRenderer.render({
            source: image,
            sourceWidth,
            sourceHeight,
            targetWidth,
            targetHeight,
            mangaFilter,
            customFilter,
            priority: bake.priority,
            signal: bake.controller.signal,
        });
        if (bake.cancelled) throw abortError(bake.controller.signal.reason);
        const bakedUrl = URL.createObjectURL(result.blob);
        try {
            const decoded = await loadImageElement(bakedUrl, bake.controller.signal);
            await decoded.decode?.().catch(() => {});
        } catch (error) {
            if (bake.cancelled || isAbortError(error)) {
                URL.revokeObjectURL(bakedUrl);
                throw error;
            }
            // Ignore pre-decode quirks on fallback renderers; the image element still displays the blob URL.
        }
        return {
            key: bake.key,
            url: bakedUrl,
            width: targetWidth,
            height: targetHeight,
            renderer: result.renderer,
        };
    } finally {
        imageRequest?.cleanup();
    }
}

function createInflightBake(
    key: string,
    inputSrc: string,
    customFilter: ReaderCustomFilterLike,
    targetWidth: number,
    targetHeight: number,
    priority: number,
): InflightBake {
    const controller = new AbortController();
    const bake: InflightBake = {
        key,
        controller,
        consumers: new Set(),
        priority,
        cancelled: false,
        promise: Promise.resolve() as unknown as Promise<FilterCacheEntry>,
    };
    inflightBakes.set(key, bake);
    bake.promise = (async () => {
        try {
            const entry = await bakeToEntry(bake, inputSrc, customFilter, targetWidth, targetHeight);
            if (!bake.cancelled) putFilterCache(entry);
            return entry;
        } finally {
            if (inflightBakes.get(key) === bake) {
                inflightBakes.delete(key);
            }
        }
    })();
    bake.promise.catch(() => {});
    return bake;
}

function joinInflightBake(
    bake: InflightBake,
    signal: AbortSignal,
    priority: number,
): Promise<FilterCacheEntry> {
    if (priority > bake.priority) {
        bake.priority = priority;
        const request = bake.imageRequest as unknown as { updatePriority?: (value: number) => void } | undefined;
        request?.updatePriority?.(priority);
    }
    return new Promise<FilterCacheEntry>((resolve, reject) => {
        if (signal.aborted) {
            reject(abortError(signal.reason));
            return;
        }
        const consumer: BakeConsumer = { aborted: false, priority, reject };
        const cleanup = () => {
            signal.removeEventListener('abort', handleAbort);
        };
        const handleAbort = () => {
            if (consumer.aborted) return;
            consumer.aborted = true;
            bake.consumers.delete(consumer);
            cleanup();
            reject(abortError(signal.reason));
            if (bake.consumers.size === 0) {
                bake.cancelled = true;
                bake.controller.abort(abortError(signal.reason));
                try {
                    bake.imageRequest?.abortRequest(abortError(signal.reason));
                } catch {
                    // Ignore abort races.
                }
                if (inflightBakes.get(bake.key) === bake) {
                    inflightBakes.delete(bake.key);
                }
            }
        };
        bake.consumers.add(consumer);
        signal.addEventListener('abort', handleAbort, { once: true });
        bake.promise.then(
            (entry) => {
                if (consumer.aborted) return;
                cleanup();
                bake.consumers.delete(consumer);
                resolve(entry);
            },
            (error) => {
                if (consumer.aborted) return;
                cleanup();
                bake.consumers.delete(consumer);
                reject(error);
            },
        );
    });
}

function requestFilterBake(
    key: string,
    inputSrc: string,
    customFilter: ReaderCustomFilterLike,
    targetWidth: number,
    targetHeight: number,
    priority: number,
    signal: AbortSignal,
): Promise<FilterCacheEntry> {
    const existing = inflightBakes.get(key);
    if (existing) return joinInflightBake(existing, signal, priority);
    const bake = createInflightBake(key, inputSrc, customFilter, targetWidth, targetHeight, priority);
    return joinInflightBake(bake, signal, priority);
}

function updateInflightPriority(key: string, priority: number): void {
    const bake = inflightBakes.get(key);
    if (!bake || priority <= bake.priority) return;
    bake.priority = priority;
    const request = bake.imageRequest as unknown as { updatePriority?: (value: number) => void } | undefined;
    request?.updatePriority?.(priority);
}

export interface UseReaderImageFilterOptions {
    src: string;
    customFilter: ReaderCustomFilterLike;
    targetWidth: number;
    targetHeight: number;
    enabled: boolean;
    priority?: number;
    autoCropPending?: boolean;
}

export interface UseReaderImageFilterResult {
    src: string;
    bakedSrc?: string;
    advancedActive: boolean;
    pending: boolean;
    renderer: FilterRendererKind | null;
}

/**
 * React glue used by ReaderPage. The returned `src` is either the previous
 * baked blob URL for the same page or the original resolved page URL while a
 * new bake is in flight, so switching a slider never flashes an empty page.
 */
export function useReaderImageFilter(options: UseReaderImageFilterOptions): UseReaderImageFilterResult {
    ensureReaderImageFilterService();
    const resolvedSrc = useReaderPageURL(options.src);
    const mangaFilter = options.customFilter?.mangaFilter;
    const signature = getMangaFilterSignature(options.customFilter);
    const targetWidth = Math.max(1, Math.round(options.targetWidth || 0));
    const targetHeight = Math.max(1, Math.round(options.targetHeight || 0));
    const priority = Number.isFinite(options.priority) ? options.priority! : 0;
    const priorityRef = useRef(priority);
    priorityRef.current = priority;
    const autoCropPending = Boolean(options.autoCropPending);
    const advancedActive = Boolean(
        options.enabled && mangaFilter && hasActiveAdvancedFilter(mangaFilter),
    );
    const active = advancedActive && Boolean(resolvedSrc) && targetWidth > 1 && targetHeight > 1;
    const cacheKey = active
        ? buildFilterCacheKey(resolvedSrc, signature, targetWidth, targetHeight)
        : '';

    const [display, setDisplay] = useState<{ key: string; url: string; source: string } | undefined>();
    const [pending, setPending] = useState(false);
    const [renderer, setRenderer] = useState<FilterRendererKind | null>(null);

    useEffect(() => {
        if (!active) {
            setPending(false);
            return;
        }
        if (autoCropPending) return;
        const cached = touchFilterCache(cacheKey);
        if (!cached) return;
        setDisplay({ key: cacheKey, url: cached.url, source: resolvedSrc });
        setRenderer(cached.renderer);
        setPending(false);
    }, [active, autoCropPending, cacheKey, resolvedSrc]);

    useEffect(() => {
        if (!active || autoCropPending) return;
        if (peekFilterCache(cacheKey)) return;
        let cancelled = false;
        const controller = new AbortController();
        setPending(true);
        const timer = window.setTimeout(() => {
            requestFilterBake(
                cacheKey,
                resolvedSrc,
                options.customFilter,
                targetWidth,
                targetHeight,
                priorityRef.current,
                controller.signal,
            ).then(
                (entry) => {
                    if (cancelled) return;
                    setDisplay({ key: cacheKey, url: entry.url, source: resolvedSrc });
                    setRenderer(entry.renderer);
                    setPending(false);
                },
                (error) => {
                    if (cancelled || isAbortError(error)) return;
                    setPending(false);
                },
            );
        }, FILTER_BAKE_DEBOUNCE_MS);

        return () => {
            cancelled = true;
            window.clearTimeout(timer);
            controller.abort(abortError('Reader page filter re-requested'));
        };
    }, [active, autoCropPending, cacheKey, resolvedSrc, signature, targetWidth, targetHeight]);

    useEffect(() => {
        if (!active) return;
        updateInflightPriority(cacheKey, priority);
    }, [active, cacheKey, priority]);

    if (!active) {
        return { src: resolvedSrc, bakedSrc: undefined, advancedActive: false, pending: false, renderer: null };
    }

    const cachedNow = peekFilterCache(cacheKey);
    const retained =
        display && display.source === resolvedSrc && peekFilterCache(display.key)?.url === display.url
            ? display.url
            : undefined;
    const bakedSrc = cachedNow?.url ?? retained;
    return {
        src: bakedSrc ?? resolvedSrc,
        bakedSrc,
        advancedActive: true,
        pending,
        renderer: cachedNow?.renderer ?? renderer,
    };
}
