/*
 * Copyright (C) fake-komga-115 contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Pure TypeScript description of the NeeView-inspired manga filter stack.
 *
 * This module is intentionally free of DOM/React imports so it can be unit
 * tested directly by Node (type stripping) and shared by the settings UI.
 */

export type ResizeInterpolationMode = 'lanczos3' | 'spline36' | 'mitchell' | 'bicubic' | 'bilinear';

export interface ReaderAntiMoireFilter {
    enabled: boolean;
    interpolation: ResizeInterpolationMode;
    /** Low-pass descreen strength, 0..100. */
    descreen: number;
    /** Keep source pixels 1:1 when the display size reaches the source size. */
    dotKeep: boolean;
    sharpenEnabled: boolean;
    /** USM amount, 0..200 (percent). */
    sharpenAmount: number;
    /** USM gaussian radius, 0.3..3.0 px. */
    sharpenRadius: number;
    /** USM edge-protection threshold, 0..20 (8-bit luma delta). */
    sharpenThreshold: number;
}

export interface ReaderLevelFilter {
    enabled: boolean;
    /** Input black point, 0..95 (%). */
    black: number;
    /** Input white point, 5..100 (%), always >= black + 5. */
    white: number;
    /** Midtone bias, 5..95 (%). */
    center: number;
    /** Output black point, 0..95 (%). */
    minimum: number;
    /** Output white point, 5..100 (%), always >= minimum + 1. */
    maximum: number;
}

export interface ReaderMonochromeFilter {
    enabled: boolean;
    /** Blend amount, 0..100. */
    intensity: number;
    /** BT.709 luminance tint, #RRGGBB. */
    tintColor: string;
}

export interface ReaderColorToneFilter {
    enabled: boolean;
    darkColor: string;
    lightColor: string;
    /** 0..100. */
    toneAmount: number;
    /** 0..100. */
    desaturation: number;
}

export interface ReaderHsvFilter {
    enabled: boolean;
    /** -180..180 degrees. */
    hue: number;
    /** -100..100. */
    saturation: number;
    /** -100..100. */
    value: number;
}

export interface ReaderColorSelectFilter {
    enabled: boolean;
    /** 0..360 degrees. */
    hue: number;
    /** 0..100 (percent of the hue wheel). */
    range: number;
    /** 1..20 falloff curve. */
    curve: number;
}

export interface ReaderMangaFilter {
    antiMoire: ReaderAntiMoireFilter;
    level: ReaderLevelFilter;
    monochrome: ReaderMonochromeFilter;
    colorTone: ReaderColorToneFilter;
    hsv: ReaderHsvFilter;
    colorSelect: ReaderColorSelectFilter;
}

/**
 * Structural subset of the upstream `ReaderCustomFilter`. `rgba` stays a DOM
 * overlay and intentionally never participates in the baked filter signature.
 */
export type ReaderCustomFilterLike = {
    mangaFilter?: ReaderMangaFilter;
    brightness?: { value: number; enabled: boolean };
    contrast?: { value: number; enabled: boolean };
    saturate?: { value: number; enabled: boolean };
    hue?: { value: number; enabled: boolean };
    sepia?: boolean;
    grayscale?: boolean;
    invert?: boolean;
};

export interface MangaFilterPreset {
    id: MangaFilterPresetId;
    label: string;
    filter: ReaderMangaFilter;
}

export type MangaFilterPresetId =
    | 'reset'
    | 'antiMoire'
    | 'strongDescreen'
    | 'bwClean'
    | 'warmPaper'
    | 'nightSoft';

const INTERPOLATIONS: ResizeInterpolationMode[] = ['lanczos3', 'spline36', 'mitchell', 'bicubic', 'bilinear'];

