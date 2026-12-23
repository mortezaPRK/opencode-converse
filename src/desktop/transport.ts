/** Adapts the SDK's fetch interface to Desktop's authenticated HTTP and event services. */
export function createDesktopTransport(send: (message: object) => void) {
  let closed = false;
  let nextID = 0;
  let eventID = 0;
  let events: ReadableStreamDefaultController<Uint8Array> | undefined;
  const requests = new Map<number, (response?: Response) => void>();
  const encoder = new TextEncoder();
  const event = (value: object) => {
    if (!events) return;
    // An overflowing transport must fail the conversation rather than lose an ordered reply.
    const frame = encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
    if (frame.length > 2_097_152 || (events.desiredSize ?? 0) < frame.length) {
      events.error(new Error("Desktop Converse event buffer exceeded its limit"));
      events = undefined;
      return;
    }
    events.enqueue(frame);
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (closed || url.origin !== "http://desktop.invalid")
      throw new Error("Desktop transport unavailable");
    request.signal.throwIfAborted();
    if (url.pathname === "/api/event") {
      if (events) throw new Error("Desktop event transport is already subscribed");
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            events = controller;
            send({ type: "subscribe" });
          },
          cancel() {
            events = undefined;
            if (!closed) send({ type: "unsubscribe" });
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 2_097_152 }),
      );
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    const body = request.body ? JSON.parse(await request.text()) : undefined;
    request.signal.throwIfAborted();
    if (closed || requests.size >= 64) throw new Error("Desktop request transport unavailable");
    const id = ++nextID;
    return new Promise<Response>((resolve, reject) => {
      const finish = (response?: Response) => {
        requests.delete(id);
        request.signal.removeEventListener("abort", cancel);
        if (response) resolve(response);
        else reject(request.signal.reason ?? new Error("Desktop transport closed"));
      };
      const cancel = () => finish();
      requests.set(id, finish);
      request.signal.addEventListener("abort", cancel, { once: true });
      send({ type: "request", id, path: url.pathname + url.search, method: request.method, body });
    });
  };
  return {
    fetch,
    receive(message: Record<string, unknown>) {
      switch (message.type) {
        case "response": {
          if (typeof message.id !== "number") return true;
          const finish = requests.get(message.id);
          if (!finish) return true;
          const status = message.status;
          if (
            typeof status !== "number" ||
            !Number.isInteger(status) ||
            status < 200 ||
            status > 599
          ) {
            finish();
            return true;
          }
          finish(
            new Response(
              [204, 205, 304].includes(status) ? null : JSON.stringify(message.body ?? null),
              { status, headers: { "content-type": "application/json" } },
            ),
          );
          return true;
        }
        case "connected":
          event({ id: `desktop-${++eventID}`, type: "server.connected", data: {} });
          return true;
        case "disconnected":
          if (events)
            events.error(
              new Error(
                "Desktop lost the selected server's event stream; start a new conversation to reconnect",
              ),
            );
          events = undefined;
          return true;
        case "event": {
          if (
            typeof message.eventType !== "string" ||
            !message.data ||
            typeof message.data !== "object" ||
            Array.isArray(message.data)
          )
            return true;
          event({
            id: `desktop-${++eventID}`,
            type: message.eventType,
            data: message.data,
            ...(typeof message.directory === "string"
              ? { location: { directory: message.directory } }
              : {}),
          });
          return true;
        }
        default:
          return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      events?.close();
      events = undefined;
      for (const finish of requests.values()) finish();
    },
  };
}
