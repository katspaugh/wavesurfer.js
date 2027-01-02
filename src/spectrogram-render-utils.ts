/**
 * Frequency-scale math, autoGain/color-mapping helpers, and canvas/UI helpers shared by the
 * spectrogram plugins.
 *
 * Split out of fft.ts: fft.ts's blanket `@ts-nocheck` was there only for the legacy ES5
 * FFT constructor (see fft.ts) -- these ~700 lines are fully typed and never needed it. Keeping
 * them in their own leaf module also lets spectrogram-windowing.ts and spectrogram-setup.ts both
 * import from here without creating a spectrogram-setup.ts <-> spectrogram-windowing.ts import
 * cycle (rollup flags exactly that as a "Circular dependency" build warning if shared helpers like
 * paintColumnPixels lived on either side instead of a dependency-free leaf both already import
 * scale/colormap helpers from).
 */

export const ERB_A = (1000 * Math.log(10)) / (24.7 * 4.37)

// Frequency scaling functions
export function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700)
}

export function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1)
}

export function hzToLog(hz: number): number {
  return Math.log10(Math.max(1, hz))
}

export function logToHz(log: number): number {
  return Math.pow(10, log)
}

/**
 * The raw Traunmüller-corrected bark value at 0 Hz (~-0.1505): raw bark(0) = -0.53, then the
 * bark < 2 correction adds 0.15 * (2 + 0.53). Subtracted in hzToBark (and added back in
 * barkToHz, keeping the pair exact inverses) so hzToBark(0) === 0 - the vertical-mapping code
 * (renderChannelToCanvas / drawSpectrogramSegment) divides hzToScale values assuming every
 * scale maps 0 Hz to 0, and the raw bark offset produced a slightly negative rMin and
 * out-of-range bitmap source rows (~0.6% offset). Written with the exact operations hzToBark
 * itself performs at 0 Hz so the subtraction cancels to exactly 0 in floating point.
 */
const BARK_ZERO_OFFSET = 0.15 * (2 + 0.53) - 0.53

export function hzToBark(hz: number): number {
  // https://www.mathworks.com/help/audio/ref/hz2bark.html#function_hz2bark_sep_mw_06bea6f7-353b-4479-a58d-ccadb90e44de
  let bark = (26.81 * hz) / (1960 + hz) - 0.53
  if (bark < 2) {
    bark += 0.15 * (2 - bark)
  }
  if (bark > 20.1) {
    bark += 0.22 * (bark - 20.1)
  }
  // Normalize so 0 Hz maps to exactly 0 (see BARK_ZERO_OFFSET above)
  return bark - BARK_ZERO_OFFSET
}

export function barkToHz(bark: number): number {
  // https://www.mathworks.com/help/audio/ref/bark2hz.html#function_bark2hz_sep_mw_bee310ea-48ac-4d95-ae3d-80f3e4149555
  // Undo hzToBark's zero-normalization shift first, so the pair stays exact inverses
  bark += BARK_ZERO_OFFSET
  if (bark < 2) {
    bark = (bark - 0.3) / 0.85
  }
  if (bark > 20.1) {
    bark = (bark + 4.422) / 1.22
  }
  return 1960 * ((bark + 0.53) / (26.28 - bark))
}

export function hzToErb(hz: number): number {
  // https://www.mathworks.com/help/audio/ref/hz2erb.html#function_hz2erb_sep_mw_06bea6f7-353b-4479-a58d-ccadb90e44de
  return ERB_A * Math.log10(1 + hz * 0.00437)
}

export function erbToHz(erb: number): number {
  // https://it.mathworks.com/help/audio/ref/erb2hz.html?#function_erb2hz_sep_mw_bee310ea-48ac-4d95-ae3d-80f3e4149555
  return (Math.pow(10, erb / ERB_A) - 1) / 0.00437
}

// Generic scale conversion functions
export function hzToScale(hz: number, scale: 'linear' | 'logarithmic' | 'mel' | 'bark' | 'erb'): number {
  switch (scale) {
    case 'mel':
      return hzToMel(hz)
    case 'logarithmic':
      return hzToLog(hz)
    case 'bark':
      return hzToBark(hz)
    case 'erb':
      return hzToErb(hz)
    default:
      return hz
  }
}

export function scaleToHz(scale: number, scaleType: 'linear' | 'logarithmic' | 'mel' | 'bark' | 'erb'): number {
  switch (scaleType) {
    case 'mel':
      return melToHz(scale)
    case 'logarithmic':
      return logToHz(scale)
    case 'bark':
      return barkToHz(scale)
    case 'erb':
      return erbToHz(scale)
    default:
      return scale
  }
}

/**
 * One output row of a sparse frequency-scale filter bank. Every row produced by the (dense)
 * filter-bank construction has exactly two adjacent non-zero taps, so storing just those (plus the
 * row's center frequency) lets the bank be applied in O(filters) instead of O(filters × bins).
 */
export interface SparseFilter {
  /** Index of the lower of the two adjacent FFT bins (the upper tap is lo + 1) */
  lo: number
  /** Weight of the lower bin */
  weightLo: number
  /** Weight of the upper bin */
  weightHi: number
  /** Center frequency of this output row in Hz */
  centerHz: number
}

