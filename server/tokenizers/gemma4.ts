import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

const ASSET_URL = new URL("./gemma4-bpe.bin.br", import.meta.url);
const MAGIC = "GM4B";
const FORMAT_VERSION = 1;
const TABLE_SIZE = 1 << 20; // 1,048,576 slots (~0.49 load factor for 514,660 merges)
const TABLE_MASK = TABLE_SIZE - 1;
const MAX_VOCAB = 262_144;
const SPACE_MARKER = "\u2581"; // ▁

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface Gemma4Tokenizer {
  readonly vocabCount: number;
  readonly byteBase: number;
  readonly unkId: number;
  readonly singleChars: ReadonlyMap<number, number>;
  /** Added special tokens sorted longest-first for greedy leftmost matching. */
  readonly addedTokens: readonly { readonly text: string; readonly id: number }[];
  /** Flat open-addressed hash table: key = idA * vocabCount + idB + 1 (0 = empty). */
  readonly keys: Float64Array;
  readonly ranks: Uint32Array;
  readonly merged: Uint32Array;
}

function hashPair(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0xc2b2ae35, 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h & TABLE_MASK;
}

function readU24LE(buf: Buffer, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
}

/**
 * Loads and decodes the pinned compressed Gemma 4 BPE vocabulary from disk.
 * Designed to run lazily inside a dedicated worker thread so the main event
 * loop never blocks.
 */
