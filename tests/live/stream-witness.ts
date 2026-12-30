// Bounded, read-only SSE observation. The server, not the observer, owns stream validation and delivery.
import { createParser } from "eventsource-parser";
import type { Json } from "./plan.ts";

const MAX_BYTES = 2 * 1024 * 1024;

export class StreamWitness {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly parser: ReturnType<typeof createParser>;
  private bytes = 0;
  private invalid = false;

  constructor(observe: (frame: Json) => void) {
    this.parser = createParser({
      maxBufferSize: MAX_BYTES,
      // Unknown SSE fields and invalid retry hints are ignored, as in the server reader.
      onError: (error) => { if (error.type === "max-buffer-size-exceeded") this.invalid = true; },
      onEvent: ({ data }) => {
        if (this.invalid || data === "[DONE]") return;
        const frame: unknown = JSON.parse(data);
        if (typeof frame !== "object" || frame === null || Array.isArray(frame)) this.invalid = true;
        else observe(frame as Json);
      },
    });
  }

  get failed(): boolean {
    return this.invalid;
  }

  feed(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    if (this.bytes > MAX_BYTES) this.invalid = true;
    else this.inspect(() => this.parser.feed(this.decoder.decode(chunk, { stream: true })));
  }

  end(): void {
    this.inspect(() => this.parser.feed(`${this.decoder.decode()}\n\n`));
  }

  private inspect(read: () => void): void {
    if (this.invalid) return;
    try {
      read();
    } catch {
      this.invalid = true;
    }
  }
}