function createSparseFilterBank(
  numFilters: number,
  fftSamples: number,
  sampleRate: number,
  hzToScaleFunc: (hz: number) => number,
  scaleToHzFunc: (scale: number) => number,
): SparseFilter[] {
  const filterMin = hzToScaleFunc(0)
  const filterMax = hzToScaleFunc(sampleRate / 2)
  const filterBank: SparseFilter[] = new Array(numFilters)
  const scale = sampleRate / fftSamples

  for (let i = 0; i < numFilters; i++) {
    const hz = scaleToHzFunc(filterMin + (i / numFilters) * (filterMax - filterMin))
    const j = Math.floor(hz / scale)
    const hzLow = j * scale
    const hzHigh = (j + 1) * scale
    const r = (hz - hzLow) / (hzHigh - hzLow)
    filterBank[i] = { lo: j, weightLo: 1 - r, weightHi: r, centerHz: hz }
  }
  return filterBank
}

/**
 * Interpolates each row between the two FFT bins around its center. Where rows are more than a bin
 * apart (high frequencies), a tone between two rows would not show, so a row also takes the peak
 * of the bins that are closest to it. Their weights grow with the distance between the rows, so the
 * level of a tone doesn't jump where this starts.
 */
export function applySparseFilterBank(fftPoints: Float32Array, filterBank: SparseFilter[]): Float32Array {
  const numFilters = filterBank.length
  const logSpectrum = new Float32Array(numFilters)
  // The center of a row in bins, and the edge halfway to the row below it
  let center = numFilters ? filterBank[0].lo + filterBank[0].weightHi : 0
  let edge = center
  for (let i = 0; i < numFilters; i++) {
    const { lo, weightLo, weightHi } = filterBank[i]
    if (lo >= 0 && lo < fftPoints.length) {
      logSpectrum[i] = fftPoints[lo] * weightLo
    }
    if (lo + 1 >= 0 && lo + 1 < fftPoints.length) {
      logSpectrum[i] += fftPoints[lo + 1] * weightHi
    }

    const next = filterBank[i + 1]
    const nextCenter = next ? next.lo + next.weightHi : fftPoints.length
    const nextEdge = next ? (center + nextCenter) / 2 : fftPoints.length
    const width = nextEdge - edge
    if (width > 1) {
      for (let bin = Math.ceil(edge); bin < nextEdge; bin++) {
        const level = fftPoints[bin] * Math.min(1, width - Math.abs(bin - center))
        if (level > logSpectrum[i]) logSpectrum[i] = level
      }
    }
    center = nextCenter
    edge = nextEdge
  }
  return logSpectrum
}

// Sparse filter-bank construction, keyed by scale type
export function createSparseFilterBankForScale(
  scale: 'linear' | 'logarithmic' | 'mel' | 'bark' | 'erb',
  numFilters: number,
  fftSamples: number,
  sampleRate: number,
): SparseFilter[] | null {
  switch (scale) {
    case 'mel':
      return createSparseFilterBank(numFilters, fftSamples, sampleRate, hzToMel, melToHz)
    case 'logarithmic':
      return createSparseFilterBank(numFilters, fftSamples, sampleRate, hzToLog, logToHz)
    case 'bark':
      return createSparseFilterBank(numFilters, fftSamples, sampleRate, hzToBark, barkToHz)
    case 'erb':
      return createSparseFilterBank(numFilters, fftSamples, sampleRate, hzToErb, erbToHz)
    case 'linear':
    default:
      return null // No filter bank for linear scale
  }
}

/**
 * Global-peak level, measured before pre-emphasis, below which autoGain treats the whole signal as
 * digital silence and leaves the spectrogram blank instead of amplifying the numeric floor.
 * -180 dBFS is well below the quantization floor of 24-bit audio (~-144 dBFS) and float32 near
 * full scale (~-138 dB), but far above denormals, so it only triggers on true silence.
 */
export const SILENCE_FLOOR_DB = -180

/**
 * autoGain transient-memory budget: below this estimate (frames x bins x 4 bytes x channels)
 * the Float32 dB frames are kept between the two passes (single FFT pass, fastest); at or
 * above it, only the running maximum is kept and the spectra are recomputed for quantization,
 * trading a second FFT pass on very long short-window files for a bounded heap.
 */
export const AUTO_GAIN_BUFFER_BUDGET_BYTES = 64 * 1024 * 1024

/**
 * Per-bin display tilt in dB: preEmphasis dB/octave relative to 1 kHz - 0 dB at 1 kHz,
 * boosting above, attenuating below. This is Praat's display pre-emphasis formula, including
 * its 1e-308 guard that sends the DC bin toward -infinity instead of NaN. Unlike Praat, the 0 Hz
 * row is attenuated for negative pre-emphasis too, so the guard can't make it the loudest bin.
 */
export function createPreEmphasisTilt(preEmphasis: number, binFrequencies: ArrayLike<number>): Float64Array {
  if (!Number.isFinite(preEmphasis)) {
    throw new TypeError(`preEmphasis must be a finite number, got ${preEmphasis}`)
  }
  const tilt = new Float64Array(binFrequencies.length)
  for (let i = 0; i < binFrequencies.length; i++) {
    const term = preEmphasis * Math.log2(binFrequencies[i] / 1000 + 1e-308)
    tilt[i] = binFrequencies[i] > 0 ? term : -Math.abs(term)
  }
  return tilt
}

/** Center frequency in Hz of each output row: sparse scale rows, or linear FFT bins */
export function getBinFrequencies(
  filterBank: SparseFilter[] | null,
  fftLength: number,
  sampleRate: number,
): Float64Array {
  if (filterBank) {
    return Float64Array.from(filterBank, (filter) => filter.centerHz)
  }
  const bins = fftLength / 2
  const frequencies = new Float64Array(bins)
  for (let i = 0; i < bins; i++) {
    frequencies[i] = (i * sampleRate) / fftLength
  }
  return frequencies
}

