// Whether a send to a session by id failed because that session is gone for good: it ended, expired,
// or is stranded on a deleted deployment. Anything else, including eve's retryable "not ready yet",
// is transient, and the caller should retry or report it instead of treating the conversation as over.
import { SessionStrandedError } from "eve/channels";
import { SessionNotActiveError } from "eve/sessions";

export function sessionGone(error: unknown): boolean {
  return SessionStrandedError.is(error) || (SessionNotActiveError.is(error) && !error.retryable);
}
