import { Constant } from "@clarity-types/data";
import config from "@src/core/config";
import { decodeCookieValue, encodeCookieValue, supported } from "@src/data/util";

// Only cache a write scope, never an identity. SPA restarts share the same document and cookie policy.
let writeScope: string = null;
export const COOKIE_SEP = Constant.Caret;

export function getCookie(key: string, limit: boolean = false): string {
  let raw: string;
  try { raw = document.cookie; } catch { /* Sandboxed documents may deny cookie access. */ }
  if (raw) {
    let cookies: string[] = raw.split(Constant.Semicolon);
    for (let i = 0; i < cookies.length; i++) {
      let pair: string[] = cookies[i].split(Constant.Equals);
      if (pair.length > 1 && pair[0] && pair[0].trim() === key) {
        // Some browsers automatically url encode cookie values if they are not url encoded.
        // We therefore encode and decode cookie values ourselves.
        // For backwards compatability we need to consider 3 cases:
        // * Cookie was previously not encoded by Clarity and browser did not encode it
        // * Cookie was previously not encoded by Clarity and browser encoded it once or more
        // * Cookie was previously encoded by Clarity and browser did not encode it
        let [isEncoded, decodedValue] = decodeCookieValue(pair[1]);

        while (isEncoded) {
          [isEncoded, decodedValue] = decodeCookieValue(decodedValue);
        }

        // If we are limiting cookies, check if the cookie value is limited
        if (limit) {
          return decodedValue.endsWith(Constant.Tilde + "1") ? decodedValue.substring(0, decodedValue.length - 2) : null;
        }

        return decodedValue;
      }
    }
  }
  // Retry discovery if an identity is no longer visible, e.g. after a storage-access change.
  if (key === Constant.CookieKey || key === Constant.SessionKey) { writeScope = null; }
  return null;
}

export function setCookie(key: string, value: string, time: number): void {
  // only write cookies if we are currently in a cookie writing mode (and they are supported)
  // OR if we are trying to write an empty cookie (i.e. clear the cookie value out)
  if ((config.track || value == Constant.Empty) && ((navigator && navigator.cookieEnabled) || supported(document, Constant.Cookie))) {
    // Some browsers automatically url encode cookie values if they are not url encoded.
    // We therefore encode and decode cookie values ourselves.
    let encodedValue = encodeCookieValue(value);

    let expiry = new Date();
    expiry.setDate(expiry.getDate() + time);
    let expires = expiry ? Constant.Expires + expiry.toUTCString() : Constant.Empty;
    let cookie = key + "=" + encodedValue + Constant.Semicolon + expires + Constant.Path;
    if (value && writeScope !== null) {
      document.cookie = cookie + writeScope;
      return;
    }

    const labels = location.hostname ? location.hostname.split(Constant.Dot) : [];
    const embedded = window.top !== window && location.protocol === "https:";
    // On deletion, expire every candidate: an absent value cannot prove which scope was used.
    for (let i = labels.length - 2; i >= 0; i--) {
      const scope = Constant.Semicolon + Constant.Domain + Constant.Dot + labels.slice(i).join(Constant.Dot);
      document.cookie = cookie + scope;
      if (value && getCookie(key) === value) {
        writeScope = scope;
        return;
      }
    }
    document.cookie = cookie;
    if (value && (!embedded || getCookie(key) === value)) {
      writeScope = Constant.Empty;
      return;
    }
    if (embedded) {
      document.cookie = cookie + Constant.Partitioned;
      if (value && getCookie(key) === value) { writeScope = Constant.Partitioned; }
    }
    if (!value) { writeScope = null; }
  }
}
