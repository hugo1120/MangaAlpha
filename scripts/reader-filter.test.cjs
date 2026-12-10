'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const FILTER_TYPES = pathToFileURL(
  path.join(__dirname, '..', 'web/reader/host/ReaderFilterTypes.ts')
).href;

function loadFilterTypes() {
  return import(FILTER_TYPES);
}

const LEVEL_LIMITS = { enabled: true, black: 0, white: 100, center: 50, minimum: 0, maximum: 100 };

test('reader filter: Level bias and channel formula follow NeeView', async () => {
  const { computeLevelBias, evaluateLevelChannel, computeLevelCurveLUT } = await loadFilterTypes();

  assert.ok(Math.abs(computeLevelBias(0.5, 0.5) - 0.5) < 1e-12);
  assert.ok(Math.abs(computeLevelBias(0.5, 0) - 0) < 1e-12);
  assert.ok(Math.abs(computeLevelBias(0.5, 1) - 1) < 1e-12);

  for (const center of [0.05, 0.25, 0.5, 0.75, 0.95]) {
    let previous = -1;
    for (let step = 0; step <= 100; step += 1) {
      const value = computeLevelBias(center, step / 100);
      assert.ok(value >= previous - 1e-9, `bias must be monotonic for center=${center}`);
      assert.ok(value >= 0 && value <= 1 + 1e-9);
      previous = value;
    }
  }

  assert.ok(Math.abs(evaluateLevelChannel(0, LEVEL_LIMITS) - 0) < 1e-9);
  assert.ok(Math.abs(evaluateLevelChannel(1, LEVEL_LIMITS) - 1) < 1e-9);
  assert.ok(Math.abs(evaluateLevelChannel(0.5, LEVEL_LIMITS) - 0.5) < 1e-9);

  const clipped = { ...LEVEL_LIMITS, black: 20, white: 80 };
  assert.ok(Math.abs(evaluateLevelChannel(0.2, clipped) - 0) < 1e-9);
  assert.ok(Math.abs(evaluateLevelChannel(0.8, clipped) - 1) < 1e-9);

  const ranged = { ...LEVEL_LIMITS, minimum: 10, maximum: 90 };
  assert.ok(Math.abs(evaluateLevelChannel(0, ranged) - 0.1) < 1e-9);
  assert.ok(Math.abs(evaluateLevelChannel(1, ranged) - 0.9) < 1e-9);

  const lut = computeLevelCurveLUT(LEVEL_LIMITS, 65);
  assert.equal(lut.length, 65);
  assert.ok(Math.abs(lut[0] - 0) < 1e-9);
  assert.ok(Math.abs(lut[lut.length - 1] - 1) < 1e-9);
  for (let index = 1; index < lut.length; index += 1) {
    assert.ok(lut[index] >= lut[index - 1] - 1e-9, 'identity level LUT must be monotonic');
  }
});

test('reader filter: sanitizeMangaFilter clamps ranges and enforces level ordering', async () => {
  const { sanitizeMangaFilter, DEFAULT_MANGA_FILTER, MANGA_FILTER_LIMITS } = await loadFilterTypes();

  assert.deepEqual(sanitizeMangaFilter(undefined), DEFAULT_MANGA_FILTER);
  assert.deepEqual(sanitizeMangaFilter({}), DEFAULT_MANGA_FILTER);

  const sanitized = sanitizeMangaFilter({
    antiMoire: {
      enabled: 'yes',
      interpolation: 'nearest',
      descreen: 999,
      dotKeep: 1,
      sharpenEnabled: null,
      sharpenAmount: -50,
      sharpenRadius: 99,
      sharpenThreshold: 999,
    },
    level: {
      enabled: true,
      black: 100,
      white: 0,
      center: -20,
      minimum: 95,
      maximum: 0,
    },
    monochrome: { enabled: true, intensity: 999, tintColor: 'red' },
    colorTone: { enabled: true, darkColor: '#GGGGGG', lightColor: '#ABCDEF', toneAmount: -5, desaturation: 500 },
    hsv: { enabled: true, hue: -999, saturation: 999, value: -999 },
    colorSelect: { enabled: true, hue: 999, range: -5, curve: 0 },
  });

  assert.equal(sanitized.antiMoire.enabled, false);
  assert.equal(sanitized.antiMoire.interpolation, 'lanczos3');
  assert.equal(sanitized.antiMoire.descreen, MANGA_FILTER_LIMITS.antiMoire.descreen.max);
  assert.equal(sanitized.antiMoire.dotKeep, false);
  assert.equal(sanitized.antiMoire.sharpenEnabled, true);
  assert.equal(sanitized.antiMoire.sharpenAmount, MANGA_FILTER_LIMITS.antiMoire.sharpenAmount.min);
  assert.equal(sanitized.antiMoire.sharpenRadius, MANGA_FILTER_LIMITS.antiMoire.sharpenRadius.max);
  assert.equal(sanitized.antiMoire.sharpenThreshold, MANGA_FILTER_LIMITS.antiMoire.sharpenThreshold.max);

  assert.ok(sanitized.level.white >= sanitized.level.black + 5);
  assert.ok(sanitized.level.maximum >= sanitized.level.minimum + 1);
  assert.equal(sanitized.level.center, MANGA_FILTER_LIMITS.level.center.min);

  assert.equal(sanitized.monochrome.intensity, 100);
  assert.equal(sanitized.monochrome.tintColor, '#ffffff');
  assert.equal(sanitized.colorTone.darkColor, DEFAULT_MANGA_FILTER.colorTone.darkColor);
  assert.equal(sanitized.colorTone.lightColor, '#abcdef');
  assert.equal(sanitized.colorTone.toneAmount, 0);
  assert.equal(sanitized.colorTone.desaturation, 100);
  assert.equal(sanitized.hsv.hue, MANGA_FILTER_LIMITS.hsv.hue.min);
  assert.equal(sanitized.hsv.saturation, MANGA_FILTER_LIMITS.hsv.saturation.max);
  assert.equal(sanitized.hsv.value, MANGA_FILTER_LIMITS.hsv.value.min);
  assert.equal(sanitized.colorSelect.hue, MANGA_FILTER_LIMITS.colorSelect.hue.max);
  assert.equal(sanitized.colorSelect.range, MANGA_FILTER_LIMITS.colorSelect.range.min);
  assert.equal(sanitized.colorSelect.curve, MANGA_FILTER_LIMITS.colorSelect.curve.min);

  const inverted = sanitizeMangaFilter({ level: { black: 90, white: 10 } });
  assert.ok(inverted.level.white >= inverted.level.black + 5);
  assert.ok(inverted.level.black >= 0 && inverted.level.black <= 95);

  const tinyRange = sanitizeMangaFilter({ level: { minimum: 95, maximum: 5 } });
  assert.ok(tinyRange.level.maximum >= tinyRange.level.minimum + 1);
});

test('reader filter: hasActiveAdvancedFilter keeps the zero-cost CSS fast path', async () => {
  const { hasActiveAdvancedFilter, DEFAULT_MANGA_FILTER, sanitizeMangaFilter } = await loadFilterTypes();

  assert.equal(hasActiveAdvancedFilter(), false);
  assert.equal(hasActiveAdvancedFilter(null), false);
  assert.equal(hasActiveAdvancedFilter(DEFAULT_MANGA_FILTER), false);

  for (const moduleName of ['antiMoire', 'level', 'monochrome', 'colorTone', 'hsv', 'colorSelect']) {
    const enabled = sanitizeMangaFilter({
      ...DEFAULT_MANGA_FILTER,
      [moduleName]: { ...DEFAULT_MANGA_FILTER[moduleName], enabled: true },
    });
    assert.equal(hasActiveAdvancedFilter(enabled), true, `${moduleName} must activate the bake path`);
  }

  const basicOnly = {
    ...DEFAULT_MANGA_FILTER,
    brightness: { value: 130, enabled: true },
    sepia: true,
  };
  assert.equal(hasActiveAdvancedFilter(basicOnly), false);
});

