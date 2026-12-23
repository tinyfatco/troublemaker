/** Text shown when a message could not be sent, from the failed response. */
export function messageErrorText(body: string, status?: number): string {
  let code: unknown;
  try {
    code = (JSON.parse(body) as { error?: unknown } | null)?.error;
  } catch {
    // Not a coded refusal; show what the server said.
  }
  if (code === 'too_many_runs') {
    return "That message wasn't sent: too many are already waiting on this agent. Send it again once the agent finishes.";
  }
  return body || `HTTP ${status}`;
}