export const MANGA_FILTER_LIMITS = {
    antiMoire: {
        descreen: { min: 0, max: 100, step: 1 },
        sharpenAmount: { min: 0, max: 200, step: 1 },
        sharpenRadius: { min: 0.3, max: 3, step: 0.1 },
        sharpenThreshold: { min: 0, max: 20, step: 1 },
    },
    level: {
        black: { min: 0, max: 95, step: 1 },
        white: { min: 5, max: 100, step: 1 },
        center: { min: 5, max: 95, step: 1 },
        minimum: { min: 0, max: 95, step: 1 },
        maximum: { min: 5, max: 100, step: 1 },
    },
    monochrome: {
        intensity: { min: 0, max: 100, step: 1 },
    },
    colorTone: {
        toneAmount: { min: 0, max: 100, step: 1 },
        desaturation: { min: 0, max: 100, step: 1 },
    },
    hsv: {
        hue: { min: -180, max: 180, step: 1 },
        saturation: { min: -100, max: 100, step: 1 },
        value: { min: -100, max: 100, step: 1 },
    },
    colorSelect: {
        hue: { min: 0, max: 360, step: 1 },
        range: { min: 0, max: 100, step: 1 },
        curve: { min: 1, max: 20, step: 1 },
    },
} as const;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function clampNumber(value: unknown, min: number, max: number, fallback: number, decimals = 0): number {
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    const clamped = Math.min(max, Math.max(min, numeric));
    if (decimals <= 0) return Math.round(clamped);
    const factor = 10 ** decimals;
    return Math.round(clamped * factor) / factor;
}