test('reader filter: cache signature is stable and excludes rgba/disabled stages', async () => {
  const { getMangaFilterSignature, DEFAULT_MANGA_FILTER, sanitizeMangaFilter } = await loadFilterTypes();

  assert.equal(getMangaFilterSignature(DEFAULT_MANGA_FILTER), 'none');
  assert.equal(getMangaFilterSignature({ mangaFilter: DEFAULT_MANGA_FILTER }), 'none');

  const antiMoire = sanitizeMangaFilter({
    ...DEFAULT_MANGA_FILTER,
    antiMoire: { ...DEFAULT_MANGA_FILTER.antiMoire, enabled: true, descreen: 35 },
  });
  const antiMoireSignature = getMangaFilterSignature(antiMoire);
  assert.equal(antiMoireSignature, getMangaFilterSignature({ mangaFilter: antiMoire }));
  assert.equal(antiMoireSignature, getMangaFilterSignature({ ...antiMoire }));
  assert.match(antiMoireSignature, /^am:lanczos3:35:/);

  const rgbaOnly = {
    mangaFilter: DEFAULT_MANGA_FILTER,
    rgba: { value: { r: 20, g: 30, b: 40, a: 50 }, enabled: true },
  };
  assert.equal(getMangaFilterSignature(rgbaOnly), 'none');

  const disabledTweak = sanitizeMangaFilter({
    ...DEFAULT_MANGA_FILTER,
    antiMoire: { ...DEFAULT_MANGA_FILTER.antiMoire, enabled: false, descreen: 90 },
  });
  assert.equal(getMangaFilterSignature(disabledTweak), 'none');

  const basicDisabled = {
    mangaFilter: DEFAULT_MANGA_FILTER,
    brightness: { value: 180, enabled: false },
  };
  assert.equal(getMangaFilterSignature(basicDisabled), 'none');

  const basicEnabled = {
    mangaFilter: DEFAULT_MANGA_FILTER,
    brightness: { value: 180, enabled: true },
    rgba: { value: { r: 1, g: 2, b: 3, a: 4 }, enabled: true },
  };
  assert.equal(getMangaFilterSignature(basicEnabled), 'b:180');

  const changed = sanitizeMangaFilter({
    ...antiMoire,
    antiMoire: { ...antiMoire.antiMoire, sharpenAmount: 60 },
  });
  assert.notEqual(getMangaFilterSignature(changed), antiMoireSignature);
  assert.equal(getMangaFilterSignature(changed), getMangaFilterSignature(changed));
});

test('reader filter: presets are valid, sanitized and expose the expected values', async () => {
  const {
    MANGA_FILTER_PRESETS,
    MANGA_FILTER_PRESET_LIST,
    sanitizeMangaFilter,
    DEFAULT_MANGA_FILTER,
    matchMangaFilterPreset,
  } = await loadFilterTypes();

  const ids = MANGA_FILTER_PRESET_LIST.map((preset) => preset.id);
  assert.deepEqual(ids, ['reset', 'pureAntiMoire', 'antiMoire', 'strongDescreen', 'bwClean', 'warmPaper', 'nightSoft']);
  assert.deepEqual(
    MANGA_FILTER_PRESET_LIST.map((preset) => preset.id),
    Object.keys(MANGA_FILTER_PRESETS)
  );

  for (const preset of MANGA_FILTER_PRESET_LIST) {
    assert.deepEqual(sanitizeMangaFilter(preset.filter), preset.filter, `${preset.id} must already be sanitized`);
    assert.ok(preset.label.length > 0);
  }

  assert.deepEqual(MANGA_FILTER_PRESETS.reset.filter, DEFAULT_MANGA_FILTER);

  const pure = MANGA_FILTER_PRESETS.pureAntiMoire.filter;
  assert.equal(MANGA_FILTER_PRESETS.pureAntiMoire.label, '纯净抗撞网');
  assert.equal(pure.antiMoire.enabled, true);
  assert.equal(pure.antiMoire.interpolation, 'mitchell');
  assert.equal(pure.antiMoire.descreen, 0);
  assert.equal(pure.antiMoire.sharpenEnabled, false);
  assert.equal(pure.level.enabled, false);
  assert.equal(pure.monochrome.enabled, false);
  assert.equal(pure.colorTone.enabled, false);
  assert.equal(pure.hsv.enabled, false);
  assert.equal(pure.colorSelect.enabled, false);

  const antiMoire = MANGA_FILTER_PRESETS.antiMoire.filter;
  assert.equal(antiMoire.antiMoire.enabled, true);
  assert.equal(antiMoire.antiMoire.interpolation, 'lanczos3');
  assert.equal(antiMoire.antiMoire.descreen, 25);
  assert.equal(antiMoire.antiMoire.sharpenAmount, 45);
  assert.equal(antiMoire.antiMoire.sharpenRadius, 1.2);
  assert.equal(antiMoire.antiMoire.sharpenThreshold, 4);

  const strong = MANGA_FILTER_PRESETS.strongDescreen.filter;
  assert.equal(strong.antiMoire.enabled, true);
  assert.equal(strong.antiMoire.interpolation, 'mitchell');
  assert.equal(strong.antiMoire.descreen, 55);
  assert.equal(strong.antiMoire.sharpenAmount, 35);
  assert.equal(strong.antiMoire.sharpenRadius, 1.4);
  assert.equal(strong.antiMoire.sharpenThreshold, 6);
  assert.equal(strong.level.enabled, true);
  assert.equal(strong.level.black, 4);
  assert.equal(strong.level.white, 96);

  const bw = MANGA_FILTER_PRESETS.bwClean.filter;
  assert.equal(bw.antiMoire.enabled, true);
  assert.equal(bw.level.enabled, true);
  assert.equal(bw.level.black, 10);
  assert.equal(bw.level.white, 90);
  assert.equal(bw.monochrome.enabled, true);
  assert.equal(bw.monochrome.intensity, 100);
  assert.equal(bw.monochrome.tintColor, '#ffffff');

  const warm = MANGA_FILTER_PRESETS.warmPaper.filter;
  assert.equal(warm.colorTone.enabled, true);
  assert.equal(warm.colorTone.darkColor, '#1f1b16');
  assert.equal(warm.colorTone.lightColor, '#f2ead9');
  assert.equal(warm.colorTone.toneAmount, 55);
  assert.equal(warm.colorTone.desaturation, 85);
  assert.equal(warm.antiMoire.enabled, true);

  const night = MANGA_FILTER_PRESETS.nightSoft.filter;
  assert.equal(night.level.enabled, true);
  assert.equal(night.level.black, 0);
  assert.equal(night.level.white, 100);
  assert.equal(night.level.center, 48);
  assert.equal(night.level.minimum, 4);
  assert.equal(night.level.maximum, 84);
  assert.equal(night.antiMoire.enabled, true);

  assert.equal(matchMangaFilterPreset(DEFAULT_MANGA_FILTER), 'reset');
  assert.equal(matchMangaFilterPreset(pure), 'pureAntiMoire');
  assert.equal(matchMangaFilterPreset(antiMoire), 'antiMoire');
  assert.equal(matchMangaFilterPreset(strong), 'strongDescreen');
  assert.equal(matchMangaFilterPreset(warm), 'warmPaper');
  assert.equal(matchMangaFilterPreset(night), 'nightSoft');
});

// ---------------------------------------------------------------------------
// Target layout parity with upstream ReaderPager.utils / ReaderSettings.
// ---------------------------------------------------------------------------

const FILTER_RENDERER = pathToFileURL(
  path.join(__dirname, '..', 'web/reader/host/WebGLFilterRenderer.ts')
).href;

