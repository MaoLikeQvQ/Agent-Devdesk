import { sessionCommandTimeout } from "../workspace/session-policy.js";

const idleMs = 10 * 60_000;

// The model, a tool and the next model call are different waits. A running
// session_check has its own process timeout, including when it produces no text.
export function discussionTimeout() {
  const timeout = new AbortController();
  const expire = () => timeout.abort();
  let timer = setTimeout(expire, idleMs);
  let checking = false;
  let closed = false;
  return {
    signal: timeout.signal,
    progress(command = checking) {
      if (closed || timeout.signal.aborted) return;
      if (checking === command) {
        timer.refresh();
        return;
      }
      checking = command;
      clearTimeout(timer);
      timer = setTimeout(expire, idleMs + (checking ? sessionCommandTimeout : 0));
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
