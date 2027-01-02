import type { Request, Response, ResponseMap } from "../shared/messages";

export class ApiError extends Error {
  constructor(message: string, public readonly code: string, public readonly reviewKept = false) { super(message); }
}

function sendFailure(err: unknown): ApiError {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (/extension context invalidated/i.test(text) || /context invalidated/i.test(text)) {
    return new ApiError("The extension was reloaded or updated. Reload this page.", "RELOADED");
  }
  return new ApiError("The wallet background service stopped. Try again.", "UNAVAILABLE");
}

export async function api<T extends Request>(req: T): Promise<ResponseMap[T["type"]]> {
  let res: Response<ResponseMap[T["type"]]> | undefined;
  try {
    res = await chrome.runtime.sendMessage(req);
  } catch (e) {
    throw sendFailure(e);
  }
  if (!res || typeof res !== "object" || typeof res.ok !== "boolean") throw new ApiError("No response from the wallet service", "UNAVAILABLE");
  if (!res.ok) throw new ApiError(res.error, res.code, res.reviewKept === true);
  return res.data;
}

export const errorText = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong. Please try again.");

export function openFullPage(hash = "") {
  void chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") + hash });
  window.close();
}