const PAGE_SCALE = { WIDTH: 0, HEIGHT: 1, SCREEN: 2, ORIGINAL: 3 };
const READING_MODE = {
  SINGLE_PAGE: 0,
  DOUBLE_PAGE: 1,
  CONTINUOUS_VERTICAL: 2,
  CONTINUOUS_HORIZONTAL: 3,
  WEBTOON: 4,
};
const MAX_DIMENSION = 8192;
const MAX_PIXELS = 32_000_000;

function loadRenderer() {
  return import(FILTER_RENDERER);
}

async function computeSize(overrides = {}) {
  const { computeTargetFilterSize } = await loadFilterTypes();
  const {
    sourceWidth = 800,
    sourceHeight = 1200,
    pageScaleMode = PAGE_SCALE.WIDTH,
    readingMode = READING_MODE.SINGLE_PAGE,
    doublePage = false,
    readerWidth,
    shouldStretchPage = false,
    viewport = { width: 1000, height: 800 },
    devicePixelRatio = 2,
    options = {},
  } = overrides;
  return computeTargetFilterSize(
    sourceWidth,
    sourceHeight,
    pageScaleMode,
    readingMode,
    doublePage,
    readerWidth,
    shouldStretchPage,
    0,
    0,
    viewport,
    devicePixelRatio,
    options,
  );
}

function assertBudget(size, sourceWidth, sourceHeight, extra = '') {
  assert.ok(size.width >= 1 && size.height >= 1, `positive size ${extra}`);
  assert.ok(size.width <= MAX_DIMENSION, `width <= 8192 ${extra}: ${size.width}`);
  assert.ok(size.height <= MAX_DIMENSION, `height <= 8192 ${extra}: ${size.height}`);
  assert.ok(size.width * size.height <= MAX_PIXELS, `pixels <= 32M ${extra}: ${size.width}x${size.height}`);
  if (sourceWidth) assert.ok(size.width <= sourceWidth, `width <= source ${extra}: ${size.width} > ${sourceWidth}`);
  if (sourceHeight) assert.ok(size.height <= sourceHeight, `height <= source ${extra}: ${size.height} > ${sourceHeight}`);
}

test('reader filter: WIDTH respects reader width without shouldStretchPage override', async () => {
  const noStretch = await computeSize({ shouldStretchPage: false });
  assertBudget(noStretch, 800, 1200, 'width/no-stretch');
  assert.deepEqual({ width: noStretch.width, height: noStretch.height }, { width: 800, height: 1200 });

  const stretched = await computeSize({ shouldStretchPage: true });
  assert.deepEqual({ width: stretched.width, height: stretched.height }, { width: 2000, height: 3000 });

  const halfWidth = await computeSize({
    shouldStretchPage: true,
    readerWidth: { value: 50, enabled: true },
  });
  assert.deepEqual({ width: halfWidth.width, height: halfWidth.height }, { width: 1000, height: 1500 });

  // Reader width is WIDTH/SCREEN-only; HEIGHT must ignore it.
  const heightIgnoringWidth = await computeSize({
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: true,
    readerWidth: { value: 40, enabled: true },
  });
  const heightPlain = await computeSize({
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: true,
  });
  assert.deepEqual(heightIgnoringWidth, heightPlain);
  assert.equal(heightIgnoringWidth.width, 1067);
  assert.equal(heightIgnoringWidth.height, 1601);
});

test('reader filter: HEIGHT / SCREEN / ORIGINAL follow the upstream scale modes', async () => {
  const heightStretched = await computeSize({
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: true,
  });
  assert.equal(heightStretched.width, 1067);
  assert.equal(heightStretched.height, 1601);

  const heightShrunk = await computeSize({
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: false,
  });
  assert.deepEqual({ width: heightShrunk.width, height: heightShrunk.height }, { width: 800, height: 1200 });

  const screenStretched = await computeSize({
    pageScaleMode: PAGE_SCALE.SCREEN,
    shouldStretchPage: true,
  });
  assert.equal(screenStretched.width, 1067);
  assert.equal(screenStretched.height, 1601);

  const screenHalf = await computeSize({
    pageScaleMode: PAGE_SCALE.SCREEN,
    shouldStretchPage: true,
    readerWidth: { value: 50, enabled: true },
  });
  assert.deepEqual({ width: screenHalf.width, height: screenHalf.height }, { width: 1000, height: 1500 });

  const original = await computeSize({
    pageScaleMode: PAGE_SCALE.ORIGINAL,
    shouldStretchPage: true,
    devicePixelRatio: 3,
  });
  // ORIGINAL returns `{}` in CSS (`naturalWidth` CSS px), so baking must stay
  // at 1:1 source pixels even on Retina screens instead of enlarging visually.
  assert.deepEqual({ width: original.width, height: original.height }, { width: 800, height: 1200 });
  assert.equal(original.devicePixelRatio, 3);
});

test('reader filter: DOUBLE_PAGE halves the WIDTH slot and vertical modes keep pageScaleMode', async () => {
  const single = await computeSize({ shouldStretchPage: true });
  const double = await computeSize({ shouldStretchPage: true, doublePage: true });
  assert.equal(double.width * 2, single.width);
  assert.equal(double.height * 2, single.height);

  const webtoonHeight = await computeSize({
    readingMode: READING_MODE.WEBTOON,
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: true,
  });
  assert.equal(webtoonHeight.width, 1067);
  assert.equal(webtoonHeight.height, 1601);

  const continuousOriginal = await computeSize({
    readingMode: READING_MODE.CONTINUOUS_VERTICAL,
    pageScaleMode: PAGE_SCALE.ORIGINAL,
    shouldStretchPage: true,
  });
  assert.deepEqual(
    { width: continuousOriginal.width, height: continuousOriginal.height },
    { width: 800, height: 1200 },
  );

  const webtoonHalf = await computeSize({
    readingMode: READING_MODE.WEBTOON,
    pageScaleMode: PAGE_SCALE.WIDTH,
    shouldStretchPage: true,
    readerWidth: { value: 50, enabled: true },
  });
  assert.equal(webtoonHalf.width, 1000);
});

test('reader filter: every scale mode is capped for a 1200x60000 strip with anti-moire on or off', async () => {
  for (const antiMoireEnabled of [true, false]) {
    for (const pageScaleMode of Object.values(PAGE_SCALE)) {
      for (const readingMode of [
        READING_MODE.SINGLE_PAGE,
        READING_MODE.CONTINUOUS_VERTICAL,
        READING_MODE.WEBTOON,
      ]) {
        for (const shouldStretchPage of [true, false]) {
          const size = await computeSize({
            sourceWidth: 1200,
            sourceHeight: 60000,
            pageScaleMode,
            readingMode,
            shouldStretchPage,
            options: { antiMoireEnabled },
          });
          assert.ok(size.width <= MAX_DIMENSION, `strip width ${size.width}`);
          assert.ok(size.height <= MAX_DIMENSION, `strip height ${size.height}`);
          assert.ok(size.width * size.height <= MAX_PIXELS, `strip pixels ${size.width}x${size.height}`);
          assert.ok(size.width >= 1 && size.height >= 1);
        }
      }
    }
  }
});

