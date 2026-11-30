/*
 * Суфлёр — сопоставление распознанной речи с текстом сценария.
 *
 * Идея: держим указатель pos (следующее ожидаемое слово). При каждом
 * обновлении распознавания берём хвост гипотезы (последние ~18 слов) и
 * выравниваем его динамическим программированием по окну текста
 * [pos-10 … pos+70]. Лучший путь даёт новую позицию. Похожесть слов
 * нечёткая, чтобы прощать ошибки распознавания и окончания.
 */
(function (global) {
  'use strict';

  /** Приводит слово к сравнимому виду: нижний регистр, ё→е, без пунктуации. */
  function normalizeWord(raw) {
    return String(raw == null ? '' : raw)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^\p{L}\p{N}]+/gu, '');
  }

  /**
   * Разбивает сценарий на слова и абзацы.
   * @returns {{words: Array<{raw:string, norm:string, para:number}>, paras: number[][]}}
   */
  function tokenize(text) {
    const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    const words = [];
    const paras = [];
    let blankRun = false;

    for (const line of src.split('\n')) {
      const raws = line.match(/\S+/g) || [];
      const idxs = [];
      for (const raw of raws) {
        const norm = normalizeWord(raw);
        if (!norm) continue;
        idxs.push(words.length);
        words.push({ raw, norm, para: paras.length });
      }
      if (idxs.length) {
        paras.push(idxs);
        blankRun = false;
      } else if (paras.length && !blankRun) {
        paras.push([]); // пустая строка = вертикальный отступ
        blankRun = true;
      }
    }
    while (paras.length && paras[paras.length - 1].length === 0) paras.pop();
    return { words, paras };
  }

  /** Расстояние Левенштейна (ограниченное, для коротких слов). */
  function lev(a, b) {
    const n = a.length;
    const m = b.length;
    if (!n) return m;
    if (!m) return n;
    if (Math.abs(n - m) > 10) return Math.max(n, m);

    let prev = new Uint16Array(m + 1);
    let cur = new Uint16Array(m + 1);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
      cur[0] = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= m; j++) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        let v = prev[j - 1] + cost;
        const up = prev[j] + 1;
        if (up < v) v = up;
        const left = cur[j - 1] + 1;
        if (left < v) v = left;
        cur[j] = v;
      }
      const t = prev;
      prev = cur;
      cur = t;
    }
    return prev[m];
  }

  /** Похожесть двух нормализованных слов, 0…1. */
  function wordSim(a, b) {
    if (a === b) return 1;
    if (!a || !b) return 0;
    const la = a.length;
    const lb = b.length;
    if (Math.min(la, lb) <= 2) return 0; // короткие слова — только точное совпадение

    const lm = Math.min(la, lb);
    let p = 0;
    while (p < lm && a.charCodeAt(p) === b.charCodeAt(p)) p++;
    const ratio = p / lm;

    if (p >= 4 && Math.abs(la - lb) <= 4) return Math.max(0.76, ratio * 0.9);
    if (p >= 3 && Math.abs(la - lb) <= 1 && ratio >= 0.75) return 0.72;

    const d = lev(a, b);
    const sim = 1 - d / Math.max(la, lb);
    if (sim >= 0.85) return sim;
    if (sim >= 0.7) return sim * 0.85;
    if (sim >= 0.55) return sim * 0.45;
    return 0;
  }

  /** Вес слова: короткие служебные слова меньше влияют на уверенность. */
  function wordWeight(w) {
    return 0.45 + 0.55 * Math.min(1, w.length / 5);
  }

  /** Вклад пары «слово речи / слово текста» в выравнивание. */
  function pairScore(sim) {
    if (sim >= 0.98) return 1;
    if (sim >= 0.82) return 0.86;
    if (sim >= 0.64) return 0.6;
    if (sim >= 0.48) return 0.22;
    return -0.75; // штраф за несовпадение
  }

  const GAP_HYP = -0.55; // слово речи не нашлось в тексте
  const GAP_SCRIPT = -0.18; // слово текста пропущено

  class Aligner {
    constructor(words) {
      this.words = words || [];
      this.pos = 0;
      this.lastMatched = -1;
      this.lastConf = 0;
    }

    reset(pos) {
      const n = this.words.length;
      this.pos = Math.max(0, Math.min(n, pos | 0));
      this.lastMatched = this.pos - 1;
      this.lastConf = 0;
    }

    /**
     * @param {string[]} tokens нормализованные слова из распознавания (хвост)
     * @param {{interim?:boolean, wide?:boolean}} opts
     * @returns {{pos:number, conf:number, matches:number, matched:-1|number, advance:number}|null}
     */
    align(tokens, opts) {
      opts = opts || {};
      const W = this.words;
      const n = W.length;
      if (!n || !tokens || !tokens.length) return null;

      const H = Math.min(20, tokens.length);
      const hyp = tokens.slice(tokens.length - H);
      const wide = !!opts.wide;
      const start = Math.max(0, this.pos - (wide ? 20 : 10));
      const end = Math.min(n, this.pos + (wide ? 500 : 70));
      const C = end - start;
      if (C < 1) return null;

      const cols = C + 1;
      const dp = new Float32Array((H + 1) * cols);
      const bt = new Int8Array((H + 1) * cols);
      const sims = new Float32Array((H + 1) * cols);
      const weights = new Float32Array(H);
      let totalWeight = 0;

      for (let h = 0; h < H; h++) {
        weights[h] = wordWeight(hyp[h]);
        totalWeight += weights[h];
      }

      for (let h = 1; h <= H; h++) {
        dp[h * cols] = GAP_HYP * h;
        bt[h * cols] = 2;
      }
      for (let c = 1; c <= C; c++) {
        dp[c] = GAP_SCRIPT * c;
        bt[c] = 3;
      }

      for (let h = 1; h <= H; h++) {
        const hw = hyp[h - 1];
        const wgt = weights[h - 1];
        const row = h * cols;
        const prevRow = row - cols;
        for (let c = 1; c <= C; c++) {
          const sw = W[start + c - 1];
          const sim = wordSim(hw, sw.norm);
          const diag = dp[prevRow + c - 1] + pairScore(sim) * wgt;
          const up = dp[prevRow + c] + GAP_HYP * wgt;
          const left = dp[row + c - 1] + GAP_SCRIPT;

          let best = diag;
          let b = 1;
          if (up > best) {
            best = up;
            b = 2;
          }
          if (left > best) {
            best = left;
            b = 3;
          }
          dp[row + c] = best;
          bt[row + c] = b;
          sims[row + c] = sim;
        }
      }

      // Лучшее завершение: максимум в последней строке.
      // При равенстве предпочитаем меньший сдвиг — так меньше ложных прыжков.
      let bestC = 0;
      let bestVal = -Infinity;
      for (let c = 0; c <= C; c++) {
        const v = dp[H * cols + c];
        if (v > bestVal + 1e-6) {
          bestVal = v;
          bestC = c;
        }
      }
      if (!(bestVal > 0)) return null;

      // Обратный проход: считаем реальные совпадения и последнее слово текста.
      let h = H;
      let c = bestC;
      let matches = 0;
      let confSum = 0;
      let lastScriptIdx = -1;
      let firstScriptIdx = -1;

      while (h > 0) {
        const b = bt[h * cols + c];
        if (b === 1) {
          const s = sims[h * cols + c];
          if (s > 0) {
            matches++;
            confSum += s * weights[h - 1];
            if (lastScriptIdx < 0) lastScriptIdx = start + c - 1;
            firstScriptIdx = start + c - 1;
          }
          h--;
          c--;
        } else if (b === 2) {
          h--;
        } else if (b === 3) {
          c--;
        } else {
          break;
        }
        if (c < 0) break;
      }

      if (lastScriptIdx < 0) return null;

      const conf = totalWeight > 0 ? confSum / totalWeight : 0;
      const newPos = lastScriptIdx + 1;
      const advance = newPos - this.pos;

      const minConf = wide ? 0.5 : opts.interim ? 0.32 : 0.4;
      const minMatches = wide ? 3 : H >= 5 ? 2 : 1;

      if (matches < minMatches) return null;
      if (conf < minConf) return null;
      if (!wide && newPos < this.pos - 12) return null;
      if (!wide && advance > 6 && matches < 2) return null;
      if (!wide && advance > 25 && conf < 0.68) return null;

      return {
        pos: newPos,
        conf,
        matches,
        matched: lastScriptIdx,
        first: firstScriptIdx,
        advance
      };
    }
  }

  global.TPAlign = { normalizeWord, tokenize, wordSim, wordWeight, Aligner };
})(typeof window !== 'undefined' ? window : globalThis);
