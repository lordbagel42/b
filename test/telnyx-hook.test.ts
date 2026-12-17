// Telnyx webhook forwarding to the owner's WhatsApp. No network: every request goes to the
// handler with a stub forward (and a stub verify where a test says so), and the hook token and
// the missing public key are set here, at call time.
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.B_TELNYX_HOOK = "test-hook-token-for-telnyx-hook-tests";
delete process.env.TELNYX_PUBLIC_KEY;

const { handleTelnyxHook, telnyxSummary } = await import("../agent/lib/voice/telnyx-hook.ts");

const TOKEN = process.env.B_TELNYX_HOOK;

function hookRequest(body: unknown, query = "") {
  return new Request(`https://b.example/eve/v1/telnyx${query}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function captureErrors() {
  const calls: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  return {
    calls,
    restore: () => {
      console.error = original;
    },
  };
}

const messageWithMedia = {
  data: {
    event_type: "message.received",
    id: "evt_1",
    payload: {
      id: "msg_1",
      direction: "incoming",
      from: { phone_number: "+12085550123" },
      to: [{ phone_number: "+12084086742" }],
      text: "hi there",
      media: [
        { url: "https://example.invalid/one.jpg", content_type: "image/jpeg" },
        { url: "https://example.invalid/two.jpg", content_type: "image/jpeg" },
      ],
    },
  },
};

const messageWithMediaText = 'telnyx · text from +12085550123 to +12084086742\n"hi there"\n2 media';

test("a request with the right ?k= and nothing else is accepted and forwards the summary once", async () => {
  const forwarded: string[] = [];
  const response = await handleTelnyxHook(hookRequest(messageWithMedia, `?k=${TOKEN}`), {
    forward: async (text) => {
      forwarded.push(text);
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, [messageWithMediaText]);
});

test("a wrong token with no signature is 403 and forward is never called", async () => {
  const forwarded: string[] = [];
  const response = await handleTelnyxHook(hookRequest(messageWithMedia, "?k=wrong-token"), {
    forward: async (text) => {
      forwarded.push(text);
    },
  });
  assert.equal(response.status, 403);
  assert.equal(await response.text(), "forbidden");
  assert.deepEqual(forwarded, []);
});

test("no token and no signature is 403 through the real default verify, with TELNYX_PUBLIC_KEY unset", async () => {
  const forwarded: string[] = [];
  const before = process.env.TELNYX_PUBLIC_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  try {
    const response = await handleTelnyxHook(hookRequest(messageWithMedia), {
      forward: async (text) => {
        forwarded.push(text);
      },
    });
    assert.equal(response.status, 403);
    assert.deepEqual(forwarded, []);
  } finally {
    if (before === undefined) delete process.env.TELNYX_PUBLIC_KEY;
    else process.env.TELNYX_PUBLIC_KEY = before;
  }
});

test("a message.received body becomes the exact text, with media only when there is media", () => {
  assert.equal(telnyxSummary(messageWithMedia), messageWithMediaText);

  const withoutMedia = {
    data: {
      event_type: "message.received",
      payload: {
        id: "msg_2",
        from: { phone_number: "+12085550123" },
        to: [{ phone_number: "+12084086742" }],
        text: "hi there",
      },
    },
  };
  assert.equal(telnyxSummary(withoutMedia), 'telnyx · text from +12085550123 to +12084086742\n"hi there"');

  const withEmptyMedia = {
    data: {
      event_type: "message.received",
      payload: {
        id: "msg_3",
        from: { phone_number: "+12085550123" },
        to: [{ phone_number: "+12084086742" }],
        text: "hi there",
        media: [],
      },
    },
  };
  assert.equal(telnyxSummary(withEmptyMedia), 'telnyx · text from +12085550123 to +12084086742\n"hi there"');
});

test("a long text is clipped at 400 chars with an ellipsis, and a missing text says (no text)", () => {
  const longText = "x".repeat(401);
  const longBody = {
    data: {
      event_type: "message.received",
      payload: {
        id: "msg_4",
        from: { phone_number: "+12085550123" },
        to: [{ phone_number: "+12084086742" }],
        text: longText,
      },
    },
  };
  assert.equal(
    telnyxSummary(longBody),
    `telnyx · text from +12085550123 to +12084086742\n"${"x".repeat(400)}…"`,
  );

  for (const text of [null, ""]) {
    const body = {
      data: {
        event_type: "message.received",
        payload: {
          id: "msg_5",
          from: { phone_number: "+12085550123" },
          to: [{ phone_number: "+12084086742" }],
          text,
        },
      },
    };
    assert.equal(telnyxSummary(body), "telnyx · text from +12085550123 to +12084086742\n(no text)");
  }
});

test("an unknown event type still forwards a one line summary", async () => {
  const forwarded: string[] = [];
  const body = {
    data: {
      event_type: "foo.bar",
      payload: { id: "evt_9", status: "seen" },
    },
  };
  const response = await handleTelnyxHook(hookRequest(body, `?k=${TOKEN}`), {
    forward: async (text) => {
      forwarded.push(text);
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, ["telnyx · foo.bar · id evt_9 · status seen"]);

  // A call style id, a missing status, and a body with nothing readable all stay one line.
  assert.equal(
    telnyxSummary({ data: { event_type: "call.hangup", payload: { call_control_id: "cc_1" } } }),
    "telnyx · call.hangup · id cc_1",
  );
  assert.equal(telnyxSummary({}), "telnyx · unknown event");
  assert.equal(telnyxSummary(null), "telnyx · unknown event");
});

test("a throwing forward still answers 200 and logs the failure", async () => {
  const captured = captureErrors();
  try {
    const response = await handleTelnyxHook(hookRequest(messageWithMedia, `?k=${TOKEN}`), {
      forward: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(response.status, 200);
  } finally {
    captured.restore();
  }
  assert.equal(captured.calls.length, 1);
  assert.equal(captured.calls[0]?.[0], "telnyx forward failed");
});

test("a successful forward logs the event type and the length, never the text", async () => {
  const infos: unknown[][] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => {
    infos.push(args);
  };
  try {
    const response = await handleTelnyxHook(hookRequest(messageWithMedia, `?k=${TOKEN}`), {
      forward: async () => {},
    });
    assert.equal(response.status, 200);
  } finally {
    console.info = original;
  }
  assert.equal(infos.length, 1);
  assert.equal(infos[0]?.[0], "telnyx forward sent");
  assert.deepEqual(infos[0]?.[1], { type: "message.received", chars: messageWithMediaText.length });
  // The log is what proves a delivery, so it must not carry the message itself.
  assert.equal(JSON.stringify(infos).includes("hi there"), false);
});

test("a malformed JSON body after acceptance is logged and answered 200 without forwarding", async () => {
  const forwarded: string[] = [];
  const captured = captureErrors();
  try {
    const response = await handleTelnyxHook(hookRequest("{not json", `?k=${TOKEN}`), {
      forward: async (text) => {
        forwarded.push(text);
      },
    });
    assert.equal(response.status, 200);
  } finally {
    captured.restore();
  }
  assert.deepEqual(forwarded, []);
  assert.equal(captured.calls.length, 1);
});

test("a body over the size limit is 413 and forward is never called", async () => {
  const forwarded: string[] = [];
  const big = {
    data: {
      event_type: "message.received",
      payload: {
        id: "msg_big",
        from: { phone_number: "+12085550123" },
        to: [{ phone_number: "+12084086742" }],
        text: "x".repeat(256 * 1024),
      },
    },
  };
  const response = await handleTelnyxHook(hookRequest(big, `?k=${TOKEN}`), {
    forward: async (text) => {
      forwarded.push(text);
    },
  });
  assert.equal(response.status, 413);
  assert.deepEqual(forwarded, []);
});