test('reader filter: 3x flagship phone aligns 1:1 physical pixels and preserves aspect ratio', async () => {
  const mobile3x = await computeSize({
    sourceWidth: 1600,
    sourceHeight: 2264,
    pageScaleMode: PAGE_SCALE.WIDTH,
    viewport: { width: 390, height: 844 },
    devicePixelRatio: 3,
    shouldStretchPage: false,
  });
  assert.equal(mobile3x.devicePixelRatio, 3);
  assert.equal(mobile3x.width, 1170);
  assert.equal(mobile3x.height, Math.round((1170 * 2264) / 1600));
  const sourceAspect = 1600 / 2264;
  const targetAspect = mobile3x.width / mobile3x.height;
  assert.ok(Math.abs(targetAspect - sourceAspect) < 0.001, `aspect drift: ${targetAspect} vs ${sourceAspect}`);

  // DPR > 3 is still capped at 3.0.
  const mobile4x = await computeSize({
    sourceWidth: 2400,
    sourceHeight: 3600,
    pageScaleMode: PAGE_SCALE.WIDTH,
    viewport: { width: 390, height: 844 },
    devicePixelRatio: 4,
    shouldStretchPage: false,
  });
  assert.equal(mobile4x.devicePixelRatio, 3);
  assert.equal(mobile4x.width, 1170);
  assert.equal(mobile4x.height, 1755);

  // Odd-ratio pages keep exact proportional height without 8px phase distortion.
  const oddRatio = await computeSize({
    sourceWidth: 1417,
    sourceHeight: 2013,
    pageScaleMode: PAGE_SCALE.WIDTH,
    viewport: { width: 393, height: 852 },
    devicePixelRatio: 3,
    shouldStretchPage: false,
  });
  assert.equal(oddRatio.width, 1179);
  assert.equal(oddRatio.height, Math.round((1179 * 2013) / 1417));
});

test('reader filter: dotKeep and !shouldStretchPage never exceed source dimensions', async () => {
  const dotKeep = await computeSize({
    sourceWidth: 400,
    sourceHeight: 300,
    viewport: { width: 2000, height: 2000 },
    shouldStretchPage: true,
    options: { dotKeep: true },
  });
  assertBudget(dotKeep, 400, 300, 'dotKeep');
  assert.deepEqual({ width: dotKeep.width, height: dotKeep.height }, { width: 400, height: 300 });

  const tiny = await computeSize({
    sourceWidth: 12,
    sourceHeight: 10,
    shouldStretchPage: false,
    options: { antiMoireEnabled: false },
  });
  assert.deepEqual({ width: tiny.width, height: tiny.height }, { width: 12, height: 10 });

  const smallerThanEight = await computeSize({
    sourceWidth: 5,
    sourceHeight: 5,
    options: { antiMoireEnabled: false },
  });
  assert.deepEqual({ width: smallerThanEight.width, height: smallerThanEight.height }, { width: 5, height: 5 });
});

test('reader filter: anti-moire off still honours the dimension and pixel budget', async () => {
  const longStrip = await computeSize({
    sourceWidth: 1200,
    sourceHeight: 60000,
    shouldStretchPage: true,
    options: { antiMoireEnabled: false },
  });
  assert.ok(longStrip.width <= MAX_DIMENSION);
  assert.ok(longStrip.height <= MAX_DIMENSION);
  assert.ok(longStrip.width * longStrip.height <= MAX_PIXELS);

  const square = await computeSize({
    sourceWidth: 20000,
    sourceHeight: 20000,
    options: { antiMoireEnabled: false },
  });
  assert.ok(square.width <= MAX_DIMENSION);
  assert.ok(square.height <= MAX_DIMENSION);
  assert.ok(square.width * square.height <= MAX_PIXELS);

  const normal = await computeSize({
    sourceWidth: 800,
    sourceHeight: 1200,
    shouldStretchPage: true,
    options: { antiMoireEnabled: false },
  });
  assert.deepEqual({ width: normal.width, height: normal.height }, { width: 800, height: 1200 });
});