/**
 * Convert one frame of FFT magnitudes into 8-bit color indices.
 * dB = 20*log10(max(magnitude, 1e-12)); clipped to 0 at or below floorDb (whiteDb - rangeDB)
 * and to 255 at or above whiteDb, with a linear mapping ((valueDB - floorDb) / rangeDB) * 255
 * for everything in between. The optional tilt (createPreEmphasisTilt) is added to each bin's
 * dB value before mapping.
 */
export function magnitudesToColorIndices(
  spectrum: Float32Array,
  whiteDb: number,
  rangeDB: number,
  tilt?: Float64Array | null,
): Uint8Array {
  if (!Number.isFinite(whiteDb) || !Number.isFinite(rangeDB) || rangeDB <= 0) {
    throw new TypeError(
      `whiteDb must be finite and rangeDB must be a finite positive number, got ${whiteDb}/${rangeDB}`,
    )
  }
  if (tilt && tilt.length !== spectrum.length) {
    throw new TypeError(`tilt length ${tilt.length} does not match spectrum length ${spectrum.length}`)
  }
  const colorIndices = new Uint8Array(spectrum.length)
  const floorDb = whiteDb - rangeDB
  for (let i = 0; i < spectrum.length; i++) {
    const magnitude = spectrum[i] > 1e-12 ? spectrum[i] : 1e-12
    let valueDB = 20 * Math.log10(magnitude)
    if (tilt) valueDB += tilt[i]

    if (valueDB <= floorDb) {
      colorIndices[i] = 0
    } else if (valueDB >= whiteDb) {
      colorIndices[i] = 255
    } else {
      colorIndices[i] = Math.round(((valueDB - floorDb) / rangeDB) * 255)
    }
  }
  return colorIndices
}

/**
 * One frame of FFT magnitudes to dB (same floor and tilt semantics as
 * magnitudesToColorIndices), materialized as Float32 for autoGain's deferred quantization.
 * Pass `out` to reuse a scratch buffer when the frame is not retained.
 */
export function magnitudesToDb(spectrum: Float32Array, tilt?: Float64Array | null, out?: Float32Array): Float32Array {
  if (tilt && tilt.length !== spectrum.length) {
    throw new TypeError(`tilt length ${tilt.length} does not match spectrum length ${spectrum.length}`)
  }
  const db = out && out.length === spectrum.length ? out : new Float32Array(spectrum.length)
  for (let i = 0; i < spectrum.length; i++) {
    const magnitude = spectrum[i] > 1e-12 ? spectrum[i] : 1e-12
    db[i] = tilt ? 20 * Math.log10(magnitude) + tilt[i] : 20 * Math.log10(magnitude)
  }
  return db
}

/**
 * Quantize a dB frame produced by magnitudesToDb: 255 at/above whiteDb, 0 at/below
 * whiteDb - rangeDB, linear mapping ((valueDB - floorDb) / rangeDB) * 255 in between.
 * Used by autoGain, whose white point is the exact spectrogram maximum.
 */
export function dbToColorIndices(db: Float32Array, whiteDb: number, rangeDB: number): Uint8Array {
  if (!Number.isFinite(whiteDb) || !Number.isFinite(rangeDB) || rangeDB <= 0) {
    throw new TypeError(
      `whiteDb must be finite and rangeDB must be a finite positive number, got ${whiteDb}/${rangeDB}`,
    )
  }
  const colorIndices = new Uint8Array(db.length)
  const floorDb = whiteDb - rangeDB
  for (let i = 0; i < db.length; i++) {
    const valueDB = db[i]
    if (valueDB >= whiteDb) {
      colorIndices[i] = 255
    } else if (valueDB <= floorDb) {
      colorIndices[i] = 0
    } else {
      colorIndices[i] = Math.round(((valueDB - floorDb) / rangeDB) * 255)
    }
  }
  return colorIndices
}

/**
 * dbToColorIndices with Praat-style dynamic compression: the frame is shifted by
 * dynamicCompression * (whiteDb - framePeak) dB, applied by moving the white point instead of the
 * frame. With compression on, a frame whose peak before pre-emphasis (the tilt that was added to
 * db) is below SILENCE_FLOOR_DB maps to 0 instead of being lifted from the numeric floor.
 */
export function dbToCompressedColorIndices(
  db: Float32Array,
  whiteDb: number,
  rangeDB: number,
  dynamicCompression = 0,
  tilt?: Float64Array | null,
): Uint8Array {
  if (dynamicCompression === 0) return dbToColorIndices(db, whiteDb, rangeDB)

  let framePeak = -Infinity
  let rawPeak = -Infinity
  for (let i = 0; i < db.length; i++) {
    if (db[i] > framePeak) framePeak = db[i]
    const raw = tilt ? db[i] - tilt[i] : db[i]
    if (raw > rawPeak) rawPeak = raw
  }
  // A steep tilt can lift the clamped floor over the threshold, so judge silence before it
  if (rawPeak < SILENCE_FLOOR_DB) return new Uint8Array(db.length)

  return dbToColorIndices(db, whiteDb - dynamicCompression * (whiteDb - framePeak), rangeDB)
}

