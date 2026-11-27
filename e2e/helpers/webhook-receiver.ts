import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The SaaS's webhook endpoint, played by a local HTTP server.
 *
 * Records every request with its headers and body, and answers the way it
 * is told to: `ok` is a 200 with a JSON body, `fail` a 500, `drop` closes
 * the socket without a status (the receiver that is down), `hang` never
 * answers (the receiver that times out). The mode can change between
 * deliveries, which is how "500 twice, then 200" is staged.
 *
 * The signature is verified here with an implementation of its own —
 * `node:crypto`, not the engine's `verifySignature` — so a change to the
 * engine's signing that its own verifier happened to mirror would still be
 * caught.
 */
export type ReceiverMode = "ok" | "fail" | "drop" | "hang";

export interface Received {
  at: number;
  headers: Record<string, string>;
  body: string;
  json: Record<string, unknown> | null;
}

export class WebhookReceiver {
  readonly received: Received[] = [];
  mode: ReceiverMode = "ok";
  private server: Server | null = null;
  private port = 0;

  /** Where the Worker should post: `http://127.0.0.1:<port>/hooks`. */
  get url(): string {
    return `http://127.0.0.1:${this.port}/hooks`;
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let json: Record<string, unknown> | null = null;
        try {
          json = JSON.parse(body) as Record<string, unknown>;
        } catch {
          json = null;
        }
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(request.headers)) {
          headers[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
        }
        this.received.push({ at: Date.now(), headers, body, json });

        switch (this.mode) {
          case "ok":
            response.writeHead(200, { "content-type": "application/json" });
            response.end('{"ok":true}');
            return;
          case "fail":
            response.writeHead(500, { "content-type": "text/plain" });
            response.end("receiver is having a bad day");
            return;
          case "drop":
            request.socket.destroy();
            return;
          case "hang":
            // Never answered; the Worker's timeout decides.
            return;
        }
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Deliveries of one event type, parsed. */
  ofType(type: string): Received[] {
    return this.received.filter((entry) => entry.json?.type === type);
  }

  /** Waits until at least `n` deliveries satisfy `predicate`. */
  async waitFor(
    n: number,
    predicate: (entry: Received) => boolean = () => true,
    timeoutMs = 60_000,
  ): Promise<Received[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const matching = this.received.filter(predicate);
      if (matching.length >= n) return matching;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const matching = this.received.filter(predicate);
    throw new Error(
      `Expected ${n} deliveries, got ${matching.length} (of ${this.received.length} received in total).`,
    );
  }

  /** Nothing more arrives within `ms`: the quiet after the last delivery. */
  async settled(ms = 2_000): Promise<number> {
    let seen = this.received.length;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      if (this.received.length === seen) return seen;
      seen = this.received.length;
    }
  }
}

/**
 * `t=<unix>,v1=<hmac-sha256(secret, "<t>.<body>")>`, verified the way a
 * receiver is told to: the timestamp is part of the signed string, and
 * one older than five minutes is refused.
 */
export function verifyHeyoSignature(
  header: string | undefined,
  body: string,
  secret: string,
  now = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parts = new Map(header.split(",").map((part) => part.split("=") as [string, string]));
  const timestamp = Number(parts.get("t"));
  const provided = parts.get("v1") ?? "";
  if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}
