export interface UnexpectedError { name: string; message: string }

function describe(e: unknown): UnexpectedError {
  if (typeof DOMException !== "undefined" && e instanceof DOMException) return { name: e.name, message: e.message };
  if (e instanceof Error) return { name: e.name, message: e.message };
  return { name: typeof e, message: typeof e === "string" ? e : "Non-error value thrown" };
}

/** Diagnostic text for the extension's own console: removes addresses, calldata, URLs and local file paths. */
export function safeErrorLog(e: unknown): string {
  const d = describe(e);
  return (d.name + ": " + d.message)
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/chrome-extension:\/\/\S+/gi, "<extension>")
    .replace(/0x[0-9a-fA-F]{8,}/g, "<hex>")
    .replace(/(?:[A-Za-z]:\\|\/(?:home|tmp|workspace|Users|mnt)\/)[^\s)]*/g, "<path>")
    .slice(0, 300);
}

/** Maps unexpected transport and estimation failures to safe, specific messages. */
export function mapUnexpectedError(e: unknown, requestType?: string): { code: string; error: string } | null {
  const d = describe(e);
  const text = d.name + " " + d.message;
  const reviewing = requestType === "reviewSwap" || requestType === "reviewSend" || requestType === "reviewTokenSend" || requestType === "dappReviewTx";
  const after = reviewing ? " Nothing was signed." : "";
  if (d.name === "TimeoutError" || d.name === "AbortError" || /timed out|aborted due to timeout/i.test(text)) {
    return { code: "NETWORK_TIMEOUT", error: "The network request timed out." + after + " Try again in a moment." };
  }
  if (/rate limit|too many requests|\bHTTP 429\b/i.test(text)) {
    return { code: "RATE_LIMITED", error: "The network is rate limiting requests." + after + " Wait a moment and try again." };
  }
  if (/Failed to fetch|NetworkError|Network request failed|fetch failed|ECONN|ENOTFOUND|could not reach/i.test(text)) {
    return { code: "NETWORK_UNAVAILABLE", error: "Couldn't connect to the network." + after + " Check your connection and try again." };
  }
  if (d.name === "SyntaxError") {
    return { code: "INVALID_RESPONSE", error: reviewing
      ? "The wallet couldn't prepare this transaction because it received data it couldn't read. Nothing was signed. Try again."
      : "The wallet received data it couldn't read. Try again." };
  }
  if (reviewing) {
    return { code: requestType === "reviewSwap" ? "SWAP_REVIEW_FAILED" : "REVIEW_FAILED",
      error: requestType === "reviewSwap"
        ? "Couldn't prepare this swap or estimate its network fee. Nothing was signed. Try again, or change the amount."
        : "Couldn't prepare this transaction or estimate its network fee. Nothing was signed. Try again." };
  }
  return null;
}
