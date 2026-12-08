/*
 * Copyright (C) fake-komga-115 contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { ReaderCustomFilterLike, ReaderMangaFilter } from './ReaderFilterTypes.ts';
import { computeLevelCurveLUT } from './ReaderFilterTypes.ts';

export type FilterRendererKind = 'webgl2' | 'canvas2d';

export interface MangaFilterRenderRequest {
    source: CanvasImageSource;
    sourceWidth: number;
    sourceHeight: number;
    targetWidth: number;
    targetHeight: number;
    mangaFilter: ReaderMangaFilter;
    customFilter: ReaderCustomFilterLike;
    priority?: number;
    signal?: AbortSignal;
}

export interface MangaFilterRenderResult {
    blob: Blob;
    width: number;
    height: number;
    renderer: FilterRendererKind;
}

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

interface Task<T> {
    priority: number;
    seq: number;
    started: boolean;
    cancelled: boolean;
    signal?: AbortSignal;
    abortListener?: () => void;
    run: (signal: AbortSignal) => Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
}

interface Target {
    texture: WebGLTexture;
    framebuffer: WebGLFramebuffer;
    width: number;
    height: number;
}

interface ProgramInfo {
    program: WebGLProgram;
    uniforms: Map<string, WebGLUniformLocation | null>;
}

type UniformValue = number | boolean | number[];

const KERNEL_SUPPORT_MAX = 3;
const TILE_TEXTURE_CAP = 2048;
const TILE_OVERLAP = 16;
const MAX_TAPS = 24;

function createCanvas(width: number, height: number): AnyCanvas {
    const Offscreen = (globalThis as unknown as { OffscreenCanvas?: typeof OffscreenCanvas }).OffscreenCanvas;
    if (typeof Offscreen !== 'undefined') {
        return new Offscreen(Math.max(1, width), Math.max(1, height));
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
    return canvas;
}

function get2dContext(canvas: AnyCanvas): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
    return canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
}

function abortError(reason?: unknown): Error {
    if (reason instanceof Error) return reason;
    return new DOMException('Filter render aborted', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortError(signal.reason);
}

function isAbortError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function canvasToBlob(canvas: AnyCanvas, type: string, quality?: number): Promise<Blob> {
    const offscreen = canvas as OffscreenCanvas;
    if (typeof offscreen.convertToBlob === 'function') {
        return offscreen.convertToBlob({ type, quality });
    }
    const element = canvas as HTMLCanvasElement;
    return new Promise<Blob>((resolve, reject) => {
        element.toBlob(
            (blob) => {
                if (blob) resolve(blob);
                else reject(new Error('Canvas toBlob returned null'));
            },
            type,
            quality,
        );
    });
}

async function encodeCanvas(canvas: AnyCanvas): Promise<Blob> {
    try {
        const blob = await canvasToBlob(canvas, 'image/webp', 0.94);
        if (blob && blob.size > 0 && blob.type !== 'image/png') return blob;
        if (blob && blob.size > 0) return blob;
    } catch {
        // Fall through to PNG.
    }
    return canvasToBlob(canvas, 'image/png');
}

function hexToRgb(hex: string): [number, number, number] {
    const value = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#ffffff';
    return [
        parseInt(value.slice(1, 3), 16) / 255,
        parseInt(value.slice(3, 5), 16) / 255,
        parseInt(value.slice(5, 7), 16) / 255,
    ];
}

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const KERNEL_FUNCTIONS = `
float poly3(float x, float c0, float c1, float c2, float c3) {
    return c0 + x * (c1 + x * (c2 + x * c3));
}

float sampleKernel(float x, int mode) {
    x = abs(x);
    if (mode == 0) {
        // Lanczos3.
        if (x >= 3.0) return 0.0;
        if (x < 1.0e-6) return 1.0;
        const float PI = 3.141592653589793;
        float a = PI * x;
        return (sin(a) / a) * (sin(a / 3.0) / (a / 3.0));
    }
    if (mode == 1) {
        // Spline36 (zimg piecewise polynomial).
        if (x < 1.0) return poly3(x, 1.0, -3.0 / 209.0, -453.0 / 209.0, 13.0 / 11.0);
        if (x < 2.0) return poly3(x - 1.0, 0.0, -156.0 / 209.0, 270.0 / 209.0, -6.0 / 11.0);
        if (x < 3.0) return poly3(x - 2.0, 0.0, 26.0 / 209.0, -45.0 / 209.0, 1.0 / 11.0);
        return 0.0;
    }
    if (mode == 2) {
        // Mitchell-Netravali, B = C = 1/3.
        if (x < 1.0) return (7.0 * x * x * x - 12.0 * x * x + 16.0 / 3.0) / 6.0;
        if (x < 2.0) return ((-7.0 / 3.0) * x * x * x + 12.0 * x * x - 20.0 * x + 32.0 / 3.0) / 6.0;
        return 0.0;
    }
    if (mode == 3) {
        // Catmull-Rom (B = 0, C = 0.5).
        if (x < 1.0) return (9.0 * x * x * x - 15.0 * x * x + 6.0) / 6.0;
        if (x < 2.0) return (-3.0 * x * x * x + 15.0 * x * x - 24.0 * x + 12.0) / 6.0;
        return 0.0;
    }
    // Bilinear.
    return x < 1.0 ? 1.0 - x : 0.0;
}

float kernelSupport(int mode) {
    if (mode == 4) return 1.0;
    if (mode == 2 || mode == 3) return 2.0;
    return 3.0;
}
`;

const H_RESAMPLE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform float uSrcOriginX;
uniform float uTargetOriginX;
uniform float uScaleX;
uniform float uOutW;
uniform int uMode;

${KERNEL_FUNCTIONS}

void main() {
    float gx = uTargetOriginX + vUv.x * uOutW;
    float srcX = gx * uScaleX - uSrcOriginX;
    float ratio = max(1.0, uScaleX);
    float radiusF = kernelSupport(uMode) * ratio;
    int radius = int(min(float(${MAX_TAPS - 1}), floor(radiusF + 0.5)));
    float base = floor(srcX) + 0.5;
    vec4 acc = vec4(0.0);
    float weightSum = 0.0;
    for (int k = -${MAX_TAPS}; k <= ${MAX_TAPS}; ++k) {
        if (k < -radius || k > radius) continue;
        float center = base + float(k);
        float weight = sampleKernel((center - srcX) / ratio, uMode);
        if (abs(weight) < 1.0e-7) continue;
        acc += texture(uSource, vec2(center / uSrcSize.x, vUv.y)) * weight;
        weightSum += weight;
    }
    fragColor = abs(weightSum) > 1.0e-6
        ? acc / weightSum
        : texture(uSource, vec2(srcX / uSrcSize.x, vUv.y));
}`;

const V_RESAMPLE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform float uSrcOriginY;
uniform float uTargetOriginY;
uniform float uScaleY;
uniform float uOutH;
uniform int uMode;

${KERNEL_FUNCTIONS}

void main() {
    float gy = uTargetOriginY + vUv.y * uOutH;
    float srcY = gy * uScaleY - uSrcOriginY;
    float ratio = max(1.0, uScaleY);
    float radiusF = kernelSupport(uMode) * ratio;
    int radius = int(min(float(${MAX_TAPS - 1}), floor(radiusF + 0.5)));
    float base = floor(srcY) + 0.5;
    vec4 acc = vec4(0.0);
    float weightSum = 0.0;
    for (int k = -${MAX_TAPS}; k <= ${MAX_TAPS}; ++k) {
        if (k < -radius || k > radius) continue;
        float center = base + float(k);
        float weight = sampleKernel((center - srcY) / ratio, uMode);
        if (abs(weight) < 1.0e-7) continue;
        acc += texture(uSource, vec2(vUv.x, center / uSrcSize.y)) * weight;
        weightSum += weight;
    }
    fragColor = abs(weightSum) > 1.0e-6
        ? clamp(acc / weightSum, 0.0, 1.0)
        : texture(uSource, vec2(vUv.x, srcY / uSrcSize.y));
}`;

const DESCREEN_H_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform float uSigma;

void main() {
    float px = vUv.x * uSrcSize.x;
    float base = floor(px) + 0.5;
    float sigma = max(0.3, uSigma);
    int radius = int(min(10.0, ceil(sigma * 2.5)));
    vec4 acc = vec4(0.0);
    float weightSum = 0.0;
    for (int k = -10; k <= 10; ++k) {
        if (k < -radius || k > radius) continue;
        float weight = exp(-float(k * k) / (2.0 * sigma * sigma));
        acc += texture(uSource, vec2((base + float(k)) / uSrcSize.x, vUv.y)) * weight;
        weightSum += weight;
    }
    fragColor = acc / max(weightSum, 1.0e-6);
}`;

const DESCREEN_V_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform float uSigma;

void main() {
    float py = vUv.y * uSrcSize.y;
    float base = floor(py) + 0.5;
    float sigma = max(0.3, uSigma);
    int radius = int(min(10.0, ceil(sigma * 2.5)));
    vec4 acc = vec4(0.0);
    float weightSum = 0.0;
    for (int k = -10; k <= 10; ++k) {
        if (k < -radius || k > radius) continue;
        float weight = exp(-float(k * k) / (2.0 * sigma * sigma));
        acc += texture(uSource, vec2(vUv.x, (base + float(k)) / uSrcSize.y)) * weight;
        weightSum += weight;
    }
    fragColor = acc / max(weightSum, 1.0e-6);
}`;

const SHARPEN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform float uAmount;
uniform float uRadius;
uniform float uThreshold;

float luma(vec3 c) {
    return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
    vec4 center = texture(uSource, vUv);
    float sigma = max(0.5, uRadius);
    int radius = int(clamp(ceil(sigma * 2.0), 1.0, 6.0));
    vec3 blur = vec3(0.0);
    float weightSum = 0.0;
    for (int y = -6; y <= 6; ++y) {
        if (abs(y) > radius) continue;
        for (int x = -6; x <= 6; ++x) {
            if (abs(x) > radius) continue;
            float d2 = float(x * x + y * y);
            float weight = exp(-d2 / (2.0 * sigma * sigma));
            vec2 offset = vec2(float(x), float(y)) / uSrcSize;
            blur += texture(uSource, vUv + offset).rgb * weight;
            weightSum += weight;
        }
    }
    blur /= max(weightSum, 1.0e-6);
    float delta = luma(center.rgb) - luma(blur);
    float threshold = uThreshold / 255.0;
    if (abs(delta) > threshold) {
        center.rgb += delta * (uAmount / 100.0);
    }
    fragColor = vec4(clamp(center.rgb, 0.0, 1.0), center.a);
}`;

const COLOR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec4 uLevel;
uniform float uLevelMax;
uniform float uLevelEnabled;
uniform vec3 uHsv;
uniform float uHsvEnabled;
uniform vec3 uSelect;
uniform float uSelectEnabled;
uniform vec3 uMonoTint;
uniform float uMonoIntensity;
uniform float uMonoEnabled;
uniform vec3 uToneDark;
uniform vec3 uToneLight;
uniform float uToneAmount;
uniform float uToneDesat;
uniform float uToneEnabled;
uniform vec4 uBasicA;
uniform vec4 uBasicB;

float luma(vec3 c) {
    return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 rgb2hsv(vec3 c) {
    vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
    vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
    float d = q.x - min(q.w, q.y);
    float e = 1.0e-10;
    return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
    vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

float levelBias(float p2, float t) {
    return t <= p2
        ? t * (1.0 - p2) / p2
        : (t - p2) * p2 / (1.0 - p2) + (1.0 - p2);
}

vec3 applyLevel(vec3 c) {
    if (uLevelEnabled < 0.5) return c;
    float black = uLevel.x / 100.0;
    float white = uLevel.y / 100.0;
    float center = uLevel.z / 100.0;
    float minimum = uLevel.w / 100.0;
    float maximum = uLevelMax / 100.0;
    vec3 x = clamp((c - black) / max(white - black, 1.0e-4), 0.0, 1.0);
    x = vec3(levelBias(center, x.r), levelBias(center, x.g), levelBias(center, x.b));
    return clamp(minimum + (maximum - minimum) * x, 0.0, 1.0);
}

vec3 applyHsv(vec3 c) {
    if (uHsvEnabled < 0.5) return c;
    vec3 hsv = rgb2hsv(c);
    hsv.x = fract(hsv.x + uHsv.x / 360.0 + 1.0);
    float saturation = uHsv.y / 100.0;
    hsv.y = saturation >= 0.0
        ? hsv.y + (1.0 - hsv.y) * saturation
        : hsv.y * (1.0 + saturation);
    float value = uHsv.z / 100.0;
    hsv.z = value >= 0.0
        ? hsv.z + (1.0 - hsv.z) * value
        : hsv.z * (1.0 + value);
    return hsv2rgb(clamp(hsv, 0.0, 1.0));
}

vec3 applyColorSelect(vec3 c) {
    if (uSelectEnabled < 0.5) return c;
    vec3 hsv = rgb2hsv(c);
    float distanceToHue = abs(fract(fract(uSelect.x / 360.0 - hsv.x + 1.0) + 0.5) - 0.5);
    float radius = clamp(
        3.141592653589793 * (distanceToHue - (uSelect.y / 100.0) * 0.5) / max(uSelect.z, 1.0e-4),
        0.0,
        3.141592653589793
    );
    hsv.y *= cos(radius) * 0.5 + 0.5;
    return hsv2rgb(hsv);
}

vec3 applyMonochrome(vec3 c) {
    if (uMonoEnabled < 0.5) return c;
    vec3 mono = vec3(luma(c)) * uMonoTint;
    return mix(c, mono, clamp(uMonoIntensity / 100.0, 0.0, 1.0));
}

vec3 applyColorTone(vec3 c) {
    if (uToneEnabled < 0.5) return c;
    float gray = luma(c);
    vec3 base = mix(c, vec3(gray), clamp(uToneDesat / 100.0, 0.0, 1.0));
    vec3 tone = mix(uToneDark, uToneLight, clamp(gray, 0.0, 1.0));
    return mix(base, tone, clamp(uToneAmount / 100.0, 0.0, 1.0));
}

vec3 applyBasic(vec3 c) {
    c *= uBasicA.x / 100.0;
    c = (c - 0.5) * (uBasicA.y / 100.0) + 0.5;
    float gray = luma(c);
    c = mix(vec3(gray), c, uBasicA.z / 100.0);
    float angle = uBasicA.w * 3.141592653589793 / 180.0;
    float cosA = cos(angle);
    float sinA = sin(angle);
    mat3 hueRotation = mat3(
        0.213 + cosA * 0.787 - sinA * 0.213,
        0.715 - cosA * 0.715 - sinA * 0.715,
        0.072 - cosA * 0.072 + sinA * 0.928,
        0.213 - cosA * 0.213 + sinA * 0.143,
        0.715 + cosA * 0.285 + sinA * 0.140,
        0.072 - cosA * 0.072 - sinA * 0.283,
        0.213 - cosA * 0.213 - sinA * 0.787,
        0.715 - cosA * 0.715 + sinA * 0.715,
        0.072 + cosA * 0.928 + sinA * 0.072
    );
    c = hueRotation * c;
    if (uBasicB.x > 0.5) {
        c = vec3(
            dot(c, vec3(0.393, 0.769, 0.189)),
            dot(c, vec3(0.349, 0.686, 0.168)),
            dot(c, vec3(0.272, 0.534, 0.131))
        );
    }
    if (uBasicB.y > 0.5) c = vec3(luma(c));
    if (uBasicB.z > 0.5) c = 1.0 - c;
    return clamp(c, 0.0, 1.0);
}

void main() {
    vec4 color = texture(uSource, vUv);
    vec3 rgb = color.rgb;
    rgb = applyLevel(rgb);
    rgb = applyHsv(rgb);
    rgb = applyColorSelect(rgb);
    rgb = applyMonochrome(rgb);
    rgb = applyColorTone(rgb);
    rgb = applyBasic(rgb);
    fragColor = vec4(rgb, color.a);
}`;

class WebGLFilterRendererImpl {
    private gl: WebGL2RenderingContext | null = null;
    private glInitTried = false;
    private contextLost = false;
    private hasColorBufferFloat = false;
    private programs = new Map<string, ProgramInfo>();
    private quadBuffer: WebGLBuffer | null = null;
    private queue: Task<MangaFilterRenderResult>[] = [];
    private running = false;
    private sequence = 0;

    public render(request: MangaFilterRenderRequest): Promise<MangaFilterRenderResult> {
        const signal = request.signal;
        if (signal?.aborted) {
            return Promise.reject(abortError(signal.reason));
        }
        return new Promise<MangaFilterRenderResult>((resolve, reject) => {
            const priority = Number.isFinite(request.priority) ? request.priority! : 0;
            const task: Task<MangaFilterRenderResult> = {
                priority,
                seq: this.sequence++,
                started: false,
                cancelled: false,
                signal,
                run: (runSignal) => this.renderInternal(request, runSignal),
                resolve,
                reject,
            };
            if (signal) {
                task.abortListener = () => {
                    if (task.started) return;
                    task.cancelled = true;
                    const index = this.queue.indexOf(task);
                    if (index >= 0) this.queue.splice(index, 1);
                    reject(abortError(signal.reason));
                };
                signal.addEventListener('abort', task.abortListener, { once: true });
            }
            this.queue.push(task);
            this.queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
            void this.pump();
        });
    }

    private async pump(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            while (this.queue.length > 0) {
                const task = this.queue.shift()!;
                if (task.cancelled) continue;
                if (task.signal?.aborted) {
                    task.cancelled = true;
                    this.settle(task, false, abortError(task.signal.reason));
                    continue;
                }
                task.started = true;
                const controller = new AbortController();
                const signal = task.signal ?? controller.signal;
                try {
                    const result = await task.run(signal);
                    this.settle(task, true, result);
                } catch (error) {
                    this.settle(task, false, error);
                }
            }
        } finally {
            this.running = false;
        }
    }

    private settle(
        task: Task<MangaFilterRenderResult>,
        ok: boolean,
        payload: MangaFilterRenderResult | unknown,
    ): void {
        if (task.abortListener && task.signal) {
            task.signal.removeEventListener('abort', task.abortListener);
        }
        if (ok) task.resolve(payload as MangaFilterRenderResult);
        else task.reject(payload);
    }

    private async renderInternal(
        request: MangaFilterRenderRequest,
        signal: AbortSignal,
    ): Promise<MangaFilterRenderResult> {
        throwIfAborted(signal);
        const targetWidth = Math.max(1, Math.round(request.targetWidth));
        const targetHeight = Math.max(1, Math.round(request.targetHeight));
        const prepared = this.prepareSource(
            request.source,
            Math.max(1, request.sourceWidth),
            Math.max(1, request.sourceHeight),
            targetWidth,
            targetHeight,
        );

        try {
            const result = await this.renderWebGL(
                prepared.source,
                prepared.width,
                prepared.height,
                targetWidth,
                targetHeight,
                request.mangaFilter,
                request.customFilter,
                signal,
            );
            return result;
        } catch (error) {
            if (isAbortError(error) || signal.aborted) throw abortError(signal.reason);
            // Any GPU failure (lost context, unsupported texture size, shader
            // failure) degrades to the deterministic Canvas2D implementation.
            return this.renderCanvas2D(
                prepared.source,
                prepared.width,
                prepared.height,
                targetWidth,
                targetHeight,
                request.mangaFilter,
                request.customFilter,
                signal,
            );
        }
    }

    private prepareSource(
        source: CanvasImageSource,
        width: number,
        height: number,
        targetWidth: number,
        targetHeight: number,
    ): { source: CanvasImageSource; width: number; height: number } {
        const ratio = Math.max(width / targetWidth, height / targetHeight);
        if (ratio <= 8) return { source, width, height };
        const scale = 8 / ratio;
        const nextWidth = Math.max(1, Math.round(width * scale));
        const nextHeight = Math.max(1, Math.round(height * scale));
        if (nextWidth >= width || nextHeight >= height) return { source, width, height };
        try {
            const canvas = createCanvas(nextWidth, nextHeight);
            const ctx = get2dContext(canvas);
            if (!ctx) return { source, width, height };
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(source, 0, 0, width, height, 0, 0, nextWidth, nextHeight);
            return { source: canvas, width: nextWidth, height: nextHeight };
        } catch {
            return { source, width, height };
        }
    }

    private handleContextLost = (event: Event): void => {
        event.preventDefault();
        this.contextLost = true;
        this.programs.clear();
        this.quadBuffer = null;
    };

    private handleContextRestored = (): void => {
        this.contextLost = false;
        this.programs.clear();
        this.quadBuffer = null;
        if (this.gl) {
            try {
                this.initGLResources(this.gl);
            } catch {
                this.gl = null;
            }
        }
    };

    private ensureGL(): WebGL2RenderingContext | null {
        if (this.glInitTried) {
            return this.contextLost ? null : this.gl;
        }
        this.glInitTried = true;
        try {
            const canvas = createCanvas(1, 1);
            const gl = canvas.getContext('webgl2', {
                alpha: true,
                antialias: false,
                depth: false,
                stencil: false,
                premultipliedAlpha: false,
                preserveDrawingBuffer: false,
                desynchronized: true,
            }) as WebGL2RenderingContext | null;
            if (!gl) return null;
            this.gl = gl;
            const eventTarget = canvas as unknown as EventTarget;
            eventTarget.addEventListener?.('webglcontextlost', this.handleContextLost as EventListener, false);
            eventTarget.addEventListener?.('webglcontextrestored', this.handleContextRestored, false);
            this.initGLResources(gl);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.disable(gl.BLEND);
            gl.disable(gl.DEPTH_TEST);
            return gl;
        } catch {
            return null;
        }
    }

    private initGLResources(gl: WebGL2RenderingContext): void {
        this.hasColorBufferFloat = Boolean(gl.getExtension('EXT_color_buffer_float'));
        this.programs.set('resampleH', this.compileProgram(gl, H_RESAMPLE_FRAGMENT));
        this.programs.set('resampleV', this.compileProgram(gl, V_RESAMPLE_FRAGMENT));
        this.programs.set('descreenH', this.compileProgram(gl, DESCREEN_H_FRAGMENT));
        this.programs.set('descreenV', this.compileProgram(gl, DESCREEN_V_FRAGMENT));
        this.programs.set('sharpen', this.compileProgram(gl, SHARPEN_FRAGMENT));
        this.programs.set('color', this.compileProgram(gl, COLOR_FRAGMENT));

        const buffer = gl.createBuffer();
        if (!buffer) throw new Error('Failed to create quad buffer');
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
            gl.STATIC_DRAW,
        );
        this.quadBuffer = buffer;
    }

    private compileProgram(gl: WebGL2RenderingContext, fragmentSource: string): ProgramInfo {
        const vertex = this.compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
        const fragment = this.compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
        const program = gl.createProgram();
        if (!program) throw new Error('Failed to create WebGL program');
        gl.attachShader(program, vertex);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        gl.deleteShader(vertex);
        gl.deleteShader(fragment);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const log = gl.getProgramInfoLog(program);
            gl.deleteProgram(program);
            throw new Error(`Failed to link filter program: ${log ?? 'unknown error'}`);
        }
        return { program, uniforms: new Map() };
    }

    private compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
        const shader = gl.createShader(type);
        if (!shader) throw new Error('Failed to create WebGL shader');
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            const log = gl.getShaderInfoLog(shader);
            gl.deleteShader(shader);
            throw new Error(`Failed to compile filter shader: ${log ?? 'unknown error'}`);
        }
        return shader;
    }

    private createTarget(gl: WebGL2RenderingContext, width: number, height: number, floatBuffer = false): Target {
        const texture = gl.createTexture();
        const framebuffer = gl.createFramebuffer();
        if (!texture || !framebuffer) throw new Error('Failed to allocate filter surface');
        gl.bindTexture(gl.TEXTURE_2D, texture);
        const useFloat = floatBuffer && this.hasColorBufferFloat;
        gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            useFloat ? gl.RGBA16F : gl.RGBA8,
            width,
            height,
            0,
            gl.RGBA,
            useFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
            null,
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteFramebuffer(framebuffer);
            gl.deleteTexture(texture);
            throw new Error(`Incomplete filter framebuffer: ${status}`);
        }
        return { texture, framebuffer, width, height };
    }

    private deleteTarget(gl: WebGL2RenderingContext, target: Target | null): void {
        if (!target) return;
        gl.deleteFramebuffer(target.framebuffer);
        gl.deleteTexture(target.texture);
    }

    private uploadSource(
        gl: WebGL2RenderingContext,
        source: CanvasImageSource,
        sourceWidth: number,
        sourceHeight: number,
        sx: number,
        sy: number,
        sw: number,
        sh: number,
    ): WebGLTexture {
        const texture = gl.createTexture();
        if (!texture) throw new Error('Failed to create source texture');
        let upload: TexImageSource = source as TexImageSource;
        if (sx !== 0 || sy !== 0 || sw !== sourceWidth || sh !== sourceHeight) {
            const canvas = createCanvas(sw, sh);
            const ctx = get2dContext(canvas);
            if (!ctx) throw new Error('Failed to create crop canvas');
            ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
            upload = canvas as unknown as TexImageSource;
        }
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, upload);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return texture;
    }

    private drawPass(
        gl: WebGL2RenderingContext,
        programKey: string,
        sourceTexture: WebGLTexture,
        outputWidth: number,
        outputHeight: number,
        uniforms: Record<string, UniformValue>,
        floatBuffer = false,
    ): Target {
        const info = this.programs.get(programKey);
        if (!info) throw new Error(`Missing filter program ${programKey}`);
        const target = this.createTarget(gl, outputWidth, outputHeight, floatBuffer);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.viewport(0, 0, outputWidth, outputHeight);
        gl.useProgram(info.program);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
        this.setUniform(gl, info, 'uSource', 0);

        for (const [name, value] of Object.entries(uniforms)) {
            this.setUniform(gl, info, name, value);
        }

        if (!this.quadBuffer) throw new Error('Missing quad buffer');
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        return target;
    }

    private setUniform(
        gl: WebGL2RenderingContext,
        info: ProgramInfo,
        name: string,
        value: UniformValue,
    ): void {
        let location: WebGLUniformLocation | null;
        if (info.uniforms.has(name)) {
            location = info.uniforms.get(name) ?? null;
        } else {
            location = gl.getUniformLocation(info.program, name);
            info.uniforms.set(name, location);
        }
        if (!location) return;
        if (typeof value === 'boolean') {
            gl.uniform1f(location, value ? 1 : 0);
        } else if (typeof value === 'number') {
            if (name === 'uMode' || name === 'uSource') gl.uniform1i(location, value);
            else gl.uniform1f(location, value);
        } else if (value.length === 2) {
            gl.uniform2fv(location, value);
        } else if (value.length === 3) {
            gl.uniform3fv(location, value);
        } else if (value.length === 4) {
            gl.uniform4fv(location, value);
        }
    }

    private renderWebGL(
        source: CanvasImageSource,
        sourceWidth: number,
        sourceHeight: number,
        targetWidth: number,
        targetHeight: number,
        mangaFilter: ReaderMangaFilter,
        customFilter: ReaderCustomFilterLike,
        signal: AbortSignal,
    ): Promise<MangaFilterRenderResult> {
        const gl = this.ensureGL();
        if (!gl || this.contextLost) {
            return this.renderCanvas2D(
                source,
                sourceWidth,
                sourceHeight,
                targetWidth,
                targetHeight,
                mangaFilter,
                customFilter,
                signal,
            );
        }

        const maxTexture = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
        const tileLimit = Math.max(256, Math.min(Number.isFinite(maxTexture) ? maxTexture : TILE_TEXTURE_CAP, TILE_TEXTURE_CAP));
        const needsResample = targetWidth !== sourceWidth || targetHeight !== sourceHeight;
        const scaleX = needsResample ? sourceWidth / targetWidth : 1;
        const scaleY = needsResample ? sourceHeight / targetHeight : 1;
        const descreenEnabled = mangaFilter.antiMoire.enabled && mangaFilter.antiMoire.descreen > 0;
        const sharpenEnabled =
            mangaFilter.antiMoire.enabled &&
            mangaFilter.antiMoire.sharpenEnabled &&
            mangaFilter.antiMoire.sharpenAmount > 0;
        const supportX = needsResample ? KERNEL_SUPPORT_MAX * Math.max(1, scaleX) : 0;
        const supportY = needsResample ? KERNEL_SUPPORT_MAX * Math.max(1, scaleY) : 0;
        const padSourceX = needsResample ? Math.ceil(supportX) + TILE_OVERLAP : 0;
        const padSourceY = needsResample ? Math.ceil(supportY) + TILE_OVERLAP : 0;
        const padTargetX = needsResample
            ? Math.max(1, Math.ceil(padSourceX / scaleX))
            : descreenEnabled || sharpenEnabled
              ? TILE_OVERLAP
              : 0;
        const padTargetY = needsResample
            ? Math.max(1, Math.ceil(padSourceY / scaleY))
            : descreenEnabled || sharpenEnabled
              ? TILE_OVERLAP
              : 0;

        const maxCoreWidth = needsResample
            ? Math.max(
                  16,
                  Math.min(
                      tileLimit - 2 * padTargetX,
                      Math.floor((tileLimit - 4 * supportX - 4 * TILE_OVERLAP - 8) / scaleX),
                  ),
              )
            : Math.max(16, tileLimit - 2 * padTargetX);
        const maxCoreHeight = needsResample
            ? Math.max(
                  16,
                  Math.min(
                      tileLimit - 2 * padTargetY,
                      Math.floor((tileLimit - 4 * supportY - 4 * TILE_OVERLAP - 8) / scaleY),
                  ),
              )
            : Math.max(16, tileLimit - 2 * padTargetY);

        const output = new Uint8ClampedArray(targetWidth * targetHeight * 4);
        const mode = interpolationMode(mangaFilter.antiMoire.interpolation);
        const sigma = 0.3 + (mangaFilter.antiMoire.descreen / 100) * 2.4;

        const renderTile = (
            coreX0: number,
            coreY0: number,
            coreX1: number,
            coreY1: number,
        ): Uint8Array => {
            throwIfAborted(signal);
            const expandedX0 = Math.max(0, coreX0 - padTargetX);
            const expandedY0 = Math.max(0, coreY0 - padTargetY);
            const expandedX1 = Math.min(targetWidth, coreX1 + padTargetX);
            const expandedY1 = Math.min(targetHeight, coreY1 + padTargetY);
            const expandedWidth = expandedX1 - expandedX0;
            const expandedHeight = expandedY1 - expandedY0;

            const sourceX0 = needsResample ? Math.max(0, Math.floor(expandedX0 * scaleX - supportX - TILE_OVERLAP)) : expandedX0;
            const sourceY0 = needsResample ? Math.max(0, Math.floor(expandedY0 * scaleY - supportY - TILE_OVERLAP)) : expandedY0;
            const sourceX1 = needsResample ? Math.min(sourceWidth, Math.ceil(expandedX1 * scaleX + supportX + TILE_OVERLAP)) : expandedX1;
            const sourceY1 = needsResample ? Math.min(sourceHeight, Math.ceil(expandedY1 * scaleY + supportY + TILE_OVERLAP)) : expandedY1;
            const regionWidth = sourceX1 - sourceX0;
            const regionHeight = sourceY1 - sourceY0;

            if (
                expandedWidth > tileLimit ||
                expandedHeight > tileLimit ||
                regionWidth > tileLimit ||
                regionHeight > tileLimit ||
                regionWidth <= 0 ||
                regionHeight <= 0
            ) {
                throw new Error('Filter tile exceeds the safe GPU texture budget');
            }

            const sourceTexture = this.uploadSource(
                gl,
                source,
                sourceWidth,
                sourceHeight,
                sourceX0,
                sourceY0,
                regionWidth,
                regionHeight,
            );

            let workingTexture = sourceTexture;
            let workingTarget: Target | null = null;
            const workingWidth = regionWidth;
            const workingHeight = regionHeight;
            const workingOriginX = sourceX0;
            const workingOriginY = sourceY0;

            if (descreenEnabled) {
                const horizontal = this.drawPass(gl, 'descreenH', workingTexture, workingWidth, workingHeight, {
                    uSrcSize: [workingWidth, workingHeight],
                    uSigma: sigma,
                });
                gl.deleteTexture(workingTexture);
                const vertical = this.drawPass(gl, 'descreenV', horizontal.texture, workingWidth, workingHeight, {
                    uSrcSize: [workingWidth, workingHeight],
                    uSigma: sigma,
                });
                this.deleteTarget(gl, horizontal);
                workingTexture = vertical.texture;
                workingTarget = vertical;
            }

            throwIfAborted(signal);

            let currentTarget: Target | null = workingTarget;
            let currentTexture: WebGLTexture = workingTexture;
            if (needsResample) {
                const horizontal = this.drawPass(
                    gl,
                    'resampleH',
                    workingTexture,
                    expandedWidth,
                    regionHeight,
                    {
                        uSrcSize: [workingWidth, workingHeight],
                        uSrcOriginX: workingOriginX,
                        uTargetOriginX: expandedX0,
                        uScaleX: scaleX,
                        uOutW: expandedWidth,
                        uMode: mode,
                    },
                    true,
                );
                if (workingTarget) {
                    this.deleteTarget(gl, workingTarget);
                } else {
                    gl.deleteTexture(workingTexture);
                }

                throwIfAborted(signal);

                const vertical = this.drawPass(gl, 'resampleV', horizontal.texture, expandedWidth, expandedHeight, {
                    uSrcSize: [expandedWidth, regionHeight],
                    uSrcOriginY: workingOriginY,
                    uTargetOriginY: expandedY0,
                    uScaleY: scaleY,
                    uOutH: expandedHeight,
                    uMode: mode,
                });
                this.deleteTarget(gl, horizontal);
                currentTarget = vertical;
                currentTexture = vertical.texture;
            }

            if (sharpenEnabled) {
                const sharpened = this.drawPass(gl, 'sharpen', currentTexture, expandedWidth, expandedHeight, {
                    uSrcSize: [expandedWidth, expandedHeight],
                    uAmount: mangaFilter.antiMoire.sharpenAmount,
                    uRadius: mangaFilter.antiMoire.sharpenRadius,
                    uThreshold: mangaFilter.antiMoire.sharpenThreshold,
                });
                if (currentTarget) {
                    this.deleteTarget(gl, currentTarget);
                } else {
                    gl.deleteTexture(currentTexture);
                }
                currentTarget = sharpened;
                currentTexture = sharpened.texture;
            }

            throwIfAborted(signal);

            const colored = this.drawPass(
                gl,
                'color',
                currentTexture,
                expandedWidth,
                expandedHeight,
                buildColorUniforms(mangaFilter, customFilter),
            );
            if (currentTarget) {
                this.deleteTarget(gl, currentTarget);
            } else {
                gl.deleteTexture(currentTexture);
            }

            const pixels = new Uint8Array(expandedWidth * expandedHeight * 4);
            gl.bindFramebuffer(gl.FRAMEBUFFER, colored.framebuffer);
            gl.readPixels(0, 0, expandedWidth, expandedHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            this.deleteTarget(gl, colored);
            return pixels;
        };

        for (let coreY = 0; coreY < targetHeight; coreY += maxCoreHeight) {
            throwIfAborted(signal);
            const coreY1 = Math.min(targetHeight, coreY + maxCoreHeight);
            for (let coreX = 0; coreX < targetWidth; coreX += maxCoreWidth) {
                const coreX1 = Math.min(targetWidth, coreX + maxCoreWidth);
                const pixels = renderTile(coreX, coreY, coreX1, coreY1);
                const expandedX0 = Math.max(0, coreX - padTargetX);
                const expandedY0 = Math.max(0, coreY - padTargetY);
                const expandedWidth = Math.min(targetWidth, coreX1 + padTargetX) - expandedX0;
                const coreWidth = coreX1 - coreX;
                for (let y = coreY; y < coreY1; y += 1) {
                    const sourceRow = (y - expandedY0) * expandedWidth + (coreX - expandedX0);
                    const destinationRow = y * targetWidth + coreX;
                    output.set(
                        pixels.subarray(sourceRow * 4, sourceRow * 4 + coreWidth * 4),
                        destinationRow * 4,
                    );
                }
            }
        }

        throwIfAborted(signal);
        return this.encodePixels(output, targetWidth, targetHeight, 'webgl2');
    }

    private async encodePixels(
        pixels: Uint8ClampedArray,
        width: number,
        height: number,
        renderer: FilterRendererKind,
    ): Promise<MangaFilterRenderResult> {
        const canvas = createCanvas(width, height);
        const ctx = get2dContext(canvas);
        if (!ctx) throw new Error('Failed to create output canvas');
        const imageData = ctx.createImageData(width, height);
        imageData.data.set(pixels);
        ctx.putImageData(imageData, 0, 0);
        const blob = await encodeCanvas(canvas);
        return { blob, width, height, renderer };
    }

    private async renderCanvas2D(
        source: CanvasImageSource,
        sourceWidth: number,
        sourceHeight: number,
        targetWidth: number,
        targetHeight: number,
        mangaFilter: ReaderMangaFilter,
        customFilter: ReaderCustomFilterLike,
        signal: AbortSignal,
    ): Promise<MangaFilterRenderResult> {
        const canvas = createCanvas(targetWidth, targetHeight);
        const ctx = get2dContext(canvas);
        if (!ctx) throw new Error('Canvas2D rendering is unavailable');

        let current: CanvasImageSource = source;
        let currentWidth = sourceWidth;
        let currentHeight = sourceHeight;
        while (currentWidth > targetWidth * 2 || currentHeight > targetHeight * 2) {
            const nextWidth = Math.max(targetWidth, Math.floor(currentWidth / 2));
            const nextHeight = Math.max(targetHeight, Math.floor(currentHeight / 2));
            if (nextWidth >= currentWidth && nextHeight >= currentHeight) break;
            const stage = createCanvas(nextWidth, nextHeight);
            const stageContext = get2dContext(stage);
            if (!stageContext) break;
            stageContext.imageSmoothingEnabled = true;
            stageContext.imageSmoothingQuality = 'high';
            stageContext.drawImage(
                current,
                0,
                0,
                currentWidth,
                currentHeight,
                0,
                0,
                nextWidth,
                nextHeight,
            );
            current = stage;
            currentWidth = nextWidth;
            currentHeight = nextHeight;
            throwIfAborted(signal);
        }

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(current, 0, 0, currentWidth, currentHeight, 0, 0, targetWidth, targetHeight);
        throwIfAborted(signal);

        const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
        if (mangaFilter.antiMoire.enabled && mangaFilter.antiMoire.sharpenEnabled) {
            applyCpuUnsharpMask(
                imageData.data,
                targetWidth,
                targetHeight,
                mangaFilter.antiMoire.sharpenAmount,
                mangaFilter.antiMoire.sharpenRadius,
                mangaFilter.antiMoire.sharpenThreshold,
            );
        }
        throwIfAborted(signal);
        applyCpuColorFilters(imageData.data, mangaFilter, customFilter, signal);
        ctx.putImageData(imageData, 0, 0);

        const blob = await encodeCanvas(canvas);
        return { blob, width: targetWidth, height: targetHeight, renderer: 'canvas2d' };
    }
}

function interpolationMode(mode: string): number {
    switch (mode) {
        case 'spline36':
            return 1;
        case 'mitchell':
            return 2;
        case 'bicubic':
            return 3;
        case 'bilinear':
            return 4;
        default:
            return 0;
    }
}

function basicNumber(
    filter: ReaderCustomFilterLike,
    key: 'brightness' | 'contrast' | 'saturate' | 'hue',
    fallback: number,
): number {
    const entry = filter[key] as { value?: unknown; enabled?: unknown } | undefined;
    if (!entry || entry.enabled !== true) return fallback;
    const value = Number(entry.value);
    return Number.isFinite(value) ? value : fallback;
}

function buildColorUniforms(
    mangaFilter: ReaderMangaFilter,
    customFilter: ReaderCustomFilterLike,
): Record<string, UniformValue> {
    const level = mangaFilter.level;
    const hsv = mangaFilter.hsv;
    const select = mangaFilter.colorSelect;
    const mono = mangaFilter.monochrome;
    const tone = mangaFilter.colorTone;
    return {
        uLevel: [level.black, level.white, level.center, level.minimum],
        uLevelMax: level.maximum,
        uLevelEnabled: level.enabled ? 1 : 0,
        uHsv: [hsv.hue, hsv.saturation, hsv.value],
        uHsvEnabled: hsv.enabled ? 1 : 0,
        uSelect: [select.hue, select.range, select.curve],
        uSelectEnabled: select.enabled ? 1 : 0,
        uMonoTint: hexToRgb(mono.tintColor),
        uMonoIntensity: mono.intensity,
        uMonoEnabled: mono.enabled ? 1 : 0,
        uToneDark: hexToRgb(tone.darkColor),
        uToneLight: hexToRgb(tone.lightColor),
        uToneAmount: tone.toneAmount,
        uToneDesat: tone.desaturation,
        uToneEnabled: tone.enabled ? 1 : 0,
        uBasicA: [
            basicNumber(customFilter, 'brightness', 100),
            basicNumber(customFilter, 'contrast', 100),
            basicNumber(customFilter, 'saturate', 100),
            basicNumber(customFilter, 'hue', 0),
        ],
        uBasicB: [
            customFilter.sepia ? 1 : 0,
            customFilter.grayscale ? 1 : 0,
            customFilter.invert ? 1 : 0,
            0,
        ],
    };
}

function frac(value: number): number {
    return value - Math.floor(value);
}

function applyCpuUnsharpMask(
    data: Uint8ClampedArray,
    width: number,
    height: number,
    amount: number,
    radius: number,
    threshold: number,
): void {
    if (amount <= 0 || width <= 0 || height <= 0) return;
    const count = width * height;
    const luma = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
        const offset = index * 4;
        luma[index] =
            (0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2]) / 255;
    }

    const sigma = Math.max(0.5, radius);
    const kernelRadius = Math.min(6, Math.max(1, Math.ceil(sigma * 2)));
    const kernel: number[] = [];
    let kernelSum = 0;
    for (let dy = -kernelRadius; dy <= kernelRadius; dy += 1) {
        for (let dx = -kernelRadius; dx <= kernelRadius; dx += 1) {
            const weight = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
            kernel.push(weight);
            kernelSum += weight;
        }
    }

    const blurred = new Float32Array(count);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            let sum = 0;
            let cursor = 0;
            for (let dy = -kernelRadius; dy <= kernelRadius; dy += 1) {
                const sampleY = Math.min(height - 1, Math.max(0, y + dy));
                for (let dx = -kernelRadius; dx <= kernelRadius; dx += 1) {
                    const sampleX = Math.min(width - 1, Math.max(0, x + dx));
                    sum += luma[sampleY * width + sampleX] * kernel[cursor];
                    cursor += 1;
                }
            }
            blurred[y * width + x] = sum / kernelSum;
        }
    }

    const gain = amount / 100;
    const cutoff = threshold / 255;
    for (let index = 0; index < count; index += 1) {
        const delta = luma[index] - blurred[index];
        if (Math.abs(delta) <= cutoff) continue;
        const adjustment = delta * gain * 255;
        const offset = index * 4;
        data[offset] = data[offset] + adjustment;
        data[offset + 1] = data[offset + 1] + adjustment;
        data[offset + 2] = data[offset + 2] + adjustment;
    }
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
    const maximum = Math.max(r, g, b);
    const minimum = Math.min(r, g, b);
    const delta = maximum - minimum;
    let hue = 0;
    if (delta > 1e-10) {
        if (maximum === r) hue = ((g - b) / delta) % 6;
        else if (maximum === g) hue = (b - r) / delta + 2;
        else hue = (r - g) / delta + 4;
        hue /= 6;
        if (hue < 0) hue += 1;
    }
    return [hue, maximum > 1e-10 ? delta / maximum : 0, maximum];
}

function hsvToRgb(hue: number, saturation: number, value: number): [number, number, number] {
    const wrapped = frac(hue + 1);
    const sector = Math.floor(wrapped * 6);
    const fraction = wrapped * 6 - sector;
    const p = value * (1 - saturation);
    const q = value * (1 - fraction * saturation);
    const t = value * (1 - (1 - fraction) * saturation);
    switch (((sector % 6) + 6) % 6) {
        case 0:
            return [value, t, p];
        case 1:
            return [q, value, p];
        case 2:
            return [p, value, t];
        case 3:
            return [p, q, value];
        case 4:
            return [t, p, value];
        default:
            return [value, p, q];
    }
}

function applyCpuHsv(
    r: number,
    g: number,
    b: number,
    hue: number,
    saturation: number,
    value: number,
): [number, number, number] {
    const hsv = rgbToHsv(r, g, b);
    hsv[0] = frac(hsv[0] + hue / 360 + 1);
    const sat = saturation / 100;
    hsv[1] = sat >= 0 ? hsv[1] + (1 - hsv[1]) * sat : hsv[1] * (1 + sat);
    const val = value / 100;
    hsv[2] = val >= 0 ? hsv[2] + (1 - hsv[2]) * val : hsv[2] * (1 + val);
    return hsvToRgb(clamp(hsv[0], 0, 1), clamp(hsv[1], 0, 1), clamp(hsv[2], 0, 1));
}

function applyCpuColorSelect(
    r: number,
    g: number,
    b: number,
    hue: number,
    range: number,
    curve: number,
): [number, number, number] {
    const hsv = rgbToHsv(r, g, b);
    const distance = Math.abs(frac(frac(hue / 360 - hsv[0] + 1) + 0.5) - 0.5);
    const radius = clamp(
        (Math.PI * (distance - (range / 100) * 0.5)) / Math.max(curve, 1e-4),
        0,
        Math.PI,
    );
    hsv[1] *= Math.cos(radius) * 0.5 + 0.5;
    return hsvToRgb(hsv[0], clamp(hsv[1], 0, 1), hsv[2]);
}

function applyCpuColorTone(
    r: number,
    g: number,
    b: number,
    dark: [number, number, number],
    light: [number, number, number],
    amount: number,
    desaturation: number,
): [number, number, number] {
    const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const desat = clamp(desaturation / 100, 0, 1);
    const baseR = r + (gray - r) * desat;
    const baseG = g + (gray - g) * desat;
    const baseB = b + (gray - b) * desat;
    const mixAmount = clamp(amount / 100, 0, 1);
    const toneR = dark[0] + (light[0] - dark[0]) * gray;
    const toneG = dark[1] + (light[1] - dark[1]) * gray;
    const toneB = dark[2] + (light[2] - dark[2]) * gray;
    return [
        baseR + (toneR - baseR) * mixAmount,
        baseG + (toneG - baseG) * mixAmount,
        baseB + (toneB - baseB) * mixAmount,
    ];
}

function applyCpuBasic(
    r: number,
    g: number,
    b: number,
    brightness: number,
    contrast: number,
    saturation: number,
    hueDegrees: number,
    sepia: boolean,
    grayscale: boolean,
    invert: boolean,
): [number, number, number] {
    let red = r * (brightness / 100);
    let green = g * (brightness / 100);
    let blue = b * (brightness / 100);

    const contrastFactor = contrast / 100;
    red = (red - 0.5) * contrastFactor + 0.5;
    green = (green - 0.5) * contrastFactor + 0.5;
    blue = (blue - 0.5) * contrastFactor + 0.5;

    let gray = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    const saturationFactor = saturation / 100;
    red = gray + (red - gray) * saturationFactor;
    green = gray + (green - gray) * saturationFactor;
    blue = gray + (blue - gray) * saturationFactor;

    const angle = (hueDegrees * Math.PI) / 180;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const matrix = [
        0.213 + cosA * 0.787 - sinA * 0.213,
        0.715 - cosA * 0.715 - sinA * 0.715,
        0.072 - cosA * 0.072 + sinA * 0.928,
        0.213 - cosA * 0.213 + sinA * 0.143,
        0.715 + cosA * 0.285 + sinA * 0.14,
        0.072 - cosA * 0.072 - sinA * 0.283,
        0.213 - cosA * 0.213 - sinA * 0.787,
        0.715 - cosA * 0.715 + sinA * 0.715,
        0.072 + cosA * 0.928 + sinA * 0.072,
    ];
    const rotatedR = matrix[0] * red + matrix[1] * green + matrix[2] * blue;
    const rotatedG = matrix[3] * red + matrix[4] * green + matrix[5] * blue;
    const rotatedB = matrix[6] * red + matrix[7] * green + matrix[8] * blue;
    red = rotatedR;
    green = rotatedG;
    blue = rotatedB;

    if (sepia) {
        const sepiaR = 0.393 * red + 0.769 * green + 0.189 * blue;
        const sepiaG = 0.349 * red + 0.686 * green + 0.168 * blue;
        const sepiaB = 0.272 * red + 0.534 * green + 0.131 * blue;
        red = sepiaR;
        green = sepiaG;
        blue = sepiaB;
    }
    if (grayscale) {
        gray = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        red = gray;
        green = gray;
        blue = gray;
    }
    if (invert) {
        red = 1 - red;
        green = 1 - green;
        blue = 1 - blue;
    }
    return [clamp(red, 0, 1), clamp(green, 0, 1), clamp(blue, 0, 1)];
}

function applyCpuColorFilters(
    data: Uint8ClampedArray,
    mangaFilter: ReaderMangaFilter,
    customFilter: ReaderCustomFilterLike,
    signal: AbortSignal,
): void {
    const level = mangaFilter.level;
    const levelLut = level.enabled ? computeLevelCurveLUT(level, 256) : null;
    const hsv = mangaFilter.hsv;
    const select = mangaFilter.colorSelect;
    const mono = mangaFilter.monochrome;
    const tone = mangaFilter.colorTone;
    const monoTint = hexToRgb(mono.tintColor);
    const toneDark = hexToRgb(tone.darkColor);
    const toneLight = hexToRgb(tone.lightColor);
    const brightness = basicNumber(customFilter, 'brightness', 100);
    const contrast = basicNumber(customFilter, 'contrast', 100);
    const saturation = basicNumber(customFilter, 'saturate', 100);
    const hue = basicNumber(customFilter, 'hue', 0);
    const sepia = customFilter.sepia === true;
    const grayscale = customFilter.grayscale === true;
    const invert = customFilter.invert === true;

    for (let index = 0; index < data.length; index += 4) {
        if ((index & 0xffff) === 0) throwIfAborted(signal);
        let r = data[index] / 255;
        let g = data[index + 1] / 255;
        let b = data[index + 2] / 255;

        if (levelLut) {
            r = levelLut[data[index]];
            g = levelLut[data[index + 1]];
            b = levelLut[data[index + 2]];
        }

        if (hsv.enabled) {
            [r, g, b] = applyCpuHsv(r, g, b, hsv.hue, hsv.saturation, hsv.value);
        }
        if (select.enabled) {
            [r, g, b] = applyCpuColorSelect(r, g, b, select.hue, select.range, select.curve);
        }
        if (mono.enabled) {
            const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            const amount = clamp(mono.intensity / 100, 0, 1);
            r += (luma * monoTint[0] - r) * amount;
            g += (luma * monoTint[1] - g) * amount;
            b += (luma * monoTint[2] - b) * amount;
        }
        if (tone.enabled) {
            [r, g, b] = applyCpuColorTone(
                r,
                g,
                b,
                toneDark,
                toneLight,
                tone.toneAmount,
                tone.desaturation,
            );
        }

        [r, g, b] = applyCpuBasic(
            r,
            g,
            b,
            brightness,
            contrast,
            saturation,
            hue,
            sepia,
            grayscale,
            invert,
        );

        data[index] = r * 255;
        data[index + 1] = g * 255;
        data[index + 2] = b * 255;
    }
}

export const WebGLFilterRenderer = new WebGLFilterRendererImpl();
export { WebGLFilterRendererImpl };