export const COLOR_MAPS = {
  gray: () => {
    const colorMap = []
    for (let i = 0; i < 256; i++) {
      const val = (255 - i) / 256
      colorMap.push([val, val, val, 1])
    }
    return colorMap
  },

  igray: () => {
    const colorMap = []
    for (let i = 0; i < 256; i++) {
      const val = i / 256
      colorMap.push([val, val, val, 1])
    }
    return colorMap
  },

  roseus: () => [
    [0.004528, 0.004341, 0.004307, 1],
    [0.005625, 0.006156, 0.00601, 1],
    [0.006628, 0.008293, 0.008161, 1],
    [0.007551, 0.010738, 0.01079, 1],
    [0.008382, 0.013482, 0.013941, 1],
    [0.009111, 0.01652, 0.017662, 1],
    [0.009727, 0.019846, 0.022009, 1],
    [0.010223, 0.023452, 0.027035, 1],
    [0.010593, 0.027331, 0.032799, 1],
    [0.010833, 0.031475, 0.039361, 1],
    [0.010941, 0.035875, 0.046415, 1],
    [0.010918, 0.04052, 0.053597, 1],
    [0.010768, 0.045158, 0.060914, 1],
    [0.010492, 0.049708, 0.068367, 1],
    [0.010098, 0.054171, 0.075954, 1],
    [0.009594, 0.058549, 0.083672, 1],
    [0.008989, 0.06284, 0.091521, 1],
    [0.008297, 0.067046, 0.099499, 1],
    [0.00753, 0.071165, 0.107603, 1],
    [0.006704, 0.075196, 0.11583, 1],
    [0.005838, 0.07914, 0.124178, 1],
    [0.004949, 0.082994, 0.132643, 1],
    [0.004062, 0.086758, 0.141223, 1],
    [0.003198, 0.09043, 0.149913, 1],
    [0.002382, 0.09401, 0.158711, 1],
    [0.001643, 0.097494, 0.167612, 1],
    [0.001009, 0.100883, 0.176612, 1],
    [0.000514, 0.104174, 0.185704, 1],
    [0.000187, 0.107366, 0.194886, 1],
    [0.000066, 0.110457, 0.204151, 1],
    [0.000186, 0.113445, 0.213496, 1],
    [0.000587, 0.116329, 0.222914, 1],
    [0.001309, 0.119106, 0.232397, 1],
    [0.002394, 0.121776, 0.241942, 1],
    [0.003886, 0.124336, 0.251542, 1],
    [0.005831, 0.126784, 0.261189, 1],
    [0.008276, 0.12912, 0.270876, 1],
    [0.011268, 0.131342, 0.280598, 1],
    [0.014859, 0.133447, 0.290345, 1],
    [0.0191, 0.135435, 0.300111, 1],
    [0.024043, 0.137305, 0.309888, 1],
    [0.029742, 0.139054, 0.319669, 1],
    [0.036252, 0.140683, 0.329441, 1],
    [0.043507, 0.142189, 0.339203, 1],
    [0.050922, 0.143571, 0.348942, 1],
    [0.058432, 0.144831, 0.358649, 1],
    [0.066041, 0.145965, 0.368319, 1],
    [0.073744, 0.146974, 0.377938, 1],
    [0.081541, 0.147858, 0.387501, 1],
    [0.089431, 0.148616, 0.396998, 1],
    [0.097411, 0.149248, 0.406419, 1],
    [0.105479, 0.149754, 0.415755, 1],
    [0.113634, 0.150134, 0.424998, 1],
    [0.121873, 0.150389, 0.434139, 1],
    [0.130192, 0.150521, 0.443167, 1],
    [0.138591, 0.150528, 0.452075, 1],
    [0.147065, 0.150413, 0.460852, 1],
    [0.155614, 0.150175, 0.469493, 1],
    [0.164232, 0.149818, 0.477985, 1],
    [0.172917, 0.149343, 0.486322, 1],
    [0.181666, 0.148751, 0.494494, 1],
    [0.190476, 0.148046, 0.502493, 1],
    [0.199344, 0.147229, 0.510313, 1],
    [0.208267, 0.146302, 0.517944, 1],
    [0.217242, 0.145267, 0.52538, 1],
    [0.226264, 0.144131, 0.532613, 1],
    [0.235331, 0.142894, 0.539635, 1],
    [0.24444, 0.141559, 0.546442, 1],
    [0.253587, 0.140131, 0.553026, 1],
    [0.262769, 0.138615, 0.559381, 1],
    [0.271981, 0.137016, 0.5655, 1],
    [0.281222, 0.135335, 0.571381, 1],
    [0.290487, 0.133581, 0.577017, 1],
    [0.299774, 0.131757, 0.582404, 1],
    [0.30908, 0.129867, 0.587538, 1],
    [0.318399, 0.12792, 0.592415, 1],
    [0.32773, 0.125921, 0.597032, 1],
    [0.337069, 0.123877, 0.601385, 1],
    [0.346413, 0.121793, 0.605474, 1],
    [0.355758, 0.119678, 0.609295, 1],
    [0.365102, 0.11754, 0.612846, 1],
    [0.374443, 0.115386, 0.616127, 1],
    [0.383774, 0.113226, 0.619138, 1],
    [0.393096, 0.111066, 0.621876, 1],
    [0.402404, 0.108918, 0.624343, 1],
    [0.411694, 0.106794, 0.62654, 1],
    [0.420967, 0.104698, 0.628466, 1],
    [0.430217, 0.102645, 0.630123, 1],
    [0.439442, 0.100647, 0.631513, 1],
    [0.448637, 0.098717, 0.632638, 1],
    [0.457805, 0.096861, 0.633499, 1],
    [0.46694, 0.095095, 0.6341, 1],
    [0.47604, 0.093433, 0.634443, 1],
    [0.485102, 0.091885, 0.634532, 1],
    [0.494125, 0.090466, 0.63437, 1],
    [0.503104, 0.08919, 0.633962, 1],
    [0.512041, 0.088067, 0.633311, 1],
    [0.520931, 0.087108, 0.63242, 1],
    [0.529773, 0.086329, 0.631297, 1],
    [0.538564, 0.085738, 0.629944, 1],
    [0.547302, 0.085346, 0.628367, 1],
    [0.555986, 0.085162, 0.626572, 1],
    [0.564615, 0.08519, 0.624563, 1],
    [0.573187, 0.085439, 0.622345, 1],
    [0.581698, 0.085913, 0.619926, 1],
    [0.590149, 0.086615, 0.617311, 1],
    [0.598538, 0.087543, 0.614503, 1],
    [0.606862, 0.0887, 0.611511, 1],
    [0.61512, 0.090084, 0.608343, 1],
    [0.623312, 0.09169, 0.605001, 1],
    [0.631438, 0.093511, 0.601489, 1],
    [0.639492, 0.095546, 0.597821, 1],
    [0.647476, 0.097787, 0.593999, 1],
    [0.655389, 0.100226, 0.590028, 1],
    [0.66323, 0.102856, 0.585914, 1],
    [0.670995, 0.105669, 0.581667, 1],
    [0.678686, 0.108658, 0.577291, 1],
    [0.686302, 0.111813, 0.57279, 1],
    [0.69384, 0.115129, 0.568175, 1],
    [0.7013, 0.118597, 0.563449, 1],
    [0.708682, 0.122209, 0.558616, 1],
    [0.715984, 0.125959, 0.553687, 1],
    [0.723206, 0.12984, 0.548666, 1],
    [0.730346, 0.133846, 0.543558, 1],
    [0.737406, 0.13797, 0.538366, 1],
    [0.744382, 0.142209, 0.533101, 1],
    [0.751274, 0.146556, 0.527767, 1],
    [0.758082, 0.151008, 0.522369, 1],
    [0.764805, 0.155559, 0.516912, 1],
    [0.771443, 0.160206, 0.511402, 1],
    [0.777995, 0.164946, 0.505845, 1],
    [0.784459, 0.169774, 0.500246, 1],
    [0.790836, 0.174689, 0.494607, 1],
    [0.797125, 0.179688, 0.488935, 1],
    [0.803325, 0.184767, 0.483238, 1],
    [0.809435, 0.189925, 0.477518, 1],
    [0.815455, 0.19516, 0.471781, 1],
    [0.821384, 0.200471, 0.466028, 1],
    [0.827222, 0.205854, 0.460267, 1],
    [0.832968, 0.211308, 0.454505, 1],
    [0.838621, 0.216834, 0.448738, 1],
    [0.844181, 0.222428, 0.442979, 1],
    [0.849647, 0.22809, 0.43723, 1],
    [0.855019, 0.233819, 0.431491, 1],
    [0.860295, 0.239613, 0.425771, 1],
    [0.865475, 0.245471, 0.420074, 1],
    [0.870558, 0.251393, 0.414403, 1],
    [0.875545, 0.25738, 0.408759, 1],
    [0.880433, 0.263427, 0.403152, 1],
    [0.885223, 0.269535, 0.397585, 1],
    [0.889913, 0.275705, 0.392058, 1],
    [0.894503, 0.281934, 0.386578, 1],
    [0.898993, 0.288222, 0.381152, 1],
    [0.903381, 0.294569, 0.375781, 1],
    [0.907667, 0.300974, 0.370469, 1],
    [0.911849, 0.307435, 0.365223, 1],
    [0.915928, 0.313953, 0.360048, 1],
    [0.919902, 0.320527, 0.354948, 1],
    [0.923771, 0.327155, 0.349928, 1],
    [0.927533, 0.333838, 0.344994, 1],
    [0.931188, 0.340576, 0.340149, 1],
    [0.934736, 0.347366, 0.335403, 1],
    [0.938175, 0.354207, 0.330762, 1],
    [0.941504, 0.361101, 0.326229, 1],
    [0.944723, 0.368045, 0.321814, 1],
    [0.947831, 0.375039, 0.317523, 1],
    [0.950826, 0.382083, 0.313364, 1],
    [0.953709, 0.389175, 0.309345, 1],
    [0.956478, 0.396314, 0.305477, 1],
    [0.959133, 0.403499, 0.301766, 1],
    [0.961671, 0.410731, 0.298221, 1],
    [0.964093, 0.418008, 0.294853, 1],
    [0.966399, 0.425327, 0.291676, 1],
    [0.968586, 0.43269, 0.288696, 1],
    [0.970654, 0.440095, 0.285926, 1],
    [0.972603, 0.44754, 0.28338, 1],
    [0.974431, 0.455025, 0.281067, 1],
    [0.976139, 0.462547, 0.279003, 1],
    [0.977725, 0.470107, 0.277198, 1],
    [0.979188, 0.477703, 0.275666, 1],
    [0.980529, 0.485332, 0.274422, 1],
    [0.981747, 0.492995, 0.273476, 1],
    [0.98284, 0.50069, 0.272842, 1],
    [0.983808, 0.508415, 0.272532, 1],
    [0.984653, 0.516168, 0.27256, 1],
    [0.985373, 0.523948, 0.272937, 1],
    [0.985966, 0.531754, 0.273673, 1],
    [0.986436, 0.539582, 0.274779, 1],
    [0.98678, 0.547434, 0.276264, 1],
    [0.986998, 0.555305, 0.278135, 1],
    [0.987091, 0.563195, 0.280401, 1],
    [0.987061, 0.5711, 0.283066, 1],
    [0.986907, 0.579019, 0.286137, 1],
    [0.986629, 0.58695, 0.289615, 1],
    [0.986229, 0.594891, 0.293503, 1],
    [0.985709, 0.602839, 0.297802, 1],
    [0.985069, 0.610792, 0.302512, 1],
    [0.98431, 0.618748, 0.307632, 1],
    [0.983435, 0.626704, 0.313159, 1],
    [0.982445, 0.634657, 0.319089, 1],
    [0.981341, 0.642606, 0.32542, 1],
    [0.98013, 0.650546, 0.332144, 1],
    [0.978812, 0.658475, 0.339257, 1],
    [0.977392, 0.666391, 0.346753, 1],
    [0.97587, 0.67429, 0.354625, 1],
    [0.974252, 0.68217, 0.362865, 1],
    [0.972545, 0.690026, 0.371466, 1],
    [0.97075, 0.697856, 0.380419, 1],
    [0.968873, 0.705658, 0.389718, 1],
    [0.966921, 0.713426, 0.399353, 1],
    [0.964901, 0.721157, 0.409313, 1],
    [0.962815, 0.728851, 0.419594, 1],
    [0.960677, 0.7365, 0.430181, 1],
    [0.95849, 0.744103, 0.44107, 1],
    [0.956263, 0.751656, 0.452248, 1],
    [0.954009, 0.759153, 0.463702, 1],
    [0.951732, 0.766595, 0.475429, 1],
    [0.949445, 0.773974, 0.487414, 1],
    [0.947158, 0.781289, 0.499647, 1],
    [0.944885, 0.788535, 0.512116, 1],
    [0.942634, 0.795709, 0.524811, 1],
    [0.940423, 0.802807, 0.537717, 1],
    [0.938261, 0.809825, 0.550825, 1],
    [0.936163, 0.81676, 0.564121, 1],
    [0.934146, 0.823608, 0.577591, 1],
    [0.932224, 0.830366, 0.59122, 1],
    [0.930412, 0.837031, 0.604997, 1],
    [0.928727, 0.843599, 0.618904, 1],
    [0.927187, 0.850066, 0.632926, 1],
    [0.925809, 0.856432, 0.647047, 1],
    [0.92461, 0.862691, 0.661249, 1],
    [0.923607, 0.868843, 0.675517, 1],
    [0.92282, 0.874884, 0.689832, 1],
    [0.922265, 0.880812, 0.704174, 1],
    [0.921962, 0.886626, 0.718523, 1],
    [0.92193, 0.892323, 0.732859, 1],
    [0.922183, 0.897903, 0.747163, 1],
    [0.922741, 0.903364, 0.76141, 1],
    [0.92362, 0.908706, 0.77558, 1],
    [0.924837, 0.913928, 0.789648, 1],
    [0.926405, 0.919031, 0.80359, 1],
    [0.92834, 0.924015, 0.817381, 1],
    [0.930655, 0.928881, 0.830995, 1],
    [0.93336, 0.933631, 0.844405, 1],
    [0.936466, 0.938267, 0.857583, 1],
    [0.939982, 0.942791, 0.870499, 1],
    [0.943914, 0.947207, 0.883122, 1],
    [0.948267, 0.951519, 0.895421, 1],
    [0.953044, 0.955732, 0.907359, 1],
    [0.958246, 0.959852, 0.918901, 1],
    [0.963869, 0.963887, 0.930004, 1],
    [0.969909, 0.967845, 0.940623, 1],
    [0.976355, 0.971737, 0.950704, 1],
    [0.983195, 0.97558, 0.960181, 1],
    [0.990402, 0.979395, 0.968966, 1],
    [0.99793, 0.983217, 0.97692, 1],
  ],
}