// ---------------------------------------------------------------------------
// Color math parity with NeeView HsvEffect.fx / ColorSelectEffect.fx.
// ---------------------------------------------------------------------------

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function rgbToHsvRef(r, g, b) {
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

function hsvToRgbRef(hue, saturation, value) {
  const wrapped = hue - Math.floor(hue);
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

function hsvEffectRef(r, g, b, hue, saturation, value) {
  const hsv = rgbToHsvRef(r, g, b);
  hsv[0] = hsv[0] + hue / 360 + 1;
  hsv[0] -= Math.floor(hsv[0]);
  const sat = saturation / 100;
  hsv[1] = sat >= 0 ? hsv[1] + (1 - hsv[1]) * sat * hsv[1] : hsv[1] * (1 + sat);
  const val = value / 100;
  hsv[2] = val >= 0 ? hsv[2] + (1 - hsv[2]) * val * hsv[2] : hsv[2] * (1 + val);
  return hsvToRgbRef(clamp01(hsv[0]), clamp01(hsv[1]), clamp01(hsv[2]));
}

function assertClose(actual, expected, tolerance, message) {
  for (let index = 0; index < actual.length; index += 1) {
    assert.ok(
      Math.abs(actual[index] - expected[index]) <= tolerance,
      `${message} channel ${index}: ${actual[index]} != ${expected[index]}`,
    );
  }
}

test('reader filter: HSV positive/negative adjustments match HsvEffect.fx', async () => {
  const { applyHsvPixel } = await loadRenderer();
  const colors = [
    [0.8, 0.2, 0.2],
    [0.2, 0.8, 0.4],
    [0.1, 0.1, 0.1],
    [0.9, 0.9, 0.2],
    [0.35, 0.5, 0.75],
  ];
  const adjustments = [
    [0, 50, 0],
    [30, -40, 0],
    [0, 0, 40],
    [0, -50, -25],
    [120, 20, 20],
  ];
  for (const color of colors) {
    for (const [hue, saturation, value] of adjustments) {
      const actual = applyHsvPixel(...color, hue, saturation, value);
      const expected = hsvEffectRef(...color, hue, saturation, value);
      assertClose(actual, expected, 1e-9, `HSV ${color} ${hue}/${saturation}/${value}`);
    }
  }

  // Positive saturation must scale by the current saturation (`s + (1-s)*s*x`),
  // not the legacy `s + (1-s)*x` which over-brightens already saturated pixels.
  const legacy = (() => {
    const hsv = rgbToHsvRef(0.8, 0.2, 0.2);
    return hsv[1] + (1 - hsv[1]) * 0.5;
  })();
  const neeview = (() => {
    const hsv = rgbToHsvRef(0.8, 0.2, 0.2);
    return hsv[1] + (1 - hsv[1]) * 0.5 * hsv[1];
  })();
  assert.ok(neeview < legacy);
  const actual = applyHsvPixel(0.8, 0.2, 0.2, 0, 50, 0);
  assertClose(actual, hsvToRgbRef(rgbToHsvRef(0.8, 0.2, 0.2)[0], neeview, 0.8), 1e-9, 'NeeView HSV');
});

test('reader filter: ColorSelect curve/100 strongly desaturates opposite hues', async () => {
  const { applyColorSelectPixel } = await loadRenderer();
  const source = [0.9, 0.1, 0.1];
  const desaturated = applyColorSelectPixel(...source, 180, 10, 10);
  const desaturatedHsv = rgbToHsvRef(...desaturated);
  assert.ok(desaturatedHsv[1] < 0.02, `opposite hue saturation ${desaturatedHsv[1]}`);

  // If the curve were passed through as 10 (instead of 0.1) the opposite hue
  // would only lose a few percent of saturation.
  const legacyRadius = (Math.PI * (Math.abs(0.5 - 0.05)) / 10);
  const legacyScale = Math.cos(legacyRadius) * 0.5 + 0.5;
  assert.ok(legacyScale > 0.97);

  const sameHue = applyColorSelectPixel(...source, 0, 100, 10);
  const sameHueHsv = rgbToHsvRef(...sameHue);
  assertClose([sameHueHsv[1]], [rgbToHsvRef(...source)[1]], 1e-9, 'same hue preserved');
});

test('reader filter: hue rotation uses row-major dot products, not a transposed mat3', async () => {
  const { applyBasicHueMatrix, basicHueRotationMatrix } = await loadRenderer();
  const matrix = basicHueRotationMatrix(90);
  assertClose(matrix.slice(0, 3), [0, 0, 1], 1e-9, 'row0');
  assertClose(matrix.slice(3, 6), [0.356, 0.855, -0.211], 1e-9, 'row1');
  assertClose(matrix.slice(6, 9), [-0.574, 1.43, 0.144], 1e-9, 'row2');

  const rotatedRed = applyBasicHueMatrix(1, 0, 0, 90);
  assertClose(rotatedRed, [0, 0.356, -0.574], 1e-9, 'red rotation');
  // A transposed mat3 would have produced [0, 0, 1] here.
  assert.ok(Math.abs(rotatedRed[2] - 1) > 0.5);
});

test('reader filter: GLSL and CPU keep premultiplied convolutions and sharpen overlap', () => {
  const fs = require('node:fs');
  const renderer = fs.readFileSync(
    path.join(__dirname, '..', 'web/reader/host/WebGLFilterRenderer.ts'),
    'utf8',
  );
  assert.match(renderer, /dot\(c, row0\), dot\(c, row1\), dot\(c, row2\)/);
  assert.match(renderer, /samplePremultiplied\s*\(/);
  assert.match(renderer, /unpremultiplyColor\s*\(/);
  assert.match(renderer, /sharpenRadiusPx\s*\+\s*1/);
  assert.match(renderer, /applyCpuDescreen\s*\(/);
  assert.match(renderer, /max\(uSelect\.z \/ 100\.0, 1\.0e-4\)/);
  assert.match(renderer, /\* saturation \* hsv\.y/);
  assert.match(renderer, /image\/webp'?,\s*0\.96/);
  assert.match(renderer, /glInitAttempts/);
});

test('reader filter: visible blob URLs are pinned and the CSS filter is kept until baked', () => {
  const fs = require('node:fs');
  const service = fs.readFileSync(
    path.join(__dirname, '..', 'web/reader/host/ReaderImageFilterService.ts'),
    'utf8',
  );
  assert.match(service, /const pinnedUrls = new Map/);
  assert.match(service, /function pinUrl\s*\(/);
  assert.match(service, /function unpinUrl\s*\(/);
  assert.match(service, /isCachedUrl\(url\)/);
  assert.match(service, /FILTER_BAKE_MAX_RETRIES/);
  assert.match(service, /useReaderFilterViewport/);
  assert.match(service, /measureSafeAreaInsets/);

  const applyHost = fs.readFileSync(path.join(__dirname, '..', 'web/reader/apply-host.py'), 'utf8');
  assert.match(applyHost, /filter: overrideSrc \? '' : getCustomFilterString/);
  assert.match(applyHost, /shouldBypassBakedFilterForPinchZoom/);
  assert.match(applyHost, /scrollbar\?\.ySize/);
  assert.match(applyHost, /scrollbar\?\.xSize/);
  assert.match(applyHost, /useReaderFilterViewport/);
  assert.match(applyHost, /measureSafeAreaInsets/);
  assert.match(applyHost, /\(props\.priority \?\? 0\) \+ \(display \|\| isPrimaryPage \? 100 : 0\)/);
  assert.match(service, /resolveFilterBakeDebounceMs/);
  assert.match(service, /isReaderFilterViewportEqual/);
  assert.match(service, /pinchZoomed/);
});

// ---------------------------------------------------------------------------
// Mobile polish: debounce, pinchZoomed, Canvas release, GL recovery, 1D USM.
// ---------------------------------------------------------------------------

test('reader filter: page turns bake with 0ms delay while same-page slider tweaks debounce 75ms', async () => {
  const { resolveFilterBakeDebounceMs, FILTER_BAKE_DEBOUNCE_MS } = await loadFilterTypes();
  assert.equal(FILTER_BAKE_DEBOUNCE_MS, 75);

  // Initial mount / prefetch -> 0ms.
  assert.equal(resolveFilterBakeDebounceMs(null, '/pages/1', 'am:mitchell:0:0:0:45:1.2:4'), 0);
  assert.equal(resolveFilterBakeDebounceMs(undefined, '/pages/1', 'am:mitchell:0:0:0:45:1.2:4'), 0);

  // Page turn (src changes, signature same or different) -> 0ms.
  assert.equal(
    resolveFilterBakeDebounceMs({ src: '/pages/1', signature: 'am:lanczos3:25' }, '/pages/2', 'am:lanczos3:25'),
    0,
  );
  assert.equal(
    resolveFilterBakeDebounceMs({ src: '/pages/1', signature: 'am:lanczos3:25' }, '/pages/2', 'am:lanczos3:40'),
    0,
  );

  // Same page, same signature (e.g. viewport resize after its own debounce) -> 0ms.
  assert.equal(
    resolveFilterBakeDebounceMs({ src: '/pages/1', signature: 'am:lanczos3:25' }, '/pages/1', 'am:lanczos3:25'),
    0,
  );

  // Same page, different signature (dragging a filter slider) -> 75ms.
  assert.equal(
    resolveFilterBakeDebounceMs({ src: '/pages/1', signature: 'am:lanczos3:25' }, '/pages/1', 'am:lanczos3:30'),
    75,
  );
});

test('reader filter: pinchZoomed viewport dedup and high-res original fallback rules', async () => {
  const {
    isPinchZoomedScale,
    isReaderFilterViewportEqual,
    shouldBypassBakedFilterForPinchZoom,
    DEFAULT_MANGA_FILTER,
    MANGA_FILTER_PRESETS,
    sanitizeMangaFilter,
  } = await loadFilterTypes();

  assert.equal(isPinchZoomedScale(1), false);
  assert.equal(isPinchZoomedScale(1.14), false);
  assert.equal(isPinchZoomedScale(1.15), true);
  assert.equal(isPinchZoomedScale(2.5), true);
  assert.equal(isPinchZoomedScale(undefined), false);
  assert.equal(isPinchZoomedScale(NaN), false);

  const baseVp = { width: 390, height: 844, devicePixelRatio: 3, pinchZoomed: false };
  assert.equal(isReaderFilterViewportEqual(undefined, baseVp), false);
  assert.equal(isReaderFilterViewportEqual(baseVp, { ...baseVp }), true);
  assert.equal(isReaderFilterViewportEqual(baseVp, { ...baseVp, width: 391 }), false);
  assert.equal(isReaderFilterViewportEqual(baseVp, { ...baseVp, height: 845 }), false);
  assert.equal(isReaderFilterViewportEqual(baseVp, { ...baseVp, devicePixelRatio: 2 }), false);
  assert.equal(isReaderFilterViewportEqual(baseVp, { ...baseVp, pinchZoomed: true }), false);

  const pure = MANGA_FILTER_PRESETS.pureAntiMoire.filter;
  assert.equal(shouldBypassBakedFilterForPinchZoom(true, pure, 1600, 1170), true);
  assert.equal(shouldBypassBakedFilterForPinchZoom(false, pure, 1600, 1170), false);
  assert.equal(shouldBypassBakedFilterForPinchZoom(true, pure, 1170, 1170), false);
  assert.equal(shouldBypassBakedFilterForPinchZoom(true, pure, 800, 1170), false);
  assert.equal(shouldBypassBakedFilterForPinchZoom(true, DEFAULT_MANGA_FILTER, 1600, 1170), false);

  // Any enabled color-changing stage must keep the baked overrideSrc.
  for (const stage of ['level', 'monochrome', 'colorTone', 'hsv', 'colorSelect']) {
    const withColor = sanitizeMangaFilter({
      ...pure,
      [stage]: { ...pure[stage], enabled: true },
    });
    assert.equal(
      shouldBypassBakedFilterForPinchZoom(true, withColor, 1600, 1170),
      false,
      `enabled ${stage} must not bypass baked image on pinch zoom`,
    );
  }
});

test('reader filter: releaseCanvas zeroes dimensions safely and leaves caller source untouched', async () => {
  const { releaseCanvas, WebGLFilterRendererImpl } = await loadRenderer();
  const { MANGA_FILTER_PRESETS } = await loadFilterTypes();

  releaseCanvas(null);
  releaseCanvas(undefined);
  const fake = { width: 1200, height: 1800 };
  releaseCanvas(fake);
  assert.equal(fake.width, 0);
  assert.equal(fake.height, 0);

  const throwing = {};
  Object.defineProperty(throwing, 'width', {
    set() {
      throw new Error('locked');
    },
  });
  assert.doesNotThrow(() => releaseCanvas(throwing));

  // Verify temporary 2D canvases (prepareSource, progressive stages, output)
  // are released in finally while the external caller source is never touched.
  const createdCanvases = [];
  const originalOffscreen = globalThis.OffscreenCanvas;
  class MockCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      createdCanvases.push(this);
    }
    getContext(kind) {
      if (kind === 'webgl2') return null;
      return {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }),
        putImageData() {},
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      };
    }
    convertToBlob() {
      return Promise.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' }));
    }
  }
  globalThis.OffscreenCanvas = MockCanvas;
  try {
    const renderer = new WebGLFilterRendererImpl();
    const externalSource = { width: 4000, height: 4000 };
    const result = await renderer.render({
      source: externalSource,
      sourceWidth: 4000,
      sourceHeight: 4000,
      targetWidth: 100,
      targetHeight: 100,
      mangaFilter: MANGA_FILTER_PRESETS.pureAntiMoire.filter,
      customFilter: {},
    });
    assert.equal(result.renderer, 'canvas2d');
    assert.equal(externalSource.width, 4000);
    assert.equal(externalSource.height, 4000);
    assert.ok(createdCanvases.length >= 3, `expected temp canvases created, got ${createdCanvases.length}`);
    for (const canvas of createdCanvases) {
      assert.equal(canvas.width, 0, 'temporary canvas width must be cleared');
      assert.equal(canvas.height, 0, 'temporary canvas height must be cleared');
    }
  } finally {
    globalThis.OffscreenCanvas = originalOffscreen;
  }
});

test('reader filter: WebGL2 context loss recovers up to 6 times before permanently falling back', async () => {
  const { WebGLFilterRendererImpl } = await loadRenderer();
  const originalOffscreen = globalThis.OffscreenCanvas;
  const createdContexts = [];
  const createdCanvases = [];

  class MockGLCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.listeners = new Map();
      createdCanvases.push(this);
    }
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    }
    removeEventListener(type, fn) {
      if (this.listeners.get(type) === fn) this.listeners.delete(type);
    }
    getContext(kind) {
      if (kind !== 'webgl2') return null;
      const ctx = {
        lost: false,
        VERTEX_SHADER: 1,
        FRAGMENT_SHADER: 2,
        COMPILE_STATUS: 3,
        LINK_STATUS: 4,
        ARRAY_BUFFER: 5,
        STATIC_DRAW: 6,
        UNPACK_FLIP_Y_WEBGL: 7,
        UNPACK_PREMULTIPLY_ALPHA_WEBGL: 8,
        BLEND: 9,
        DEPTH_TEST: 10,
        isContextLost() {
          return this.lost;
        },
        getExtension: () => ({}),
        createShader: () => ({}),
        shaderSource() {},
        compileShader() {},
        getShaderParameter: () => true,
        createProgram: () => ({}),
        attachShader() {},
        linkProgram() {},
        deleteShader() {},
        getProgramParameter: () => true,
        createBuffer: () => ({}),
        bindBuffer() {},
        bufferData() {},
        pixelStorei() {},
        disable() {},
      };
      createdContexts.push(ctx);
      return ctx;
    }
  }

  globalThis.OffscreenCanvas = MockGLCanvas;
  try {
    const renderer = new WebGLFilterRendererImpl();
    const initial = renderer.ensureGL();
    assert.ok(initial, 'initial WebGL2 context should succeed');
    assert.equal(createdContexts.length, 1);

    // Recover 6 times across simulated mobile background context losses.
    for (let cycle = 1; cycle <= 6; cycle += 1) {
      const prevCanvas = createdCanvases[createdCanvases.length - 1];
      const prevCtx = createdContexts[createdContexts.length - 1];
      if (cycle % 2 === 1) {
        prevCtx.lost = true;
      } else {
        const lostListener = prevCanvas.listeners.get('webglcontextlost');
        assert.equal(typeof lostListener, 'function');
        lostListener({ preventDefault() {} });
      }
      const rebuilt = renderer.ensureGL();
      assert.ok(rebuilt && rebuilt !== prevCtx, `recovery #${cycle} must allocate a fresh WebGL2 context`);
      assert.equal(prevCanvas.width, 0, `old GL canvas #${cycle} must be released`);
      assert.equal(prevCanvas.height, 0, `old GL canvas #${cycle} must be released`);
      assert.equal(prevCanvas.listeners.size, 0, `old GL canvas #${cycle} listeners must be detached`);
    }

    // 7th loss exceeds the 6-recovery ceiling and permanently disables WebGL2.
    const lastCanvas = createdCanvases[createdCanvases.length - 1];
    createdContexts[createdContexts.length - 1].lost = true;
    assert.equal(renderer.ensureGL(), null, '7th context loss must disable WebGL2 permanently');
    assert.equal(lastCanvas.width, 0);
    assert.equal(lastCanvas.height, 0);
    assert.equal(renderer.ensureGL(), null, 'subsequent calls remain on Canvas2D fallback');
    assert.equal(createdContexts.length, 7);
  } finally {
    globalThis.OffscreenCanvas = originalOffscreen;
  }
});

test('reader filter: separable 1D applyCpuUnsharpMask matches 2D Gaussian reference and honours AbortSignal', async () => {
  const { applyCpuUnsharpMask } = await loadRenderer();

  function reference2dUsm(source, width, height, amount, radius, threshold) {
    const out = new Uint8ClampedArray(source);
    const count = width * height;
    const luma = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      const o = i * 4;
      luma[i] = (0.2126 * out[o] + 0.7152 * out[o + 1] + 0.0722 * out[o + 2]) / 255;
    }
    const sigma = Math.max(0.5, radius);
    const r = Math.min(6, Math.max(1, Math.ceil(sigma * 2)));
    const kernel = [];
    let sumW = 0;
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
        kernel.push(w);
        sumW += w;
      }
    }
    const blurred = new Float32Array(count);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let sum = 0;
        let k = 0;
        for (let dy = -r; dy <= r; dy += 1) {
          const sy = Math.min(height - 1, Math.max(0, y + dy));
          for (let dx = -r; dx <= r; dx += 1) {
            const sx = Math.min(width - 1, Math.max(0, x + dx));
            sum += luma[sy * width + sx] * kernel[k++];
          }
        }
        blurred[y * width + x] = sum / sumW;
      }
    }
    const gain = amount / 100;
    const cutoff = threshold / 255;
    for (let i = 0; i < count; i += 1) {
      const delta = luma[i] - blurred[i];
      if (Math.abs(delta) <= cutoff) continue;
      const adj = delta * gain * 255;
      const o = i * 4;
      out[o] = out[o] + adj;
      out[o + 1] = out[o + 1] + adj;
      out[o + 2] = out[o + 2] + adj;
    }
    return out;
  }

  const width = 23;
  const height = 19;
  const seed = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      seed[i] = ((x * 37 + y * 19) % 256);
      seed[i + 1] = ((x * 13 + y * 53 + ((x + y) % 2) * 120) % 256);
      seed[i + 2] = ((x * 29 + y * 7) % 256);
      seed[i + 3] = 255;
    }
  }

  for (const [amount, radius, threshold] of [
    [45, 1.2, 4],
    [120, 3.0, 2],
    [80, 0.5, 0],
    [150, 2.4, 12],
  ]) {
    const actual = new Uint8ClampedArray(seed);
    const expected = reference2dUsm(seed, width, height, amount, radius, threshold);
    applyCpuUnsharpMask(actual, width, height, amount, radius, threshold, new AbortController().signal);
    for (let i = 0; i < actual.length; i += 1) {
      assert.ok(
        Math.abs(actual[i] - expected[i]) <= 1,
        `USM mismatch (amount=${amount}, radius=${radius}, threshold=${threshold}) at byte ${i}: ${actual[i]} vs ${expected[i]}`,
      );
    }
  }

  const aborted = new AbortController();
  aborted.abort(new DOMException('cancelled', 'AbortError'));
  assert.throws(
    () => applyCpuUnsharpMask(new Uint8ClampedArray(seed), width, height, 60, 1.2, 4, aborted.signal),
    (err) => err && err.name === 'AbortError',
  );
});