function clampBool(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

function normalizeHexColor(value: unknown, fallback: string): string {
    return typeof value === 'string' && HEX_COLOR.test(value) ? value.toLowerCase() : fallback;
}

function normalizeInterpolation(value: unknown, fallback: ResizeInterpolationMode): ResizeInterpolationMode {
    return typeof value === 'string' && (INTERPOLATIONS as string[]).includes(value)
        ? (value as ResizeInterpolationMode)
        : fallback;
}

export const DEFAULT_MANGA_FILTER: ReaderMangaFilter = Object.freeze({
    antiMoire: Object.freeze({
        enabled: false,
        interpolation: 'lanczos3' as ResizeInterpolationMode,
        descreen: 25,
        dotKeep: false,
        sharpenEnabled: true,
        sharpenAmount: 45,
        sharpenRadius: 1.2,
        sharpenThreshold: 4,
    }),
    level: Object.freeze({
        enabled: false,
        black: 0,
        white: 100,
        center: 50,
        minimum: 0,
        maximum: 100,
    }),
    monochrome: Object.freeze({
        enabled: false,
        intensity: 100,
        tintColor: '#ffffff',
    }),
    colorTone: Object.freeze({
        enabled: false,
        darkColor: '#1c1917',
        lightColor: '#f3ead8',
        toneAmount: 60,
        desaturation: 80,
    }),
    hsv: Object.freeze({
        enabled: false,
        hue: 0,
        saturation: 0,
        value: 0,
    }),
    colorSelect: Object.freeze({
        enabled: false,
        hue: 15,
        range: 10,
        curve: 10,
    }),
}) as ReaderMangaFilter;

function asRecord(raw: unknown): Record<string, unknown> {
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/**
 * Coerces arbitrary persisted data (including legacy global records that had
 * no `mangaFilter`) into a complete, range-limited filter tree.
 */
export function sanitizeMangaFilter(raw: unknown): ReaderMangaFilter {
    const root = asRecord(raw);
    const anti = asRecord(root.antiMoire);
    const level = asRecord(root.level);
    const mono = asRecord(root.monochrome);
    const tone = asRecord(root.colorTone);
    const hsv = asRecord(root.hsv);
    const select = asRecord(root.colorSelect);

    const limits = MANGA_FILTER_LIMITS;

    let black = clampNumber(level.black, limits.level.black.min, limits.level.black.max, 0);
    let white = clampNumber(level.white, limits.level.white.min, limits.level.white.max, 100);
    if (white < black + 5) white = Math.min(limits.level.white.max, black + 5);
    if (black > white - 5) black = Math.max(limits.level.black.min, white - 5);

    let minimum = clampNumber(level.minimum, limits.level.minimum.min, limits.level.minimum.max, 0);
    let maximum = clampNumber(level.maximum, limits.level.maximum.min, limits.level.maximum.max, 100);
    if (maximum < minimum + 1) maximum = Math.min(limits.level.maximum.max, minimum + 1);
    if (minimum > maximum - 1) minimum = Math.max(limits.level.minimum.min, maximum - 1);

    return {
        antiMoire: {
            enabled: clampBool(anti.enabled, false),
            interpolation: normalizeInterpolation(anti.interpolation, 'lanczos3'),
            descreen: clampNumber(
                anti.descreen,
                limits.antiMoire.descreen.min,
                limits.antiMoire.descreen.max,
                DEFAULT_MANGA_FILTER.antiMoire.descreen,
            ),
            dotKeep: clampBool(anti.dotKeep, false),
            sharpenEnabled: clampBool(anti.sharpenEnabled, true),
            sharpenAmount: clampNumber(
                anti.sharpenAmount,
                limits.antiMoire.sharpenAmount.min,
                limits.antiMoire.sharpenAmount.max,
                DEFAULT_MANGA_FILTER.antiMoire.sharpenAmount,
            ),
            sharpenRadius: clampNumber(
                anti.sharpenRadius,
                limits.antiMoire.sharpenRadius.min,
                limits.antiMoire.sharpenRadius.max,
                DEFAULT_MANGA_FILTER.antiMoire.sharpenRadius,
                2,
            ),
            sharpenThreshold: clampNumber(
                anti.sharpenThreshold,
                limits.antiMoire.sharpenThreshold.min,
                limits.antiMoire.sharpenThreshold.max,
                DEFAULT_MANGA_FILTER.antiMoire.sharpenThreshold,
            ),
        },
        level: {
            enabled: clampBool(level.enabled, false),
            black,
            white,
            center: clampNumber(
                level.center,
                limits.level.center.min,
                limits.level.center.max,
                DEFAULT_MANGA_FILTER.level.center,
            ),
            minimum,
            maximum,
        },
        monochrome: {
            enabled: clampBool(mono.enabled, false),
            intensity: clampNumber(
                mono.intensity,
                limits.monochrome.intensity.min,
                limits.monochrome.intensity.max,
                DEFAULT_MANGA_FILTER.monochrome.intensity,
            ),
            tintColor: normalizeHexColor(mono.tintColor, DEFAULT_MANGA_FILTER.monochrome.tintColor),
        },
        colorTone: {
            enabled: clampBool(tone.enabled, false),
            darkColor: normalizeHexColor(tone.darkColor, DEFAULT_MANGA_FILTER.colorTone.darkColor),
            lightColor: normalizeHexColor(tone.lightColor, DEFAULT_MANGA_FILTER.colorTone.lightColor),
            toneAmount: clampNumber(
                tone.toneAmount,
                limits.colorTone.toneAmount.min,
                limits.colorTone.toneAmount.max,
                DEFAULT_MANGA_FILTER.colorTone.toneAmount,
            ),
            desaturation: clampNumber(
                tone.desaturation,
                limits.colorTone.desaturation.min,
                limits.colorTone.desaturation.max,
                DEFAULT_MANGA_FILTER.colorTone.desaturation,
            ),
        },
        hsv: {
            enabled: clampBool(hsv.enabled, false),
            hue: clampNumber(hsv.hue, limits.hsv.hue.min, limits.hsv.hue.max, 0),
            saturation: clampNumber(hsv.saturation, limits.hsv.saturation.min, limits.hsv.saturation.max, 0),
            value: clampNumber(hsv.value, limits.hsv.value.min, limits.hsv.value.max, 0),
        },
        colorSelect: {
            enabled: clampBool(select.enabled, false),
            hue: clampNumber(
                select.hue,
                limits.colorSelect.hue.min,
                limits.colorSelect.hue.max,
                DEFAULT_MANGA_FILTER.colorSelect.hue,
            ),
            range: clampNumber(
                select.range,
                limits.colorSelect.range.min,
                limits.colorSelect.range.max,
                DEFAULT_MANGA_FILTER.colorSelect.range,
            ),
            curve: clampNumber(
                select.curve,
                limits.colorSelect.curve.min,
                limits.colorSelect.curve.max,
                DEFAULT_MANGA_FILTER.colorSelect.curve,
            ),
        },
    };
}

/** True only when at least one GPU/Canvas2D stage must run. */
export function hasActiveAdvancedFilter(filter?: ReaderMangaFilter | null): boolean {
    if (!filter) return false;
    return Boolean(
        filter.antiMoire?.enabled ||
            filter.level?.enabled ||
            filter.monochrome?.enabled ||
            filter.colorTone?.enabled ||
            filter.hsv?.enabled ||
            filter.colorSelect?.enabled,
    );
}

/**
 * NeeView `LevelEffect.fx` bias curve. `p2` is the midtone position in 0..1;
 * it is clamped away from the poles to avoid division by zero.
 */
export function computeLevelBias(p2: number, t: number): number {
    const p = Math.min(0.95, Math.max(0.05, Number.isFinite(p2) ? p2 : 0.5));
    const x = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
    return x <= p ? (x * (1 - p)) / p : ((x - p) * p) / (1 - p) + (1 - p);
}

/** Single-channel evaluation of the exact `LevelEffect.fx` formula. */
export function evaluateLevelChannel(t: number, level: ReaderLevelFilter): number {
    const black = level.black / 100;
    const white = level.white / 100;
    const span = Math.max(0.0001, white - black);
    const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
    const stretched = Math.min(1, Math.max(0, (clamped - black) / span));
    const biased = computeLevelBias(level.center / 100, stretched);
    const minimum = level.minimum / 100;
    const maximum = level.maximum / 100;
    return Math.min(1, Math.max(0, minimum + (maximum - minimum) * biased));
}

export function computeLevelCurveLUT(level: ReaderLevelFilter, steps = 65): number[] {
    const count = Math.max(2, Math.floor(steps));
    const lut: number[] = [];
    for (let i = 0; i < count; i += 1) {
        lut.push(evaluateLevelChannel(i / (count - 1), level));
    }
    return lut;
}

function basicEnabled(entry: unknown): boolean {
    const rec = asRecord(entry);
    return rec.enabled === true;
}

function basicValue(entry: unknown): number {
    const rec = asRecord(entry);
    const value = Number(rec.value);
    return Number.isFinite(value) ? value : 0;
}

/**
 * Stable cache-key fragment. `rgba` is deliberately excluded because it is a
 * DOM overlay, not part of the baked pixels. Disabled stages never contribute.
 */
export function getMangaFilterSignature(customFilter: ReaderMangaFilter | ReaderCustomFilterLike): string {
    const holder = asRecord(customFilter);
    const filter = (
        holder.mangaFilter && typeof holder.mangaFilter === 'object' ? holder.mangaFilter : customFilter
    ) as ReaderMangaFilter;
    const parts: string[] = [];

    const basic = holder as ReaderCustomFilterLike;
    if (basic.brightness && basicEnabled(basic.brightness)) parts.push(`b:${basicValue(basic.brightness)}`);
    if (basic.contrast && basicEnabled(basic.contrast)) parts.push(`c:${basicValue(basic.contrast)}`);
    if (basic.saturate && basicEnabled(basic.saturate)) parts.push(`s:${basicValue(basic.saturate)}`);
    if (basic.hue && basicEnabled(basic.hue)) parts.push(`h:${basicValue(basic.hue)}`);
    if (basic.sepia) parts.push('sepia:1');
    if (basic.grayscale) parts.push('gray:1');
    if (basic.invert) parts.push('invert:1');

    if (filter?.antiMoire?.enabled) {
        const a = filter.antiMoire;
        parts.push(
            `am:${a.interpolation}:${a.descreen}:${a.dotKeep ? 1 : 0}:${a.sharpenEnabled ? 1 : 0}:${a.sharpenAmount}:${a.sharpenRadius}:${a.sharpenThreshold}`,
        );
    }
    if (filter?.level?.enabled) {
        const l = filter.level;
        parts.push(`lv:${l.black}:${l.white}:${l.center}:${l.minimum}:${l.maximum}`);
    }
    if (filter?.monochrome?.enabled) {
        const m = filter.monochrome;
        parts.push(`mono:${m.intensity}:${m.tintColor}`);
    }
    if (filter?.colorTone?.enabled) {
        const c = filter.colorTone;
        parts.push(`tone:${c.darkColor}:${c.lightColor}:${c.toneAmount}:${c.desaturation}`);
    }
    if (filter?.hsv?.enabled) {
        const h = filter.hsv;
        parts.push(`hsv:${h.hue}:${h.saturation}:${h.value}`);
    }
    if (filter?.colorSelect?.enabled) {
        const s = filter.colorSelect;
        parts.push(`sel:${s.hue}:${s.range}:${s.curve}`);
    }

    return parts.length ? parts.join('|') : 'none';
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function mergeMangaFilter(partial: DeepPartial<ReaderMangaFilter>): ReaderMangaFilter {
    return sanitizeMangaFilter({
        antiMoire: { ...DEFAULT_MANGA_FILTER.antiMoire, ...partial.antiMoire },
        level: { ...DEFAULT_MANGA_FILTER.level, ...partial.level },
        monochrome: { ...DEFAULT_MANGA_FILTER.monochrome, ...partial.monochrome },
        colorTone: { ...DEFAULT_MANGA_FILTER.colorTone, ...partial.colorTone },
        hsv: { ...DEFAULT_MANGA_FILTER.hsv, ...partial.hsv },
        colorSelect: { ...DEFAULT_MANGA_FILTER.colorSelect, ...partial.colorSelect },
    });
}

function preset(
    id: MangaFilterPresetId,
    label: string,
    partial: DeepPartial<ReaderMangaFilter>,
): MangaFilterPreset {
    return { id, label, filter: mergeMangaFilter(partial) };
}

const ANTI_MOIRE_CLEAR: DeepPartial<ReaderAntiMoireFilter> = {
    enabled: true,
    interpolation: 'lanczos3',
    descreen: 25,
    sharpenEnabled: true,
    sharpenAmount: 45,
    sharpenRadius: 1.2,
    sharpenThreshold: 4,
};

const LIGHT_ANTI_MOIRE: DeepPartial<ReaderAntiMoireFilter> = {
    enabled: true,
    interpolation: 'lanczos3',
    descreen: 18,
    sharpenEnabled: true,
    sharpenAmount: 28,
    sharpenRadius: 1.1,
    sharpenThreshold: 5,
};

export const MANGA_FILTER_PRESETS: Record<MangaFilterPresetId, MangaFilterPreset> = {
    reset: preset('reset', '原图关闭', {}),
    antiMoire: preset('antiMoire', '抗撞网清晰', {
        antiMoire: ANTI_MOIRE_CLEAR,
    }),
    strongDescreen: preset('strongDescreen', '强力去网', {
        antiMoire: {
            enabled: true,
            interpolation: 'mitchell',
            descreen: 55,
            sharpenEnabled: true,
            sharpenAmount: 35,
            sharpenRadius: 1.4,
            sharpenThreshold: 6,
        },
        level: { enabled: true, black: 4, white: 96, center: 50, minimum: 0, maximum: 100 },
    }),
    bwClean: preset('bwClean', '黑白漫提纯', {
        antiMoire: ANTI_MOIRE_CLEAR,
        level: { enabled: true, black: 10, white: 90, center: 50, minimum: 0, maximum: 100 },
        monochrome: { enabled: true, intensity: 100, tintColor: '#ffffff' },
    }),
    warmPaper: preset('warmPaper', '护眼暖纸', {
        antiMoire: LIGHT_ANTI_MOIRE,
        colorTone: {
            enabled: true,
            darkColor: '#1f1b16',
            lightColor: '#f2ead9',
            toneAmount: 55,
            desaturation: 85,
        },
    }),
    nightSoft: preset('nightSoft', '暗夜柔光', {
        antiMoire: LIGHT_ANTI_MOIRE,
        level: { enabled: true, black: 0, white: 100, center: 48, minimum: 4, maximum: 84 },
    }),
};

export const MANGA_FILTER_PRESET_LIST: MangaFilterPreset[] = Object.values(MANGA_FILTER_PRESETS);

/** Returns the id of the preset whose pixels exactly match the current filter. */
export function matchMangaFilterPreset(filter: ReaderMangaFilter): MangaFilterPresetId | null {
    const signature = getMangaFilterSignature(filter);
    for (const item of MANGA_FILTER_PRESET_LIST) {
        if (getMangaFilterSignature(item.filter) === signature) return item.id;
    }
    return null;
}