/**
 * Set up color map based on options
 */
export function setupColorMap(colorMap: number[][] | 'gray' | 'igray' | 'roseus' = 'roseus'): number[][] {
  if (colorMap && typeof colorMap !== 'string') {
    if (colorMap.length < 256) {
      throw new Error('Colormap must contain 256 elements')
    }
    for (let i = 0; i < colorMap.length; i++) {
      const cmEntry = colorMap[i]
      if (cmEntry.length !== 4) {
        throw new Error('ColorMap entries must contain 4 values')
      }
    }
    return colorMap
  }

  const mapGenerator = COLOR_MAPS[colorMap as keyof typeof COLOR_MAPS]
  if (!mapGenerator) {
    throw Error("No such colormap '" + colorMap + "'")
  }

  return mapGenerator()
}

/**
 * Map one column's dB-quantized bin values into an ImageData buffer's RGBA bytes via colorMap,
 * for CSS pixel column `columnIndex` of `columnCount` total, `rowCount` bins tall. Shared by
 * spectrogram-setup.ts's full-mode canvas path (fillImageDataQuality) and
 * spectrogram-windowing.ts's windowed-mode canvas path (renderChannelToCanvas) so the two
 * rendering strategies draw identically instead of drifting - which they had: windowed clamped
 * `column[row]` into [0, 255] before indexing colorMap, full mode's fillImageDataQuality did
 * not. Clamping is the correct form (this is the form both paths are unified on): `column`
 * values are Uint8Array entries (already 0-255) for every internally-computed segment, but
 * loadFrequenciesData's externally supplied JSON (see SpectrogramPluginOptions.frequenciesDataUrl
 * in spectrogram-setup.ts) is only assumed, never runtime-validated, to already be in range - an
 * out-of-range index would otherwise read `colorMap[colorIndex]` out of bounds and throw on
 * `color[0]` off `undefined` instead of just rendering the nearest valid color. The clamped value
 * is also floored, since the same external JSON can carry fractional values, and a fractional
 * index (`colorMap[12.7]`) is just as much an out-of-bounds read as a negative one.
 *
 * Lives here (not in spectrogram-setup.ts, despite being consumed there too) so
 * spectrogram-windowing.ts - which spectrogram-setup.ts already imports SegmentManager etc. from
 * - can use it too without a spectrogram-setup.ts <-> spectrogram-windowing.ts import cycle
 * (rollup flags exactly that as a "Circular dependency" build warning if this lived on the other
 * side). This module is a dependency-free leaf both files already import scale/colormap helpers
 * from, so it's the natural shared home for a third pure colorMap-indexing helper.
 */
