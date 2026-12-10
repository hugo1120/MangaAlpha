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
  assert.deepEqual(ids, ['reset', 'antiMoire', 'strongDescreen', 'bwClean', 'warmPaper', 'nightSoft']);
  assert.deepEqual(
    MANGA_FILTER_PRESET_LIST.map((preset) => preset.id),
    Object.keys(MANGA_FILTER_PRESETS)
  );

  for (const preset of MANGA_FILTER_PRESET_LIST) {
    assert.deepEqual(sanitizeMangaFilter(preset.filter), preset.filter, `${preset.id} must already be sanitized`);
    assert.ok(preset.label.length > 0);
  }

  assert.deepEqual(MANGA_FILTER_PRESETS.reset.filter, DEFAULT_MANGA_FILTER);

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
  assert.deepEqual({ width: halfWidth.width, height: halfWidth.height }, { width: 1000, height: 1504 });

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
  assert.equal(heightIgnoringWidth.height, 1600);
});

test('reader filter: HEIGHT / SCREEN / ORIGINAL follow the upstream scale modes', async () => {
  const heightStretched = await computeSize({
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: true,
  });
  assert.equal(heightStretched.height, 1600);
  assert.equal(heightStretched.width, 1064);

  const heightShrunk = await computeSize({
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: false,
  });
  assert.deepEqual({ width: heightShrunk.width, height: heightShrunk.height }, { width: 800, height: 1200 });

  const screenStretched = await computeSize({
    pageScaleMode: PAGE_SCALE.SCREEN,
    shouldStretchPage: true,
  });
  assert.equal(screenStretched.width, 1064);
  assert.equal(screenStretched.height, 1600);

  const screenHalf = await computeSize({
    pageScaleMode: PAGE_SCALE.SCREEN,
    shouldStretchPage: true,
    readerWidth: { value: 50, enabled: true },
  });
  assert.deepEqual({ width: screenHalf.width, height: screenHalf.height }, { width: 1000, height: 1504 });

  const original = await computeSize({
    pageScaleMode: PAGE_SCALE.ORIGINAL,
    shouldStretchPage: true,
    devicePixelRatio: 3,
  });
  // ORIGINAL returns `{}` in CSS (`naturalWidth` CSS px), so baking must stay
  // at 1:1 source pixels even on Retina screens instead of enlarging visually.
  assert.deepEqual({ width: original.width, height: original.height }, { width: 800, height: 1200 });
});

test('reader filter: DOUBLE_PAGE halves the WIDTH slot and vertical modes keep pageScaleMode', async () => {
  const single = await computeSize({ shouldStretchPage: true });
  const double = await computeSize({ shouldStretchPage: true, doublePage: true });
  assert.equal(double.width * 2, single.width);
  // roundTo8 happens per axis, so the doubled height may differ by one step.
  assert.ok(Math.abs(double.height * 2 - single.height) <= 8);

  const webtoonHeight = await computeSize({
    readingMode: READING_MODE.WEBTOON,
    pageScaleMode: PAGE_SCALE.HEIGHT,
    shouldStretchPage: true,
  });
  assert.equal(webtoonHeight.height, 1600);
  assert.equal(webtoonHeight.width, 1064);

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

test('reader filter: dotKeep and !shouldStretchPage clamp after roundTo8', async () => {
  const dotKeep = await computeSize({
    sourceWidth: 400,
    sourceHeight: 300,
    viewport: { width: 2000, height: 2000 },
    shouldStretchPage: true,
    options: { dotKeep: true },
  });
  assertBudget(dotKeep, 400, 300, 'dotKeep');
  assert.ok(dotKeep.width <= 400 && dotKeep.height <= 300);

  const tiny = await computeSize({
    sourceWidth: 12,
    sourceHeight: 10,
    shouldStretchPage: false,
    options: { antiMoireEnabled: false },
  });
  assert.ok(tiny.width <= 12 && tiny.width >= 1, `tiny width ${tiny.width}`);
  assert.ok(tiny.height <= 10 && tiny.height >= 1, `tiny height ${tiny.height}`);

  const smallerThanEight = await computeSize({
    sourceWidth: 5,
    sourceHeight: 5,
    options: { antiMoireEnabled: false },
  });
  assert.ok(smallerThanEight.width >= 1 && smallerThanEight.width <= 5);
  assert.ok(smallerThanEight.height >= 1 && smallerThanEight.height <= 5);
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
  assert.match(applyHost, /filter: filterResult\.bakedSrc \? '' : getCustomFilterString/);
  assert.match(applyHost, /scrollbar\?\.ySize/);
  assert.match(applyHost, /scrollbar\?\.xSize/);
  assert.match(applyHost, /useReaderFilterViewport/);
  assert.match(applyHost, /measureSafeAreaInsets/);
  assert.match(applyHost, /\(props\.priority \?\? 0\) \+ \(display \|\| isPrimaryPage \? 100 : 0\)/);
});