// ---------------------------------------------------------------------------
// Legacy Chromium 115 inline head polyfill + Vite target contract.
// ---------------------------------------------------------------------------

test('reader compat: inline polyfill is < 1.8 KB, wired in index.html <head>, and Vite targets es2022/chrome95/safari15.4', () => {
  const fs = require('node:fs');
  const polyfillPath = path.join(__dirname, '..', 'web/reader/host/reader-compat-polyfill.js');
  const polyfill = fs.readFileSync(polyfillPath, 'utf8').trim();
  const byteSize = Buffer.byteLength(polyfill, 'utf8');
  assert.ok(byteSize < 1800, `inline polyfill must be strictly < 1800 bytes, got ${byteSize}`);
  assert.equal(/Map\.groupBy/.test(polyfill), false, 'polyfill must not inject Map.groupBy');

  const applyHost = fs.readFileSync(path.join(__dirname, '..', 'web/reader/apply-host.py'), 'utf8');
  assert.match(applyHost, /target:\s*\['es2022',\s*'chrome95',\s*'safari15\.4'\]/);
  assert.match(applyHost, /reader-compat-polyfill\.js/);
  assert.match(applyHost, /<script>\{compat_polyfill\}<\/script>/);
  assert.equal(/reader-compat-polyfill/.test(applyHost.slice(applyHost.indexOf('entry_tsx ='))), false);

  const bridge = fs.readFileSync(path.join(__dirname, '..', 'web/reader/host/KomgaHostBridge.ts'), 'utf8');
  assert.equal(/\bObject\.hasOwn\b/.test(bridge), false, 'KomgaHostBridge must not use Object.hasOwn');
});