export function paintColumnPixels(
  data: Uint8ClampedArray,
  column: ArrayLike<number>,
  colorMap: number[][],
  columnIndex: number,
  columnCount: number,
  rowCount: number,
): void {
  for (let row = 0; row < rowCount; row++) {
    // Floor AFTER clamping: externally-supplied frequenciesDataUrl JSON can carry fractional
    // values, and a fractional index (colorMap[12.7] === undefined) would throw mid-draw
    const colorIndex = Math.floor(Math.min(255, Math.max(0, column[row])))
    const color = colorMap[colorIndex]
    const pixelIndex = ((rowCount - row - 1) * columnCount + columnIndex) * 4
    data[pixelIndex] = color[0] * 255
    data[pixelIndex + 1] = color[1] * 255
    data[pixelIndex + 2] = color[2] * 255
    data[pixelIndex + 3] = color[3] * 255
  }
}

// Conservative cross-browser per-side canvas limit (Chrome/Firefox cap a side at 32767px).
const MAX_CANVAS_DIMENSION = 32767
// Most conservative common backing-store area cap (4096 x 4096, older iOS Safari).
const MAX_CANVAS_AREA = 16777216

/**
 * Device pixel ratio to use for a spectrogram canvas backing store of the given CSS size, so
 * HiDPI displays get a crisp spectrogram (matching the axis-labels canvas, which has always
 * scaled by devicePixelRatio) while the CSS size stays unchanged. Clamped down (never below 1)
 * so neither backing dimension exceeds MAX_CANVAS_DIMENSION and the backing area stays within
 * MAX_CANVAS_AREA - very wide full-mode/windowed canvases would otherwise silently fail to
 * draw in browsers with per-side or per-area canvas limits, which is worse than a blurry one.
 */
