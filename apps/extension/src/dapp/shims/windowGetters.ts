// Drop-in for @walletconnect/window-getters without a computed window[name] lookup, so the build guard can keep
// refusing computed global access. Only the globals the WalletConnect SDK asks for are reachable.
const NAMES = {
  document: () => (typeof document === "undefined" ? undefined : document),
  navigator: () => (typeof navigator === "undefined" ? undefined : navigator),
  location: () => (typeof location === "undefined" ? undefined : location),
  crypto: () => (typeof crypto === "undefined" ? undefined : crypto),
  localStorage: () => { try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; } },
} as const;

export function getFromWindow<T>(name: string): T | undefined {
  return Object.hasOwn(NAMES, name) ? (NAMES[name as keyof typeof NAMES]() as T | undefined) : undefined;
}
export function getFromWindowOrThrow<T>(name: string): T {
  const v = getFromWindow<T>(name);
  if (v === undefined) throw new Error(name + " is not defined in Window");
  return v;
}
export const getDocumentOrThrow = () => getFromWindowOrThrow<Document>("document");
export const getDocument = () => getFromWindow<Document>("document");
export const getNavigatorOrThrow = () => getFromWindowOrThrow<Navigator>("navigator");
export const getNavigator = () => getFromWindow<Navigator>("navigator");
export const getLocationOrThrow = () => getFromWindowOrThrow<Location>("location");
export const getLocation = () => getFromWindow<Location>("location");
export const getCryptoOrThrow = () => getFromWindowOrThrow<Crypto>("crypto");
export const getCrypto = () => getFromWindow<Crypto>("crypto");
export const getLocalStorageOrThrow = () => getFromWindowOrThrow<Storage>("localStorage");
export const getLocalStorage = () => getFromWindow<Storage>("localStorage");
