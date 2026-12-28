// ==================== SHARED HTTP RETRY & SSE READER ====================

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

export async function fetchWithRetry(
  url: string,
  getInit: RequestInit | (() => RequestInit),
  {
    maxAttempts = 3,
    signal = null,
    fetchImpl = fetch,
    onNonOk,
  }: FetchWithRetryOptions = {},
): Promise<Response> {
  let attempt = 0;
  let lastErr: unknown = null;

  while (attempt < maxAttempts) {
    if (signal?.aborted) {
      throw new DOMException("Execution aborted", "AbortError");
    }

    try {
      const init = typeof getInit === "function" ? getInit() : getInit;
      const resp = await fetchImpl(url, {
        ...init,
        ...(signal ? { signal } : {}),
      });

      if (resp.ok) {
        return resp;
      }

      const errMsg = await readErrorBody(resp);
      if (onNonOk) {
        const action = await onNonOk(resp, errMsg);
        if (action === "retry-now") {
          continue;
        }
      }

      if (isRetryableStatus(resp.status) && attempt < maxAttempts - 1) {
        const delayMs = parseRetryAfterMs(resp) ?? 1000 * 2 ** attempt;
        await abortableDelay(delayMs, signal);
        attempt++;
        continue;
      }

      throw new HttpError(resp.status, errMsg);
    } catch (e) {
      if ((e instanceof Error && e.name === "AbortError") || signal?.aborted) {
        throw e;
      }
      // Never retry non-retryable HTTP errors (e.g., 400, 401, 403, 404).
      if (e instanceof HttpError && !e.retryable) {
        throw e;
      }
      lastErr = e;
      if (attempt >= maxAttempts - 1) break;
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