export function getCanvasPixelRatio(cssWidth: number, cssHeight: number): number {
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1
  if (dpr <= 1 || cssWidth <= 0 || cssHeight <= 0) return 1
  return Math.max(
    1,
    Math.min(
      dpr,
      MAX_CANVAS_DIMENSION / cssWidth,
      MAX_CANVAS_DIMENSION / cssHeight,
      Math.sqrt(MAX_CANVAS_AREA / (cssWidth * cssHeight)),
    ),
  )
}

/**
 * Resample one channel's [frame][bin] columns to `targetWidth` columns: averaging when
 * downsampling, linear interpolation when upsampling. A page [startColumn, endColumn) uses
 * global target coordinates so its values match the same slice of a full resample.
 */
export function resampleChannel(
  oldMatrix: Uint8Array[],
  targetWidth: number,
  startColumn = 0,
  endColumn = targetWidth,
): Uint8Array[] {
  const oldColumns = oldMatrix.length
  const freqBins = oldMatrix[0]?.length || 0

  // Fast path for no resampling needed
  if (targetWidth === 0) return oldMatrix
  if (oldColumns === targetWidth) {
    return startColumn === 0 && endColumn === targetWidth ? oldMatrix : oldMatrix.slice(startColumn, endColumn)
  }

  const ratio = oldColumns / targetWidth

  // Always use quality resampling for accurate spectrograms
  const newMatrix: Uint8Array[] = new Array(endColumn - startColumn)

  if (ratio >= 1) {
    // Downsampling with proper averaging
    for (let i = startColumn; i < endColumn; i++) {
      const start = Math.floor(i * ratio)
      const end = Math.min(Math.ceil((i + 1) * ratio), oldColumns)
      const count = end - start

      // Always create new column to avoid reference issues
      const column = new Uint8Array(freqBins)
      if (count === 1) {
        // Single source column - copy data
        column.set(oldMatrix[start])
      } else {
        // Average multiple source columns
        for (let k = 0; k < freqBins; k++) {
          let sum = 0
          for (let j = start; j < end; j++) {
            sum += oldMatrix[j][k]
          }
          column[k] = Math.round(sum / count)
        }
      }
      newMatrix[i - startColumn] = column
    }
  } else {
    // Upsampling with linear interpolation for quality
    for (let i = startColumn; i < endColumn; i++) {
      const srcIndex = i * ratio
      const leftIndex = Math.floor(srcIndex)
      const rightIndex = Math.min(leftIndex + 1, oldColumns - 1)
      const weight = srcIndex - leftIndex

      const column = new Uint8Array(freqBins)

      if (weight === 0 || leftIndex === rightIndex) {
        // Exact match or at boundary - use nearest neighbor
        column.set(oldMatrix[leftIndex])
      } else {
        // Linear interpolation for better quality
        const leftColumn = oldMatrix[leftIndex]
        const rightColumn = oldMatrix[rightIndex]
        const invWeight = 1 - weight
        for (let k = 0; k < freqBins; k++) {
          column[k] = Math.round(leftColumn[k] * invWeight + rightColumn[k] * weight)
        }
      }
      newMatrix[i - startColumn] = column
    }
  }

  return newMatrix
}

