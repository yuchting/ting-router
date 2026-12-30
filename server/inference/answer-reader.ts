import { bodyCost, type Reservation } from "./budget.ts";
import { canonicalJson, countValues, isEmpty, isObject, JSON_LIMITS, parseJsonObject, type JsonObject } from "./json.ts";
import { digestOf, isKnownPart, type OpaqueProtocol } from "./opaque-parts.ts";

/** Per character of the block that is being put together: its text and one copy. */
const TEXT_COST = 4;

/** The text field of a block that each kind of delta continues. */
const TEXT_DELTAS: Record<string, { type: string; field: string }> = { text_delta: { type: "text", field: "text" }, thinking_delta: { type: "thinking", field: "thinking" } };

/**
 * Puts the parts of an answer together as a client does, from the events that
 * were parsed anyway. It gives up for good, and without an error, as soon as
 * anything is missing, repeated, out of order or not known here. Of a stream it
 * keeps the block that is not finished yet, and nothing else.
 */
export class AnswerReader {
  private readonly protocol: OpaqueProtocol;
  private readonly memory: Reservation;
  /** Returns false if the part cannot be used. */
  private readonly onPart: (part: JsonObject) => boolean;
  private state: "open" | "complete" | "unusable" = "open";
  private count = 0;
  private hasStarted = false;
  /** Messages: the open block, the characters in it, and the input of a tool as text. */
  private block: JsonObject | null = null;
  private chars = 0;
  private input = "";
  /** Responses: how many items were announced, and digests of the finished ones. */
  private announced = 0;
  private digests = "";

  constructor(protocol: OpaqueProtocol, memory: Reservation, onPart: (part: JsonObject) => boolean) {
    this.protocol = protocol;
    this.memory = memory;
    this.onPart = onPart;
  }

  /** Whether all parts were seen up to the regular end. */
  get isComplete(): boolean {
    return this.state === "complete";
  }

  event(value: JsonObject | null): void {
    if (this.state !== "open") return;
    if (!value || !(this.protocol === "anthropic-messages" ? this.messageEvent(value) : this.responseEvent(value))) this.giveUp();
  }

  /** An answer that is not streamed. */
  body(value: JsonObject): void {
    if (this.state !== "open") return;
    const parts = this.protocol === "anthropic-messages" ? value.content : value.output;
    if (Array.isArray(parts) && (parts as unknown[]).every((part) => this.finish(part))) this.state = "complete";
    else this.giveUp();
  }

  private giveUp(): void {
    this.state = "unusable";
    this.block = null;
    this.input = "";
    this.memory.release();
  }

  private finish(part: unknown): boolean {
    if (!isObject(part) || !isKnownPart(this.protocol, part)) return false;
    this.count += 1;
    return this.onPart(part);
  }

  private messageEvent(value: JsonObject): boolean {
    const { type, index, message, content_block: opening, delta } = value;
    switch (type) {
      case "ping":
      case "message_delta":
        return true;
      case "message_start":
        if (this.hasStarted || !isObject(message) || message.role !== "assistant" || !isEmpty(message.content ?? [])) return false;
        this.hasStarted = true;
        return true;
      case "content_block_start":
        if (!this.hasStarted || this.block || index !== this.count || !isObject(opening)) return false;
        this.block = { ...opening };
        this.chars = 0;
        this.input = "";
        return this.grow(JSON.stringify(opening).length);
      case "content_block_delta":
        return this.block !== null && index === this.count && isObject(delta) && this.extend(this.block, delta);
      case "content_block_stop":
        return this.block !== null && index === this.count && this.close(this.block);
      case "message_stop":
        if (!this.hasStarted || this.block) return false;
        this.state = "complete";
        return true;
      default:
        return false;
    }
  }

  private grow(chars: number): boolean {
    this.chars += chars;
    return this.memory.hold(this.chars * TEXT_COST);
  }

  private extend(block: JsonObject, delta: JsonObject): boolean {
    const { type, partial_json: json, signature } = delta;
    if (type === "signature_delta") {
      // Whether a second one continues or replaces the first is not for this server to guess.
      if (block.type !== "thinking" || typeof signature !== "string" || !isEmpty(block.signature ?? "")) return false;
      block.signature = signature;
      return this.grow(signature.length);
    }
    if (type === "input_json_delta") {
      if (block.type !== "tool_use" || typeof json !== "string") return false;
      this.input += json;
      return this.grow(json.length);
    }
    const target = typeof type === "string" && Object.hasOwn(TEXT_DELTAS, type) ? TEXT_DELTAS[type]! : null;
    const text = target && delta[target.field];
    const before = target && block[target.field];
    if (!target || block.type !== target.type || typeof text !== "string" || typeof before !== "string") return false;
    block[target.field] = before + text;
    return this.grow(text.length);
  }

  private close(block: JsonObject): boolean {
    this.block = null;
    if (this.input !== "") {
      const values = countValues(this.input, JSON_LIMITS);
      if (values === null || !this.memory.hold(this.chars * TEXT_COST + bodyCost(this.input.length, values))) return false;
      const input = parseJsonObject(this.input);
      if (!input) return false;
      block.input = input;
    }
    const isUsable = this.finish(block);
    this.memory.release();
    return isUsable;
  }

  private responseEvent(value: JsonObject): boolean {
    const { type, output_index: index, item, response } = value;
    switch (type) {
      case "response.output_item.added":
        this.announced += 1;
        return true;
      case "response.output_item.done":
        if (index !== this.count || !isObject(item)) return false;
        this.digests += digestOf(canonicalJson(item));
        return this.memory.hold(this.digests.length * TEXT_COST) && this.finish(item);
      case "response.completed": {
        if (!isObject(response)) return false;
        const output = Array.isArray(response.output) ? (response.output as unknown[]) : [];
        // Some servers leave the items out here, and some send them only here. If both are there, a client could take either.
        const isWhole = output.length === 0 ? this.announced === this.count : this.count === 0 ? output.every((entry) => this.finish(entry)) : output.map((entry) => digestOf(canonicalJson(entry))).join("") === this.digests;
        if (isWhole) this.state = "complete";
        return isWhole;
      }
      case "response.incomplete":
      case "response.failed":
      case "error":
        return false;
      default:
        // Progress, and pieces of items that come whole as well.
        return true;
    }
  }
}
