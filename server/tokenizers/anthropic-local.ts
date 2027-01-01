/**
 * Uncalibrated local heuristic for Anthropic Claude token counts.
 *
 * Anthropic publishes no official offline tokenizer for Claude 4/5 models. This
 * linear-time heuristic assigns fixed, uncalibrated per-codepoint weights and
 * is always labeled `Estimated` in API responses and the console. Do not treat
 * these weights as measured ratios for any specific Claude model; use on-demand
 * `POST /v1/messages/count_tokens` verification for upstream counts.
 *
 * Fixed weights (summed and rounded up, minimum 1 for non-empty text):
 * - ASCII whitespace (`\s`): 0.18
 * - ASCII letters (`A-Z`, `a-z`): 0.26
 * - ASCII digits (`0-9`): 0.50
 * - ASCII punctuation/symbols: 0.52
 * - CJK / Hiragana / Katakana / Hangul: 0.90
 * - Other non-ASCII: 0.45 per UTF-8 byte
 */
export function countAnthropicLocal(text: string): number {
  if (text.length === 0) return 0;

  let score = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;

    if (cp <= 0x7f) {
      if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0c || cp === 0x0b) {
        score += 0.18;
      } else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
        score += 0.26;
      } else if (cp >= 0x30 && cp <= 0x39) {
        score += 0.5;
      } else {
        score += 0.52;
      }
    } else if (isCjkOrKanaOrHangul(cp)) {
      score += 0.9;
    } else {
      const utf8Bytes = cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      score += utf8Bytes * 0.45;
    }
  }

  return Math.max(1, Math.ceil(score));
}

function isCjkOrKanaOrHangul(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) // CJK symbols and punctuation
    || (cp >= 0x3040 && cp <= 0x30ff) // Hiragana & Katakana
    || (cp >= 0x3400 && cp <= 0x4dbf) // CJK Unified Ideographs Extension A
    || (cp >= 0x4e00 && cp <= 0x9fff) // CJK Unified Ideographs
    || (cp >= 0xac00 && cp <= 0xd7af) // Hangul Syllables
    || (cp >= 0xff00 && cp <= 0xffef) // Halfwidth and Fullwidth Forms
    || (cp >= 0x20000 && cp <= 0x2fa1f) // CJK Unified Ideographs Extensions B-F
  );
}
