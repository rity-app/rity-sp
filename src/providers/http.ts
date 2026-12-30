// ==================== SHARED HTTP RETRY & SSE READER ====================
import { logDiagnostic, sanitizeUrlForDiagnostics } from "../diagnostics.ts";

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

class HttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, message: string) {
    super(`API ${status}: ${message}`);
    this.name = "HttpError";
    this.status = status;
    this.retryable = isRetryableStatus(status);
  }
}

async function readErrorBody(resp: Response): Promise<string> {
  const errText = await resp.text();
  try {
    const errJson = JSON.parse(errText) as {
      error?: { message?: string };
      message?: string;
    };
    return errJson.error?.message || errJson.message || errText;
  } catch {
    return errText;
  }
}

function abortableDelay(
  ms: number,
  signal?: AbortSignal | null,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Execution aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Execution aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(resp: Response): number | null {
  const raw = resp.headers?.get?.("retry-after");
  if (!raw) return null;
  const trimmed = raw.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(secs * 1000, 30_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, 30_000) : 0;
  }
  return null;
}

export interface FetchWithRetryOptions {
  maxAttempts?: number;
  signal?: AbortSignal | null | undefined;
  fetchImpl?: typeof fetch;
  /** Optional log source tag (defaults to "http:fetch"). */
  logSource?: string;
  /**
   * Called on a non-OK HTTP response before retry/throw logic.
   * Return `"retry-now"` to retry immediately without consuming a retry attempt
   * (e.g., stripping an unsupported optional request parameter on HTTP 400).
   */
  onNonOk?: (
    resp: Response,
    errMsg: string,
  ) => "retry-now" | undefined | Promise<"retry-now" | undefined>;
}

function pickSafeResponseHeaders(
  resp: Response,
): Record<string, string> | undefined {
  const getHeader = resp.headers?.get?.bind(resp.headers);
  if (!getHeader) return undefined;
  const out: Record<string, string> = {};
  for (const name of [
    "content-type",
    "x-request-id",
    "cf-ray",
    "retry-after",
  ]) {
    const val = getHeader(name);
    if (val) out[name] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function fetchWithRetry(
  url: string,
  getInit: RequestInit | (() => RequestInit),
  {
    maxAttempts = 3,
    signal = null,
    fetchImpl = fetch,
    logSource = "http:fetch",
    onNonOk,
  }: FetchWithRetryOptions = {},
): Promise<Response> {
  let attempt = 0;
  let lastErr: unknown = null;
  const safeUrl = sanitizeUrlForDiagnostics(url, url);

  while (attempt < maxAttempts) {
    if (signal?.aborted) {
      throw new DOMException("Execution aborted", "AbortError");
    }

    const init = typeof getInit === "function" ? getInit() : getInit;
    const method = (init.method || "GET").toUpperCase();
    const startedAt = Date.now();

    try {
      const resp = await fetchImpl(url, {
        ...init,
        ...(signal ? { signal } : {}),
      });
      const durationMs = Date.now() - startedAt;

      if (resp.ok) {
        logDiagnostic("debug", logSource, `${method} ${resp.status}`, {
          method,
          url: safeUrl,
          status: resp.status,
          attempt: attempt + 1,
          durationMs,
        });
        return resp;
      }

      const errMsg = await readErrorBody(resp);
      const retryable = isRetryableStatus(resp.status);
      const willRetry = retryable && attempt < maxAttempts - 1;
      const delayMs = willRetry
        ? (parseRetryAfterMs(resp) ?? 1000 * 2 ** attempt)
        : null;

      if (onNonOk) {
        const action = await onNonOk(resp, errMsg);
        if (action === "retry-now") {
          logDiagnostic(
            "warn",
            logSource,
            `${method} ${resp.status} (retry-now)`,
            {
              method,
              url: safeUrl,
              status: resp.status,
              attempt: attempt + 1,
              durationMs,
              error: errMsg,
            },
          );
          continue;
        }
      }

      if (willRetry && delayMs !== null) {
        logDiagnostic(
          "warn",
          logSource,
          `${method} ${resp.status} (retrying)`,
          {
            method,
            url: safeUrl,
            status: resp.status,
            attempt: attempt + 1,
            maxAttempts,
            durationMs,
            retryDelayMs: delayMs,
            error: errMsg,
          },
        );
        await abortableDelay(delayMs, signal);
        attempt++;
        continue;
      }

      const errHeaders = pickSafeResponseHeaders(resp);
      logDiagnostic("error", logSource, `${method} ${resp.status}: ${errMsg}`, {
        method,
        url: safeUrl,
        status: resp.status,
        attempt: attempt + 1,
        maxAttempts,
        durationMs,
        retryable,
        ...(errHeaders ? { responseHeaders: errHeaders } : {}),
      });
      throw new HttpError(resp.status, errMsg);
    } catch (e) {
      if ((e instanceof Error && e.name === "AbortError") || signal?.aborted) {
        throw e;
      }
      // Never retry non-retryable HTTP errors (e.g., 400, 401, 403, 404).
      if (e instanceof HttpError && !e.retryable) {
        throw e;
      }
      const durationMs = Date.now() - startedAt;
      lastErr = e;
      const isFinal = attempt >= maxAttempts - 1;
      logDiagnostic(
        isFinal ? "error" : "warn",
        logSource,
        `${method} network error${isFinal ? "" : " (retrying)"}`,
        {
          method,
          url: safeUrl,
          attempt: attempt + 1,
          maxAttempts,
          durationMs,
          error: e instanceof Error ? e.message : String(e),
        },
      );
      if (isFinal) break;
      await abortableDelay(1000 * 2 ** attempt, signal);
      attempt++;
    }
  }

  throw lastErr || new Error("Failed to reach API");
}

export async function readSseDataLines(
  resp: Response,
  onData: (dataStr: string) => void,
): Promise<void> {
  if (!resp.body) {
    throw new Error("Response body is empty");
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") return;
    onData(dataStr);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const rawLine of lines) {
      processLine(rawLine);
    }
  }

  // Flush remaining bytes in TextDecoder and any trailing unterminated line.
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const rawLine of buffer.split("\n")) {
      processLine(rawLine);
    }
  }
}