test('reader compat: polyfill satisfies ES2023/ES2024 semantics with zero for..in pollution', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const polyfillSource = fs.readFileSync(
    path.join(__dirname, '..', 'web/reader/host/reader-compat-polyfill.js'),
    'utf8',
  );

  // Create a fresh realm and strip all polyfilled methods to simulate Chromium 115 / older WebView.
  const sandbox = {
    setTimeout,
    clearTimeout,
    DOMException: globalThis.DOMException,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
  };
  const ctx = vm.createContext(sandbox);

  // Use a clean local AbortSignal/AbortController subclass so deleting static methods
  // in the VM does not touch the host Node realm's AbortSignal.
  vm.runInContext(
    `
    globalThis.AbortController = class MockAbortController {
      constructor() {
        const listeners = new Map();
        this.signal = {
          aborted: false,
          reason: undefined,
          _listeners: listeners,
          addEventListener(type, fn, opts) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
          },
          removeEventListener(type, fn) {
            const list = listeners.get(type);
            if (!list) return;
            listeners.set(type, list.filter((entry) => entry.fn !== fn));
          },
          _dispatch(type) {
            const list = (listeners.get(type) || []).slice();
            for (const entry of list) {
              if (entry.once) this.removeEventListener(type, entry.fn);
              entry.fn({ type, target: this });
            }
          },
        };
      }
      abort(reason) {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        this.signal.reason = reason === undefined
          ? new DOMException('Aborted', 'AbortError')
          : reason;
        this.signal._dispatch('abort');
      }
    };
    globalThis.AbortSignal = function AbortSignal() {};

    delete Object.groupBy;
    delete Map.groupBy;
    delete Object.hasOwn;
    delete Promise.withResolvers;
    for (const k of ['toSorted', 'toReversed', 'toSpliced', 'with', 'findLast', 'findLastIndex', 'at']) {
      delete Array.prototype[k];
    }
    for (const k of ['at', 'replaceAll']) {
      delete String.prototype[k];
    }
    `,
    ctx,
  );

  vm.runInContext(polyfillSource, ctx);

  // 1. Object.groupBy null-prototype + arbitrary iterable + special keys.
  const groupCheck = vm.runInContext(
    `
    const g1 = Object.groupBy(new Set([1, 2, 3, 4]), (n, idx) => (n % 2 ? '__proto__' : 'even:' + idx));
    const protoIsNull = Object.getPrototypeOf(g1) === null;
    const protoValues = g1.__proto__;
    let threwNonFn = false;
    try { Object.groupBy([1], null); } catch (e) { threwNonFn = e instanceof TypeError; }
    ({ protoIsNull, protoValues, even1: g1['even:1'], even3: g1['even:3'], threwNonFn, hasMapGroupBy: 'groupBy' in Map });
    `,
    ctx,
  );
  assert.equal(groupCheck.protoIsNull, true);
  assert.deepEqual(Array.from(groupCheck.protoValues), [1, 3]);
  assert.deepEqual(Array.from(groupCheck.even1), [2]);
  assert.deepEqual(Array.from(groupCheck.even3), [4]);
  assert.equal(groupCheck.threwNonFn, true);
  assert.equal(groupCheck.hasMapGroupBy, false);

  // 2. Object.hasOwn.
  const hasOwnCheck = vm.runInContext(
    `
    const nullProto = Object.create(null);
    nullProto.x = 1;
    let nullThrew = false;
    try { Object.hasOwn(null, 'a'); } catch (e) { nullThrew = e instanceof TypeError; }
    ({
      own: Object.hasOwn({ a: 1 }, 'a'),
      inherited: Object.hasOwn({ a: 1 }, 'toString'),
      nullProtoOwn: Object.hasOwn(nullProto, 'x'),
      nullProtoMiss: Object.hasOwn(nullProto, 'y'),
      nullThrew,
    });
    `,
    ctx,
  );
  assert.deepEqual({ ...hasOwnCheck }, {
    own: true,
    inherited: false,
    nullProtoOwn: true,
    nullProtoMiss: false,
    nullThrew: true,
  });

  // 3. Zero for..in pollution + non-enumerable descriptors.
  const enumCheck = vm.runInContext(
    `
    const emptyKeys = [];
    for (const k in []) emptyKeys.push(k);
    const arrKeys = [];
    for (const k in ['a', 'b']) arrKeys.push(k);
    const strKeys = [];
    for (const k in 'hi') strKeys.push(k);
    const arrayMethods = ['toSorted', 'toReversed', 'toSpliced', 'with', 'findLast', 'findLastIndex', 'at'];
    const arrayDescsOk = arrayMethods.every((k) => {
      const d = Object.getOwnPropertyDescriptor(Array.prototype, k);
      return d && d.writable === true && d.configurable === true && d.enumerable === false;
    });
    const strDescsOk = ['at', 'replaceAll'].every((k) => {
      const d = Object.getOwnPropertyDescriptor(String.prototype, k);
      return d && d.writable === true && d.configurable === true && d.enumerable === false;
    });
    ({ emptyKeys, arrKeys, strKeys, arrayDescsOk, strDescsOk });
    `,
    ctx,
  );
  assert.deepEqual(Array.from(enumCheck.emptyKeys), []);
  assert.deepEqual(Array.from(enumCheck.arrKeys), ['0', '1']);
  assert.deepEqual(Array.from(enumCheck.strKeys), ['0', '1']);
  assert.equal(enumCheck.arrayDescsOk, true);
  assert.equal(enumCheck.strDescsOk, true);

  // 4. Array & String methods edge cases: toSorted TypeError, with RangeError, toSpliced, toReversed, findLast*, at, replaceAll.
  const protoCheck = vm.runInContext(
    `
    const orig = [3, 1, 2];
    const sorted = orig.toSorted((a, b) => a - b);
    const reversed = orig.toReversed();
    const spliced = orig.toSpliced(1, 1, 9, 8);
    const replaced = orig.with(-1, 7);
    let toSortedNullThrew = false;
    try { orig.toSorted(null); } catch (e) { toSortedNullThrew = e instanceof TypeError; }
    let toSortedNumThrew = false;
    try { orig.toSorted(42); } catch (e) { toSortedNumThrew = e instanceof TypeError; }
    let withHighThrew = false;
    try { orig.with(3, 0); } catch (e) { withHighThrew = e instanceof RangeError; }
    let withLowThrew = false;
    try { orig.with(-4, 0); } catch (e) { withLowThrew = e instanceof RangeError; }
    let withInfThrew = false;
    try { orig.with(Infinity, 0); } catch (e) { withInfThrew = e instanceof RangeError; }
    let withEmptyThrew = false;
    try { [].with(0, 1); } catch (e) { withEmptyThrew = e instanceof RangeError; }
    let nonGlobalReThrew = false;
    try { 'aaa'.replaceAll(/a/, 'b'); } catch (e) { nonGlobalReThrew = e instanceof TypeError; }
    ({
      orig: orig.slice(),
      sorted,
      reversed,
      spliced,
      replaced,
      toSortedNullThrew,
      toSortedNumThrew,
      withHighThrew,
      withLowThrew,
      withInfThrew,
      withEmptyThrew,
      findLastVal: [1, 2, 3, 2].findLast((x) => x === 2),
      findLastIdx: [1, 2, 3, 2].findLastIndex((x) => x === 2),
      findLastMiss: [1, 2].findLastIndex((x) => x === 9),
      arrAtNeg: [10, 20, 30].at(-1),
      arrAtOob: [10, 20].at(5),
      strAtNeg: 'xyz'.at(-1),
      strAtOob: 'xyz'.at(-4),
      repLit: 'a.b.c'.replaceAll('.', '-'),
      repEmpty: 'ab'.replaceAll('', '_'),
      repDollar: 'x y x'.replaceAll('x', '$$1'),
      repFn: 'a1a'.replaceAll('a', (m, off) => String(off)),
      repGlobalRe: 'aba'.replaceAll(/a/g, 'z'),
      nonGlobalReThrew,
    });
    `,
    ctx,
  );
  assert.deepEqual(Array.from(protoCheck.orig), [3, 1, 2]);
  assert.deepEqual(Array.from(protoCheck.sorted), [1, 2, 3]);
  assert.deepEqual(Array.from(protoCheck.reversed), [2, 1, 3]);
  assert.deepEqual(Array.from(protoCheck.spliced), [3, 9, 8, 2]);
  assert.deepEqual(Array.from(protoCheck.replaced), [3, 1, 7]);
  assert.equal(protoCheck.toSortedNullThrew, true);
  assert.equal(protoCheck.toSortedNumThrew, true);
  assert.equal(protoCheck.withHighThrew, true);
  assert.equal(protoCheck.withLowThrew, true);
  assert.equal(protoCheck.withInfThrew, true);
  assert.equal(protoCheck.withEmptyThrew, true);
  assert.equal(protoCheck.findLastVal, 2);
  assert.equal(protoCheck.findLastIdx, 3);
  assert.equal(protoCheck.findLastMiss, -1);
  assert.equal(protoCheck.arrAtNeg, 30);
  assert.equal(protoCheck.arrAtOob, undefined);
  assert.equal(protoCheck.strAtNeg, 'z');
  assert.equal(protoCheck.strAtOob, undefined);
  assert.equal(protoCheck.repLit, 'a-b-c');
  assert.equal(protoCheck.repEmpty, '_a_b_');
  assert.equal(protoCheck.repDollar, '$1 y $1');
  assert.equal(protoCheck.repFn, '012');
  assert.equal(protoCheck.repGlobalRe, 'zbz');
  assert.equal(protoCheck.nonGlobalReThrew, true);

  // 5. AbortSignal.any: immediate pre-aborted return with 0 listeners, plus cleanup on active abort.
  const abortAnyCheck = vm.runInContext(
    `
    let addCountPre = 0;
    const c1 = new AbortController();
    const c2 = new AbortController();
    const reason1 = new Error('already-aborted');
    c2.abort(reason1);
    const origAdd1 = c1.signal.addEventListener.bind(c1.signal);
    c1.signal.addEventListener = (...args) => { addCountPre += 1; return origAdd1(...args); };
    const pre = AbortSignal.any([c1.signal, c2.signal]);

    const a1 = new AbortController();
    const a2 = new AbortController();
    const a3 = new AbortController();
    const combined = AbortSignal.any(new Set([a1.signal, a2.signal, a3.signal]));
    const beforeCounts = [
      (a1.signal._listeners.get('abort') || []).length,
      (a2.signal._listeners.get('abort') || []).length,
      (a3.signal._listeners.get('abort') || []).length,
    ];
    const reason2 = new Error('second-fired');
    a2.abort(reason2);
    const afterCounts = [
      (a1.signal._listeners.get('abort') || []).length,
      (a2.signal._listeners.get('abort') || []).length,
      (a3.signal._listeners.get('abort') || []).length,
    ];
    ({
      preAborted: pre.aborted,
      preReasonMatch: pre.reason === reason1,
      addCountPre,
      beforeCounts,
      afterCounts,
      combinedAborted: combined.aborted,
      combinedReasonMatch: combined.reason === reason2,
    });
    `,
    ctx,
  );
  assert.equal(abortAnyCheck.preAborted, true);
  assert.equal(abortAnyCheck.preReasonMatch, true);
  assert.equal(abortAnyCheck.addCountPre, 0);
  assert.deepEqual(Array.from(abortAnyCheck.beforeCounts), [1, 1, 1]);
  assert.deepEqual(Array.from(abortAnyCheck.afterCounts), [0, 0, 0]);
  assert.equal(abortAnyCheck.combinedAborted, true);
  assert.equal(abortAnyCheck.combinedReasonMatch, true);

  // 6. AbortSignal.timeout with DOMException and with DOMException removed.
  const timeoutNormal = await vm.runInContext(
    `
    new Promise((resolve) => {
      const s = AbortSignal.timeout(10);
      s.addEventListener('abort', () => resolve({ aborted: s.aborted, name: s.reason.name, message: s.reason.message }), { once: true });
    });
    `,
    ctx,
  );
  assert.deepEqual({ ...timeoutNormal }, {
    aborted: true,
    name: 'TimeoutError',
    message: 'Signal timed out.',
  });

  const timeoutFallback = await vm.runInContext(
    `
    const savedDOMException = globalThis.DOMException;
    globalThis.DOMException = undefined;
    new Promise((resolve) => {
      const s = AbortSignal.timeout(10);
      s.addEventListener('abort', () => {
        globalThis.DOMException = savedDOMException;
        resolve({ aborted: s.aborted, name: s.reason.name, message: s.reason.message, isError: s.reason instanceof Error });
      }, { once: true });
    });
    `,
    ctx,
  );
  assert.deepEqual({ ...timeoutFallback }, {
    aborted: true,
    name: 'TimeoutError',
    message: 'Signal timed out.',
    isError: true,
  });

  // 7. Promise.withResolvers + idempotence on modern environments.
  const resolversValue = await vm.runInContext(
    `
    const { promise, resolve } = Promise.withResolvers();
    resolve('ok-42');
    promise;
    `,
    ctx,
  );
  assert.equal(resolversValue, 'ok-42');

  const idempotent = vm.runInContext(
    `
    const prevGroupBy = Object.groupBy;
    const prevToSorted = Array.prototype.toSorted;
    ${polyfillSource}
    ({ sameGroupBy: Object.groupBy === prevGroupBy, sameToSorted: Array.prototype.toSorted === prevToSorted });
    `,
    ctx,
  );
  assert.equal(idempotent.sameGroupBy, true);
  assert.equal(idempotent.sameToSorted, true);
});
