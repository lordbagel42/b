# Outbound voice greetings

The calls API and Asterisk dialplan are external to this repo. For each outbound
`b-voice` call, allocate a fresh UUID before originating, pass it as `B_CALL_ID`
to the answering leg and use that UUID as the first argument to `AudioSocket`.
Return it as `b_call_id` (canonical UUID or 32 hex digits) alongside the distinct
API `call_id` on both `POST /v1/calls` and `GET /v1/calls/{call_id}`. Mark the
call `answered` before opening AudioSocket. Use fresh unrelated UUIDs for inbound
calls. Never reuse an outbound UUID or set it globally on the bridge.

Update and restart `bridge.py` separately on the PBX; the Eve build doesn't
install it. Preserve the `x-b-call-id` upgrade header through any proxy. The
authenticated bridge forwards the UUID from AudioSocket's binary ID frame.
The app stores a greeting and source session only when the API provides the
mapping. It claims them once, before the ring timeout, and verifies the live
mapping and status via GET. Missing IDs, older bridges, early connections before
storage, and unverified calls get “Hey.” without the originating history. A
queued greeting is not confirmation that anyone heard it.
