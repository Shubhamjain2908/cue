/**
 * Bounded HTTP helper for shadow collectors. No credentials, no arbitrary redirects,
 * and no vendor calls unless a caller explicitly invokes it.
 */
import axios from "axios";

export interface ShadowHttpGetOptions {
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}

export interface ShadowHttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export type ShadowHttpGet = (
  url: string,
  opts: ShadowHttpGetOptions,
) => Promise<ShadowHttpResponse>;

export interface FeedDeps {
  now: () => Date;
  get: ShadowHttpGet;
  /** Optional delay between sequential collector requests (ms). Defaults to 250 in SEC. */
  paceMs?: number;
}

const ALLOWED_HOSTS = new Set([
  "cdn.cboe.com",
  "home.treasury.gov",
  "www.sec.gov",
  "data.sec.gov",
  "cdn.finra.org",
]);

const MAX_REDIRECTS = 3;

function isAllowedUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && ALLOWED_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function normalizeHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof headers !== "object" || headers === null) {
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === "string") {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.map(String).join(", ");
    }
  }
  return out;
}

/** Default adapter: 8s-style caller timeout, byte cap, same-allowlist redirects only. */
export const defaultShadowHttpGet: ShadowHttpGet = async (url, opts) => {
  let current = url;
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    if (!isAllowedUrl(current)) {
      throw new Error("shadow-http: URL host is not allowlisted");
    }
    const res = await axios.get<unknown>(current, {
      headers: opts.headers,
      timeout: opts.timeoutMs,
      maxContentLength: opts.maxBytes,
      maxBodyLength: opts.maxBytes,
      maxRedirects: 0,
      responseType: "text",
      transformResponse: [(data: unknown) => (typeof data === "string" ? data : String(data))],
      validateStatus: () => true,
    });
    const headers = normalizeHeaders(res.headers);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = headers.location;
      if (location === undefined || location.length === 0) {
        throw new Error(`shadow-http: redirect ${String(res.status)} without location`);
      }
      if (redirectCount === MAX_REDIRECTS) {
        throw new Error("shadow-http: redirect limit exceeded");
      }
      const next = new URL(location, current).toString();
      if (!isAllowedUrl(next)) {
        throw new Error("shadow-http: redirect host is not allowlisted");
      }
      current = next;
      continue;
    }
    const body = typeof res.data === "string" ? res.data : String(res.data ?? "");
    if (Buffer.byteLength(body, "utf8") > opts.maxBytes) {
      throw new Error("shadow-http: response exceeds byte cap");
    }
    return { status: res.status, body, headers };
  }
  throw new Error("shadow-http: redirect limit exceeded");
};

export function defaultFeedDeps(): FeedDeps {
  return { now: () => new Date(), get: defaultShadowHttpGet };
}
