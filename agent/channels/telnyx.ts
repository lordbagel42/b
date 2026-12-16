import { defineChannel, POST } from "eve/channels";

import { handleTelnyxHook } from "../lib/voice/telnyx-hook.js";

// Telnyx posts inbound events to /eve/v1/telnyx. Each accepted event is summarized and
// forwarded to the owner's WhatsApp. Acceptance means a valid Telnyx signature
// (TELNYX_PUBLIC_KEY) or the hook token in ?k= (B_TELNYX_HOOK). This route never replies by
// SMS and never starts a chat session.
export default defineChannel({
  routes: [POST("/eve/v1/telnyx", async (request) => handleTelnyxHook(request))],
});
