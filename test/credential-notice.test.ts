// Resolving a credential notice: the edit lands, the edit is refused, or both are refused. The
// adapters are stubbed through resolveNotice's delivery seam, so no Slack, Photon, or database is
// touched. On WhatsApp Photon refuses edits, so a refusal must still leave the end state posted.
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveNotice, type NoticeDelivery } from "../agent/lib/cards/credential-notice.ts";

const notice = { app: "whatsapp", threadId: "photon:space1:agent1:direct", messageId: "pho_msg_1", name: "GITHUB_TOKEN" };

function captureErrors() {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  return {
    errors,
    restore: () => {
      console.error = original;
    },
  };
}

test("a successful edit posts no new message", async () => {
  const edited: [typeof notice, string][] = [];
  const posted: [typeof notice, string][] = [];
  await resolveNotice("page-1", "saved", notice, {
    finish: async () => true,
    edit: async (n, body) => {
      edited.push([n, body]);
    },
    post: async (n, body) => {
      posted.push([n, body]);
    },
  });
  assert.equal(edited.length, 1);
  assert.equal(edited[0]![0], notice);
  assert.match(edited[0]![1], /^GITHUB_TOKEN\n:white_check_mark: saved GITHUB_TOKEN at \d\d:\d\d UTC$/);
  assert.deepEqual(posted, []);
});

test("a refused edit posts the end state as a new message in the same thread", async () => {
  const { errors, restore } = captureErrors();
  const posted: [typeof notice, string][] = [];
  try {
    await resolveNotice("page-2", "saved", notice, {
      finish: async () => true,
      edit: async () => {
        throw new Error("422 VALIDATION_FAILED: Content type message.update cannot be sent with POST /messages");
      },
      post: async (n, body) => {
        posted.push([n, body]);
        return { messageId: "pho_msg_2" };
      },
    });
  } finally {
    restore();
  }
  assert.equal(posted.length, 1);
  assert.equal(posted[0]![0], notice);
  assert.equal(posted[0]![0].threadId, notice.threadId);
  assert.match(posted[0]![1], /^GITHUB_TOKEN\n:white_check_mark: saved GITHUB_TOKEN at \d\d:\d\d UTC$/);
  // The edit failure is still logged, with the page and state, before the fallback is attempted.
  assert.equal(errors.length, 1);
  assert.equal(errors[0]![0], "credential notice edit failed");
  assert.equal(errors[0]![1], "page-2");
  assert.equal(errors[0]![2], "saved");
  assert.match(String(errors[0]![3]), /422 VALIDATION_FAILED/);
});

test("when the edit and the fallback post both fail, resolveNotice does not throw", async () => {
  const { errors, restore } = captureErrors();
  let posts = 0;
  try {
    await assert.doesNotReject(
      resolveNotice("page-3", "expired", notice, {
        finish: async () => true,
        edit: async () => {
          throw new Error("edit refused");
        },
        post: async () => {
          posts++;
          throw new Error("post refused");
        },
      }),
    );
  } finally {
    restore();
  }
  assert.equal(posts, 1);
  // Both failures are logged under the same line: the edit first, then the fallback.
  assert.deepEqual(
    errors.map((e) => [e[0], e[1], e[2], String(e[3])]),
    [
      ["credential notice edit failed", "page-3", "expired", "edit refused"],
      ["credential notice edit failed", "page-3", "expired", "post refused"],
    ],
  );
});

test("an already-finished notice edits nothing and posts nothing", async () => {
  let deliveries = 0;
  const stub: NoticeDelivery = {
    finish: async () => false,
    edit: async () => {
      deliveries++;
    },
    post: async () => {
      deliveries++;
    },
  };
  await resolveNotice("page-4", "replaced", notice, stub);
  assert.equal(deliveries, 0);
});
