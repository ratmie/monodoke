'use strict';
// 前の写真と今の映像の位置ずれを、小さいグレー画像の縁で測る（App/PeekAlign.swift の簡略版）。
// 画像も数値も端末の外に出さず、保存もしない。
// 片付けた後は物が減るので、区画ごとの相関のうち良い方の6割だけを使う。
const Align = (() => {
  const LONG = 96; // 細かい層の長辺
  const SEARCH = 0.25; // 探す横・縦のずれ（画面比）
  // しきい値は合成画像を想定した値。実写と実機では未調整。
  const FOUND = 0.5, FIT = 0.6, FIT_EXIT = 0.55;
  const FIT_SHIFT = 0.035, FIT_SHIFT_EXIT = 0.05, FIT_ZOOM = 0.07, FIT_ZOOM_EXIT = 0.1;
  const NEAR_SHIFT = 0.2, NEAR_ZOOM = 0.2;

  /** source の (sx,sy,sw,sh) を、細かい層の大きさのグレー画像にする。4倍で描いてから平均する。 */
  function gray(source, sx, sy, sw, sh, portrait, canvas) {
    const w = portrait ? LONG * 9 / 16 : LONG, h = portrait ? LONG : LONG * 9 / 16;
    canvas.width = w * 4;
    canvas.height = h * 4;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const data = new Float32Array(w * h);
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4;
        data[(y >> 2) * w + (x >> 2)] += (rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114) / 16;
      }
    }
    return { w, h, data };
  }

  function half({ w, h, data }) {
    const nw = w >> 1, nh = h >> 1;
    const next = new Float32Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const i = 2 * y * w + 2 * x;
        next[y * nw + x] = (data[i] + data[i + 1] + data[i + w] + data[i + w + 1]) / 4;
      }
    }
    return { w: nw, h: nh, data: next };
  }

  /** 勾配の大きさを画像ごとの強さで正規化し（明るさの差に耐える）、3x3でぼかす。 */
  function edges({ w, h, data }) {
    const magnitude = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        magnitude[i] = Math.abs(data[i + 1] - data[i - 1]) + Math.abs(data[i + w] - data[i - w]);
      }
    }
    const strong = Math.max(24, Float32Array.from(magnitude).sort()[Math.floor(w * h * 0.93)]);
    const norm = magnitude.map((m) => Math.min(1, Math.max(0, m - 8) / strong));
    const out = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += norm[(y + dy) * w + x + dx];
        out[y * w + x] = sum / 9;
      }
    }
    return { w, h, data: out };
  }

  /** 中央を中心に scale 倍する。範囲外は -1（比べない）。 */
  function warp({ w, h, data }, scale) {
    const out = new Float32Array(w * h).fill(-1);
    for (let y = 0; y < h; y++) {
      const sy = h / 2 + (y + 0.5 - h / 2) / scale - 0.5;
      if (sy < 0 || sy > h - 1) continue;
      const y0 = Math.floor(sy), y1 = Math.min(h - 1, y0 + 1), fy = sy - y0;
      for (let x = 0; x < w; x++) {
        const sx = w / 2 + (x + 0.5 - w / 2) / scale - 0.5;
        if (sx < 0 || sx > w - 1) continue;
        const x0 = Math.floor(sx), x1 = Math.min(w - 1, x0 + 1), fx = sx - x0;
        out[y * w + x] = (data[y0 * w + x0] * (1 - fx) + data[y0 * w + x1] * fx) * (1 - fy)
          + (data[y1 * w + x0] * (1 - fx) + data[y1 * w + x1] * fx) * fy;
      }
    }
    return { w, h, data: out };
  }

  /** ref を (u,v) 画素ずらして cur に重ねた一致度（-1〜1）。区画ごとの相関の上位6割の平均。 */
  function score(cur, ref, u, v) {
    const { w, h } = cur;
    const cols = w < h ? 3 : 5, rows = w < h ? 5 : 3;
    const sums = new Float64Array(cols * rows * 6); // n, a, b, aa, bb, ab
    for (let y = Math.max(0, v); y < Math.min(h, h + v); y++) {
      const row = Math.floor(y * rows / h) * cols;
      for (let x = Math.max(0, u); x < Math.min(w, w + u); x++) {
        const b = ref.data[(y - v) * w + x - u];
        if (b < 0) continue;
        const a = cur.data[y * w + x];
        const k = (row + Math.floor(x * cols / w)) * 6;
        sums[k] += 1; sums[k + 1] += a; sums[k + 2] += b;
        sums[k + 3] += a * a; sums[k + 4] += b * b; sums[k + 5] += a * b;
      }
    }
    const enough = 0.4 * w * h / (cols * rows);
    const found = [];
    for (let k = 0; k < sums.length; k += 6) {
      const n = sums[k];
      if (n < enough) continue;
      const va = sums[k + 3] / n - (sums[k + 1] / n) ** 2;
      const vb = sums[k + 4] / n - (sums[k + 2] / n) ** 2;
      const flatA = va < 0.0009, flatB = vb < 0.0009;
      if (flatA && flatB) continue; // どちらも模様がない区画は数えない
      found.push(flatA || flatB ? 0 : (sums[k + 5] / n - sums[k + 1] * sums[k + 2] / (n * n)) / Math.sqrt(va * vb));
    }
    if (found.length < 4) return 0;
    found.sort((a, b) => b - a);
    const used = Math.max(4, Math.ceil(found.length * 0.6));
    return found.slice(0, used).reduce((sum, s) => sum + s, 0) / used;
  }

  /** 縁の地図を [細かい, 粗い] で作る。 */
  const prepare = (image) => [edges(image), edges(half(image))];

  /** 戻り値の dx, dy は画面比、zoom は ln(拡大率)。 */
  function estimate(reference, current) {
    const [fine, coarse] = prepare(current);
    const maxU = Math.round(coarse.w * SEARCH), maxV = Math.round(coarse.h * SEARCH);
    let best = { score: -2, zoom: 0, u: 0, v: 0 };
    for (const zoom of [-0.16, -0.08, 0, 0.08, 0.16]) {
      const warped = warp(reference[1], Math.exp(zoom));
      for (let v = -maxV; v <= maxV; v++) {
        for (let u = -maxU; u <= maxU; u++) {
          const s = score(coarse, warped, u, v);
          if (s > best.score) best = { score: s, zoom, u, v };
        }
      }
    }
    let local = { score: -2, zoom: best.zoom, u: best.u * 2, v: best.v * 2 };
    for (const step of [-0.04, 0, 0.04]) {
      const warped = warp(reference[0], Math.exp(best.zoom + step));
      for (let v = best.v * 2 - 2; v <= best.v * 2 + 2; v++) {
        for (let u = best.u * 2 - 2; u <= best.u * 2 + 2; u++) {
          const s = score(fine, warped, u, v);
          if (s > local.score) local = { score: s, zoom: best.zoom + step, u, v };
        }
      }
    }
    return { score: local.score, zoom: local.zoom, dx: local.u / fine.w, dy: local.v / fine.h };
  }

  /** 推定を続けて受け取り、'fit'（ぴったり）'near'（ちかい）''（なし）を返す。ちらつきを抑える。 */
  function tracker() {
    let level = '', fitRun = 0, missRun = 0;
    return (e) => {
      const within = (shift, zoom) => Math.abs(e.dx) <= shift && Math.abs(e.dy) <= shift && Math.abs(e.zoom) <= zoom;
      const fits = level === 'fit'
        ? e.score >= FIT_EXIT && within(FIT_SHIFT_EXIT, FIT_ZOOM_EXIT)
        : e.score >= FIT && within(FIT_SHIFT, FIT_ZOOM);
      fitRun = fits ? fitRun + 1 : 0;
      if (e.score >= FOUND && within(NEAR_SHIFT, NEAR_ZOOM)) {
        missRun = 0;
        level = fits && (level === 'fit' || fitRun >= 2) ? 'fit' : 'near'; // ぴったりは2回続けて
      } else if (++missRun >= 2) level = '';
      return level;
    };
  }

  return { gray, prepare, estimate, tracker };
})();