/** Resample every channel of [channel][frame][bin] data to `targetWidth` columns (see resampleChannel). */
export function efficientResample(frequenciesData: Uint8Array[][], targetWidth: number): Uint8Array[][] {
  return frequenciesData.map((channelFreq) => resampleChannel(channelFreq, targetWidth))
}

/**
 * Format frequency value for display
 */
export function freqType(freq: number): string {
  // pick the unit from the rounded value, so 999.6 Hz reads 1.0 kHz and not 1000 Hz
  return Math.round(freq) >= 1000 ? (freq / 1000).toFixed(1) : Math.round(freq).toString()
}

/**
 * Get frequency unit for display
 */
export function unitType(freq: number): string {
  return Math.round(freq) >= 1000 ? 'kHz' : 'Hz'
}

/**
 * Get frequency value for label at given index
 */
export function getLabelFrequency(
  index: number,
  labelIndex: number,
  frequencyMin: number,
  frequencyMax: number,
  scale: 'linear' | 'logarithmic' | 'mel' | 'bark' | 'erb',
): number {
  const scaleMin = hzToScale(frequencyMin, scale)
  const scaleMax = hzToScale(frequencyMax, scale)
  return scaleToHz(scaleMin + (index / labelIndex) * (scaleMax - scaleMin), scale)
}

export type FrequencyLabelsOptions = {
  /** Background fill per channel row (default: 'rgba(68,68,68,0)') */
  bgFill: string | undefined
  /** Font size of the frequency values (default: '12px') */
  fontSizeFreq: string
  /** Font size of the units (default: '12px') */
  fontSizeUnit: string
  /** Font family (default: 'Helvetica') */
  fontType: string
  /** Color of the frequency values (default: '#fff') */
  textColorFreq: string | undefined
  /** Color of the units (default: '#fff') */
  textColorUnit: string | undefined
  /** (default: 'center') */
  textAlign: CanvasTextAlign
  /** Number of channel rows to label */
  channels: number
  /** Height of one channel row in CSS pixels */
  height: number
  /** Frequency range shown, bottom to top, in Hz */
  frequencyMin: number
  frequencyMax: number
  scale: 'linear' | 'logarithmic' | 'mel' | 'bark' | 'erb'
}

/**
 * Draw the frequency axis labels onto the labels canvas: resizes its backing store to
 * height * channels rows at window.devicePixelRatio, then paints each channel row's background
 * and its frequency/unit labels.
 */
export function drawFrequencyLabels(labelsEl: HTMLCanvasElement, opts: FrequencyLabelsOptions): void {
  const { channels, frequencyMin, frequencyMax, scale } = opts
  const frequenciesHeight = opts.height
  const bgFill = opts.bgFill || 'rgba(68,68,68,0)'
  const fontSizeFreq = opts.fontSizeFreq || '12px'
  const fontSizeUnit = opts.fontSizeUnit || '12px'
  const fontType = opts.fontType || 'Helvetica'
  const textColorFreq = opts.textColorFreq || '#fff'
  const textColorUnit = opts.textColorUnit || '#fff'
  const textAlign = opts.textAlign || 'center'
  const bgWidth = 55
  const getMaxY = frequenciesHeight || 512
  const labelIndex = 5 * (getMaxY / 256)

  // prepare canvas element for labels
  const canvasCtx = labelsEl.getContext('2d')
  if (!canvasCtx) return
  const dispScale = window.devicePixelRatio
  labelsEl.height = opts.height * channels * dispScale
  labelsEl.width = bgWidth * dispScale
  canvasCtx.scale(dispScale, dispScale)

  for (let c = 0; c < channels; c++) {
    // for each channel
    // fill background: one row-height rect per channel. (fillRect's 4th argument is a
    // HEIGHT, not an end coordinate - the historical `(1 + c) * getMaxY` overdrew every
    // row below channel c, double-painting a translucent background per extra channel.)
    canvasCtx.fillStyle = bgFill
    canvasCtx.fillRect(0, c * getMaxY, bgWidth, getMaxY)

    // render labels
    for (let i = 0; i <= labelIndex; i++) {
      canvasCtx.textAlign = textAlign
      canvasCtx.textBaseline = 'middle'

      const freq = getLabelFrequency(i, labelIndex, frequencyMin, frequencyMax, scale)
      const label = freqType(freq)
      const units = unitType(freq)
      const x = 16
      let y = (1 + c) * getMaxY - (i / labelIndex) * getMaxY

      // Make sure label remains in view
      y = Math.min(Math.max(y, c * getMaxY + 10), (1 + c) * getMaxY - 10)

      // unit label
      canvasCtx.fillStyle = textColorUnit
      canvasCtx.font = fontSizeUnit + ' ' + fontType
      canvasCtx.fillText(units, x + 24, y)
      // freq label
      canvasCtx.fillStyle = textColorFreq
      canvasCtx.font = fontSizeFreq + ' ' + fontType
      canvasCtx.fillText(label, x, y)
    }
  }
}

/**
 * Create wrapper click handler for relative position calculation
 */
export function createWrapperClickHandler(wrapper: HTMLElement, emit: (event: string, ...args: any[]) => void) {
  return (e: MouseEvent) => {
    const rect = wrapper.getBoundingClientRect()
    const relativeX = e.clientX - rect.left
    const relativeWidth = rect.width
    const relativePosition = relativeX / relativeWidth
    emit('click', relativePosition)
  }
}
