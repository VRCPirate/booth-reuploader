import { EnvHttpProxyAgent } from "undici";

export const BOOTH_SESSION_COOKIE_NAME = "_plaza_session_nktz7u";

export interface BoothOrder {
  id: string;
  title: string;
  createdAt?: string;
  url: string;
}

export interface BoothDownload {
  name: string;
  url: string;
  contentLength?: number;
  contentType?: string;
}

export interface BoothDebugEvent {
  phase: "request" | "response" | "parse" | "network";
  method?: string;
  url?: string;
  status?: number;
  statusText?: string;
  contentType?: string;
  contentLength?: string | null;
  detail?: string;
}

export interface BoothClientOptions {
  cookie: string;
  origin?: string;
  fetch?: typeof globalThis.fetch;
  onDebug?: (event: BoothDebugEvent) => void;
  useEnvProxy?: boolean;
  proxy?: string;
}

const decodeHtml = (value: string): string =>
  value
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();

const toBoothCookieHeader = (value: string): string => {
  const trimmed = value.trim();
  const prefix = `${BOOTH_SESSION_COOKIE_NAME}=`;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
};
export class BoothClient {
  readonly #cookie: string;
  readonly #dispatcher?: EnvHttpProxyAgent;
  readonly #origin: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #onDebug: (event: BoothDebugEvent) => void;
  #debug(event: BoothDebugEvent): void {
    this.#onDebug(event);
  }
  #cookieDebugDetails(): string {
    const value = this.#cookie.slice(`${BOOTH_SESSION_COOKIE_NAME}=`.length);
    return `cookieName=${BOOTH_SESSION_COOKIE_NAME} cookieValueLength=${value.length}`;
  }
  #request(input: string | URL, init: RequestInit): Promise<Response> {
    if (!this.#dispatcher) return this.#fetch(input, init);
    return this.#fetch(input, {
      ...init,
      dispatcher: this.#dispatcher,
    } as RequestInit & { dispatcher: EnvHttpProxyAgent });
  }

  constructor(options: BoothClientOptions) {
    if (!options.cookie.trim()) {
      throw new Error("A Booth session cookie is required");
    }
    this.#dispatcher =
      options.fetch || (!options.proxy && options.useEnvProxy === false)
        ? undefined
        : new EnvHttpProxyAgent({
            httpProxy: options.proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy,
            httpsProxy: options.proxy ?? process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy,
          });
    this.#cookie = toBoothCookieHeader(options.cookie);
    this.#origin = options.origin ?? "https://accounts.booth.pm";
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#onDebug = options.onDebug ?? (() => {});
  }

  async listOrders(page = 1): Promise<BoothOrder[]> {
    const html = await this.#getHtml(`/orders${page > 1 ? `?page=${page}` : ""}`);
    const orders = [...html.matchAll(/<a\b[^>]*\bhref\s*=\s*["'](\/orders\/\d+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map(
      ([, path, body]) => {
        const text = decodeHtml(body ?? "");
        const title = text.match(/(?:completed|pending)\s+(.+?)\s+Created At:/i)?.[1] ?? text;
        const createdAt = text.match(/Created At:\s*([^<]+)$/i)?.[1]?.trim();
        return {
          id: path!.split("/").pop()!,
          title: title.trim(),
          createdAt,
          url: new URL(path!, this.#origin).toString(),
        };
      },
    );
    if (orders.length === 0) {
      this.#debug({
        phase: "parse",
        method: "GET",
        url: new URL(`/orders${page > 1 ? `?page=${page}` : ""}`, this.#origin).toString(),
        detail: `No order links matched. Response preview: ${html.replace(/\s+/g, " ").slice(0, 240)}`,
      });
      throw new Error("No orders found. The Booth session may be invalid, or Booth returned an unexpected page.");
    }
    return orders;
  }

  async getDownloads(order: BoothOrder | string): Promise<BoothDownload[]> {
    const path =
      typeof order === "string"
        ? /^\d+$/.test(order.trim())
          ? `/orders/${order.trim()}`
          : order
        : order.url;
    const html = await this.#getHtml(path);
    const downloads: BoothDownload[] = [];
    for (const item of html.split('<div class="legacy-list-item">').slice(1)) {
      const name = decodeHtml(item.match(/<b>([\s\S]*?)<\/b>/)?.[1] ?? "");
      const downloadUrl = item.match(/data-href="([^"]+)"[^>]*data-is-external="false"/)?.[1];
      if (name && downloadUrl) {
        downloads.push({ name, url: new URL(downloadUrl, this.#origin).toString() });
      }
    }

    return downloads;
  }

  async download(file: BoothDownload): Promise<ReadableStream<Uint8Array>> {
    this.#debug({ phase: "request", method: "GET", url: file.url, detail: "redirect=follow" });
    const response = await this.#request(file.url, {
      headers: { cookie: this.#cookie },
      redirect: "follow",
    });
    this.#debug({
      phase: "response",
      method: "GET",
      url: response.url || file.url,
      status: response.status,
      statusText: response.statusText,
      contentType: response.headers.get("content-type") ?? undefined,
      contentLength: response.headers.get("content-length"),
      detail: response.url && response.url !== file.url ? `redirectedFrom=${file.url}` : undefined,
    });
    if (!response.ok) throw new Error(`Booth download failed (${response.status} ${response.statusText})`);
    if (!response.body) throw new Error(`Booth returned an empty response for ${file.name}`);
    return response.body;
  }

  async downloadSource(file: BoothDownload): Promise<BoothDownload & { body: ReadableStream<Uint8Array> }> {
    this.#debug({ phase: "request", method: "GET", url: file.url, detail: "redirect=follow" });
    const response = await this.#request(file.url, {
      headers: { cookie: this.#cookie },
      redirect: "follow",
    });
    this.#debug({
      phase: "response",
      method: "GET",
      url: response.url || file.url,
      status: response.status,
      statusText: response.statusText,
      contentType: response.headers.get("content-type") ?? undefined,
      contentLength: response.headers.get("content-length"),
      detail: response.url && response.url !== file.url ? `redirectedFrom=${file.url}` : undefined,
    });
    if (!response.ok) throw new Error(`Booth download failed (${response.status} ${response.statusText})`);
    if (!response.body) throw new Error(`Booth returned an empty response for ${file.name}`);
    const length = response.headers.get("content-length");
    return {
      ...file,
      body: response.body,
      contentLength: length ? Number(length) : undefined,
      contentType: response.headers.get("content-type") ?? undefined,
    };
  }

  async #getHtml(path: string): Promise<string> {
    const url = new URL(path, this.#origin);
    this.#debug({
      phase: "request",
      method: "GET",
      url: url.toString(),
      detail: this.#cookieDebugDetails(),
    });
    let response: Response;
    try {
      response = await this.#request(url, {
        headers: { cookie: this.#cookie, accept: "text/html" },
      });
    } catch (error) {
      this.#debug({
        phase: "network",
        method: "GET",
        url: url.toString(),
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    this.#debug({
      phase: "response",
      method: "GET",
      url: response.url || url.toString(),
      status: response.status,
      statusText: response.statusText,
      contentType: response.headers.get("content-type") ?? undefined,
      contentLength: response.headers.get("content-length"),
    });
    if (!response.ok) throw new Error(`Booth request failed (${response.status} ${response.statusText})`);
    if (response.url && new URL(response.url).pathname.includes("login")) {
      throw new Error("Booth authentication failed: the session cookie was rejected.");
    }
    return response.text();
  }
}