export function loadGemma4Tokenizer(): Gemma4Tokenizer {
  const compressed = readFileSync(ASSET_URL);
  const raw = brotliDecompressSync(compressed);

  if (raw.length < 32 || raw.toString("ascii", 0, 4) !== MAGIC) {
    throw new Error("Invalid Gemma 4 tokenizer asset header.");
  }
  const version = raw.readUInt32LE(4);
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported Gemma 4 tokenizer asset version: ${version}`);
  }
  const vocabCount = raw.readUInt32LE(8);
  const byteBase = raw.readUInt32LE(12);
  const unkId = raw.readUInt32LE(16);
  const singleCharCount = raw.readUInt32LE(20);
  const addedCount = raw.readUInt32LE(24);
  const mergeCount = raw.readUInt32LE(28);
  if (vocabCount > MAX_VOCAB) {
    throw new Error(`Unexpected Gemma 4 vocab count: ${vocabCount}`);
  }

  let offset = 32;
  const singleChars = new Map<number, number>();
  for (let i = 0; i < singleCharCount; i++) {
    const cp = raw.readUInt32LE(offset);
    const id = raw.readUInt32LE(offset + 4);
    singleChars.set(cp, id);
    offset += 8;
  }

  const addedTokens: { text: string; id: number }[] = [];
  for (let i = 0; i < addedCount; i++) {
    const id = raw.readUInt32LE(offset);
    const len = raw.readUInt16LE(offset + 4);
    offset += 6;
    const text = utf8Decoder.decode(raw.subarray(offset, offset + len));
    offset += len;
    addedTokens.push({ text, id });
  }
  addedTokens.sort((a, b) => b.text.length - a.text.length);

  const stride = mergeCount * 3;
  const aBase = offset;
  const bBase = aBase + stride;
  const abBase = bBase + stride;

  const keys = new Float64Array(TABLE_SIZE);
  const ranks = new Uint32Array(TABLE_SIZE);
  const merged = new Uint32Array(TABLE_SIZE);

  for (let rank = 0; rank < mergeCount; rank++) {
    const o = rank * 3;
    const a = readU24LE(raw, aBase + o);
    const b = readU24LE(raw, bBase + o);
    const ab = readU24LE(raw, abBase + o);
    const key = a * vocabCount + b + 1;
    let slot = hashPair(a, b);
    while (keys[slot] !== 0) {
      slot = (slot + 1) & TABLE_MASK;
    }
    keys[slot] = key;
    ranks[slot] = rank;
    merged[slot] = ab;
  }

  return { vocabCount, byteBase, unkId, singleChars, addedTokens, keys, ranks, merged };
}

function lookupMerge(tokenizer: Gemma4Tokenizer, a: number, b: number): number {
  const { vocabCount, keys } = tokenizer;
  const target = a * vocabCount + b + 1;
  let slot = hashPair(a, b);
  while (true) {
    const k = keys[slot]!;
    if (k === target) return slot;
    if (k === 0) return -1;
    slot = (slot + 1) & TABLE_MASK;
  }
}

/**
 * Pure-JS Gemma 4 BPE encoder matching HuggingFace `tokenizers` behavior for
 * `google/gemma-4-E2B` with `add_special_tokens=False`.
 */
export function encodeGemma4(tokenizer: Gemma4Tokenizer, text: string): number[] {
  if (text.length === 0) return [];
  const out: number[] = [];
  const { addedTokens } = tokenizer;

  let cursor = 0;
  let segmentStart = 0;
  while (cursor < text.length) {
    let matched: { text: string; id: number } | null = null;
    if (text.charCodeAt(cursor) === 0x3c /* '<' */) {
      for (const token of addedTokens) {
        if (text.startsWith(token.text, cursor)) {
          matched = token;
          break;
        }
      }
    }
    if (matched) {
      if (cursor > segmentStart) {
        encodeSegment(tokenizer, text.slice(segmentStart, cursor), out);
      }
      out.push(matched.id);
      cursor += matched.text.length;
      segmentStart = cursor;
    } else {
      cursor += 1;
    }
  }
  if (segmentStart < text.length) {
    encodeSegment(tokenizer, text.slice(segmentStart), out);
  }
  return out;
}

export function countGemma4(tokenizer: Gemma4Tokenizer, text: string): number {
  return encodeGemma4(tokenizer, text).length;
}

function encodeSegment(tokenizer: Gemma4Tokenizer, segment: string, out: number[]): void {
  // Normalizer replaces ASCII space with SentencePiece metaspace (▁).
  // Pre-tokenizer splits on ASCII space, which no longer appears after normalization.
  const normalized = segment.replaceAll(" ", SPACE_MARKER);
  const tokens: number[] = [];
  const { singleChars, byteBase } = tokenizer;

  for (let i = 0; i < normalized.length; ) {
    const cp = normalized.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    const id = singleChars.get(cp);
    if (id !== undefined) {
      tokens.push(id);
    } else {
      const bytes = utf8Encoder.encode(normalized.slice(i, i + width));
      for (let j = 0; j < bytes.length; j++) {
        tokens.push(byteBase + bytes[j]!);
      }
    }
    i += width;
  }

  const n = tokens.length;
  if (n <= 1) {
    if (n === 1) out.push(tokens[0]!);
    return;
  }

  const ids = Int32Array.from(tokens);
  const prev = new Int32Array(n);
  const next = new Int32Array(n);
  const alive = new Uint8Array(n);
  const version = new Uint32Array(n);

  for (let i = 0; i < n; i++) {
    prev[i] = i - 1;
    next[i] = i + 1 < n ? i + 1 : -1;
    alive[i] = 1;
  }

  // Binary min-heap keyed by (rank, leftPos).
  const heapRank: number[] = [];
  const heapPos: number[] = [];
  const heapVerL: number[] = [];
  const heapVerR: number[] = [];
  const heapSlot: number[] = [];

  const swap = (i: number, j: number) => {
    let t = heapRank[i]!; heapRank[i] = heapRank[j]!; heapRank[j] = t;
    t = heapPos[i]!; heapPos[i] = heapPos[j]!; heapPos[j] = t;
    t = heapVerL[i]!; heapVerL[i] = heapVerL[j]!; heapVerL[j] = t;
    t = heapVerR[i]!; heapVerR[i] = heapVerR[j]!; heapVerR[j] = t;
    t = heapSlot[i]!; heapSlot[i] = heapSlot[j]!; heapSlot[j] = t;
  };

  const less = (i: number, j: number): boolean => {
    const ri = heapRank[i]!;
    const rj = heapRank[j]!;
    if (ri !== rj) return ri < rj;
    return heapPos[i]! < heapPos[j]!;
  };

  const push = (left: number, right: number) => {
    const slot = lookupMerge(tokenizer, ids[left]!, ids[right]!);
    if (slot === -1) return;
    let i = heapRank.length;
    heapRank.push(tokenizer.ranks[slot]!);
    heapPos.push(left);
    heapVerL.push(version[left]!);
    heapVerR.push(version[right]!);
    heapSlot.push(slot);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!less(i, parent)) break;
      swap(i, parent);
      i = parent;
    }
  };

  for (let i = 0; i < n - 1; i++) {
    push(i, i + 1);
  }

  while (heapRank.length > 0) {
    const left = heapPos[0]!;
    const verL = heapVerL[0]!;
    const verR = heapVerR[0]!;
    const slot = heapSlot[0]!;
    const last = heapRank.length - 1;
    if (last === 0) {
      heapRank.pop();
      heapPos.pop();
      heapVerL.pop();
      heapVerR.pop();
      heapSlot.pop();
    } else {
      heapRank[0] = heapRank.pop()!;
      heapPos[0] = heapPos.pop()!;
      heapVerL[0] = heapVerL.pop()!;
      heapVerR[0] = heapVerR.pop()!;
      heapSlot[0] = heapSlot.pop()!;
      let i = 0;
      const len = heapRank.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && less(l, smallest)) smallest = l;
        if (r < len && less(r, smallest)) smallest = r;
        if (smallest === i) break;
        swap(i, smallest);
        i = smallest;
      }
    }

    if (alive[left] === 0 || version[left] !== verL) continue;
    const right = next[left]!;
    if (right === -1 || alive[right] === 0 || version[right] !== verR) continue;

    // Apply merge: left absorbs right.
    ids[left] = tokenizer.merged[slot]!;
    version[left] = (version[left]! + 1) >>> 0;
    alive[right] = 0;
    const after = next[right]!;
    next[left] = after;
    if (after !== -1) prev[after] = left;

    const before = prev[left]!;
    if (before !== -1) push(before, left);
    if (after !== -1) push(left, after);
  }

  for (let i = 0; i !== -1; i = next[i]!) {
    out.push(ids[i]!);
  }
}
