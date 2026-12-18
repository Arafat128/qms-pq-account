import type { Request, Response, ResponseMap } from "../shared/messages";

export class ApiError extends Error {
  constructor(message: string, public readonly code: string, public readonly reviewKept = false) { super(message); }
}

export async function api<T extends Request>(req: T): Promise<ResponseMap[T["type"]]> {
  let res: Response<ResponseMap[T["type"]]> | undefined;
  try {
    res = await chrome.runtime.sendMessage(req);
  } catch {
    throw new ApiError("The wallet service is waking up. Try again.", "UNAVAILABLE");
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
