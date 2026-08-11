export const VERSION = "0.1.0";

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_SSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export const HELP_TEXT = `LLM API Doctor ${VERSION}

Usage:
  llm-api-doctor --base-url URL [options]

Options:
  --base-url URL            API base URL, usually ending in /v1
  --model ID                Model to probe; defaults to OPENAI_MODEL or the first advertised model
  --api-key-env NAME        Environment variable holding the API key (default: OPENAI_API_KEY)
  --format text|json|markdown
                            Report format (default: text)
  --timeout-ms NUMBER       Per-request timeout (default: 60000)
  --skip-stream             Skip the SSE probe
  --with-tools              Run an additional forced tool-call probe
  --allow-insecure-http     Allow plaintext HTTP for a non-loopback host
  --help                    Show this help
  --version                 Show the version

Environment fallbacks:
  OPENAI_BASE_URL, OPENAI_MODEL, OPENAI_API_KEY

The API key is read from the environment only and is never included in reports.
`;

function readOptionValue(argv, index, inlineValue, name) {
  if (inlineValue !== null) return [inlineValue, index];
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return [value, index + 1];
}

export function parseCliArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) throw new Error(`unexpected argument: ${argument}`);
    const equalsAt = argument.indexOf("=");
    const name = equalsAt === -1 ? argument : argument.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? null : argument.slice(equalsAt + 1);

    if (["--help", "--version", "--skip-stream", "--with-tools", "--allow-insecure-http"].includes(name)) {
      if (inlineValue !== null) throw new Error(`${name} does not take a value`);
      const key = {
        "--help": "help",
        "--version": "version",
        "--skip-stream": "skipStream",
        "--with-tools": "withTools",
        "--allow-insecure-http": "allowInsecureHttp",
      }[name];
      options[key] = true;
      continue;
    }

    const key = {
      "--base-url": "baseUrl",
      "--model": "model",
      "--api-key-env": "apiKeyEnv",
      "--format": "format",
      "--timeout-ms": "timeoutMs",
    }[name];
    if (!key) throw new Error(`unknown option: ${name}`);
    const [value, nextIndex] = readOptionValue(argv, index, inlineValue, name);
    options[key] = value;
    index = nextIndex;
  }
  return options;
}

function isLoopback(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}

function normalizeBaseUrl(value, allowInsecureHttp) {
  if (!value) throw new Error("--base-url or OPENAI_BASE_URL is required");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("base URL is not a valid URL");
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("base URL must use http or https");
  if (url.username || url.password) throw new Error("base URL must not contain credentials");
  if (url.search || url.hash) throw new Error("base URL must not contain a query string or fragment");
  if (url.protocol === "http:" && !isLoopback(url.hostname) && !allowInsecureHttp) {
    throw new Error("plaintext HTTP is allowed only for loopback hosts; use HTTPS or --allow-insecure-http");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (/\/(models|chat\/completions)$/i.test(url.pathname)) {
    throw new Error("base URL must end before /models or /chat/completions");
  }
  return url.toString().replace(/\/$/, "");
}

export function resolveOptions(rawOptions = {}, env = process.env) {
  const apiKeyEnv = rawOptions.apiKeyEnv || "OPENAI_API_KEY";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error("--api-key-env must be a valid environment variable name");
  }
  const timeoutMs = Number(rawOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) {
    throw new Error("--timeout-ms must be an integer from 1000 to 600000");
  }
  const format = rawOptions.format || "text";
  if (!["text", "json", "markdown"].includes(format)) {
    throw new Error("--format must be text, json, or markdown");
  }
  return {
    baseUrl: normalizeBaseUrl(rawOptions.baseUrl || env.OPENAI_BASE_URL, rawOptions.allowInsecureHttp === true),
    model: rawOptions.model || env.OPENAI_MODEL || null,
    apiKeyEnv,
    apiKey: rawOptions.apiKey ?? env[apiKeyEnv] ?? null,
    timeoutMs,
    format,
    skipStream: rawOptions.skipStream === true,
    withTools: rawOptions.withTools === true,
    allowInsecureHttp: rawOptions.allowInsecureHttp === true,
  };
}

function redact(value, apiKey) {
  let text = String(value ?? "");
  if (apiKey) text = text.split(apiKey).join("[REDACTED]");
  return text.replace(/Bearer\s+[^\s,;]+/gi, "Bearer [REDACTED]").slice(0, 300);
}

function requestHeaders(apiKey, accept) {
  const headers = { accept, "content-type": "application/json", "user-agent": `llm-api-doctor/${VERSION}` };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

async function readLimitedText(response, limitBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel("response body exceeded limit");
      const error = new Error(`response exceeded ${limitBytes} bytes`);
      error.code = "response_too_large";
      throw error;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchResponse(url, init, options, fetchImpl) {
  return fetchImpl(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs),
  });
}

async function readJsonPayload(response) {
  const text = await readLimitedText(response, MAX_JSON_BYTES);
  try {
    return { payload: JSON.parse(text), parseError: null };
  } catch {
    return { payload: null, parseError: "invalid_json" };
  }
}

function providerErrorDetails(payload, apiKey) {
  const error = payload?.error || (payload?.success === false ? payload?.data || payload : null);
  const details = {};
  if (typeof error?.code === "string" || typeof error?.code === "number") details.providerCode = String(error.code);
  if (typeof error?.message === "string") details.providerMessage = redact(error.message, apiKey);
  return details;
}

function completionShape(payload) {
  if (payload?.error || payload?.success === false) return { valid: false, code: "error_object" };
  if (payload?.success === true && payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    return { valid: false, code: "wrapped_response" };
  }
  if (!Array.isArray(payload?.choices) || payload.choices.length === 0) {
    return { valid: false, code: "missing_choices" };
  }
  if (!payload.choices[0]?.message || typeof payload.choices[0].message !== "object") {
    return { valid: false, code: "missing_message" };
  }
  return { valid: true, choice: payload.choices[0] };
}

function failure(code, message, details = {}) {
  return { status: "fail", code, message, details };
}

function success(message, details = {}) {
  return { status: "pass", code: null, message, details };
}

function skipped(code, message) {
  return { status: "skip", code, message, details: {} };
}

async function timedCheck(id, label, action, now, apiKey) {
  const startedAt = now();
  try {
    const result = await action();
    return { id, label, durationMs: Math.max(0, now() - startedAt), ...result };
  } catch (error) {
    const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    return {
      id,
      label,
      durationMs: Math.max(0, now() - startedAt),
      ...failure(
        isTimeout ? "timeout" : error?.code || "request_failed",
        isTimeout ? "Request timed out" : redact(error?.message || "Request failed", apiKey),
      ),
    };
  }
}

async function jsonRequest(pathname, payload, options, fetchImpl) {
  const response = await fetchResponse(
    `${options.baseUrl}${pathname}`,
    payload === null
      ? { method: "GET", headers: requestHeaders(options.apiKey, "application/json") }
      : {
          method: "POST",
          headers: requestHeaders(options.apiKey, "application/json"),
          body: JSON.stringify(payload),
        },
    options,
    fetchImpl,
  );
  return { response, ...(await readJsonPayload(response)) };
}

function httpFailure(response, payload, apiKey) {
  return failure(
    `http_${response.status}`,
    `HTTP ${response.status}`,
    providerErrorDetails(payload, apiKey),
  );
}

function basicCompletionPayload(model, extra = {}) {
  return {
    model,
    messages: [{ role: "user", content: "Reply with exactly OK." }],
    max_tokens: 64,
    stream: false,
    ...extra,
  };
}

async function inspectSse(response) {
  if (!response.body) return failure("missing_stream_body", "Response did not include a stream body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  let eventCount = 0;
  let jsonEventCount = 0;
  let invalidJsonCount = 0;
  let errorObjectCount = 0;
  let sawDone = false;
  let sawChoices = false;
  let sawUsage = false;

  const inspectLine = (line) => {
    if (!line.startsWith("data:")) return;
    eventCount += 1;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      sawDone = true;
      return;
    }
    if (!data) return;
    try {
      const payload = JSON.parse(data);
      jsonEventCount += 1;
      if (payload?.error) errorObjectCount += 1;
      if (Array.isArray(payload?.choices)) sawChoices = true;
      if (payload?.usage) sawUsage = true;
    } catch {
      invalidJsonCount += 1;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_SSE_BYTES) {
      await reader.cancel("SSE response exceeded limit");
      return failure("response_too_large", `SSE response exceeded ${MAX_SSE_BYTES} bytes`);
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) inspectLine(line);
    if (buffer.length > MAX_JSON_BYTES) {
      await reader.cancel("SSE line exceeded limit");
      return failure("sse_line_too_large", `SSE line exceeded ${MAX_JSON_BYTES} bytes`);
    }
  }
  buffer += decoder.decode();
  if (buffer) inspectLine(buffer);

  const details = { eventCount, jsonEventCount, done: sawDone, hasChoices: sawChoices, hasUsage: sawUsage };
  if (eventCount === 0) return failure("missing_sse_events", "Stream contained no data events", details);
  if (invalidJsonCount > 0) return failure("invalid_sse_json", "Stream contained invalid JSON events", { ...details, invalidJsonCount });
  if (errorObjectCount > 0) return failure("sse_error_object", "Stream contained an error object", { ...details, errorObjectCount });
  if (!sawChoices) return failure("missing_stream_choices", "Stream contained no choices arrays", details);
  if (!sawDone) return failure("missing_done", "Stream did not end with data: [DONE]", details);
  return success("SSE sequence is structurally valid", details);
}

export async function runDoctor(rawOptions, dependencies = {}) {
  const options = resolveOptions(rawOptions, dependencies.env || process.env);
  const fetchImpl = dependencies.fetchImpl || fetch;
  const now = dependencies.now || Date.now;
  const reportStartedAt = now();
  const checks = [];
  let advertisedModels = [];

  checks.push(await timedCheck("models", "Model discovery", async () => {
    const { response, payload, parseError } = await jsonRequest("/models", null, options, fetchImpl);
    if (!response.ok) return httpFailure(response, payload, options.apiKey);
    if (parseError) return failure(parseError, "GET /models did not return JSON");
    if (payload?.error || payload?.success === false) {
      return failure("error_object", "GET /models returned an error object", providerErrorDetails(payload, options.apiKey));
    }
    if (!Array.isArray(payload?.data)) return failure("missing_model_data", "GET /models did not return a data array");
    advertisedModels = payload.data.map((item) => item?.id).filter((id) => typeof id === "string" && id.length > 0);
    if (advertisedModels.length === 0) return failure("empty_model_catalog", "GET /models advertised no model IDs");
    if (options.model && !advertisedModels.includes(options.model)) {
      return failure("model_not_advertised", "Requested model is absent from GET /models", { advertisedModelCount: advertisedModels.length });
    }
    return success("Model catalog is structurally valid", { advertisedModelCount: advertisedModels.length });
  }, now, options.apiKey));

  const selectedModel = options.model || advertisedModels[0] || null;
  if (!selectedModel) {
    checks.push({ id: "chat", label: "Non-stream completion", durationMs: 0, ...skipped("no_model", "No model was available to probe") });
  } else {
    checks.push(await timedCheck("chat", "Non-stream completion", async () => {
      const { response, payload, parseError } = await jsonRequest(
        "/chat/completions",
        basicCompletionPayload(selectedModel),
        options,
        fetchImpl,
      );
      if (!response.ok) return httpFailure(response, payload, options.apiKey);
      if (parseError) return failure(parseError, "Completion response was not valid JSON");
      const shape = completionShape(payload);
      if (!shape.valid) {
        const messages = {
          error_object: "Completion returned an error object with HTTP 200",
          wrapped_response: "Completion is wrapped in a non-standard success/data envelope",
          missing_choices: "Completion returned no choices",
          missing_message: "First completion choice has no message object",
        };
        return failure(shape.code, messages[shape.code], providerErrorDetails(payload, options.apiKey));
      }
      const message = shape.choice.message;
      return success("Chat completion is structurally valid", {
        finishReason: shape.choice.finish_reason ?? null,
        hasContent: typeof message.content === "string" || Array.isArray(message.content),
        hasToolCalls: Array.isArray(message.tool_calls) && message.tool_calls.length > 0,
        hasReasoning: typeof message.reasoning === "string" || typeof message.reasoning_content === "string",
        hasUsage: Boolean(payload.usage),
      });
    }, now, options.apiKey));
  }

  if (options.skipStream) {
    checks.push({ id: "stream", label: "SSE streaming", durationMs: 0, ...skipped("disabled", "Skipped by --skip-stream") });
  } else if (!selectedModel) {
    checks.push({ id: "stream", label: "SSE streaming", durationMs: 0, ...skipped("no_model", "No model was available to probe") });
  } else {
    checks.push(await timedCheck("stream", "SSE streaming", async () => {
      const response = await fetchResponse(
        `${options.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: requestHeaders(options.apiKey, "text/event-stream"),
          body: JSON.stringify(basicCompletionPayload(selectedModel, { stream: true })),
        },
        options,
        fetchImpl,
      );
      if (!response.ok) {
        const { payload } = await readJsonPayload(response);
        return httpFailure(response, payload, options.apiKey);
      }
      const contentType = response.headers.get("content-type") || "";
      if (!contentType.toLowerCase().includes("text/event-stream")) {
        await response.body?.cancel("unexpected content type");
        return failure("invalid_content_type", "Streaming response is not text/event-stream", { contentType: redact(contentType, options.apiKey) });
      }
      return inspectSse(response);
    }, now, options.apiKey));
  }

  if (!options.withTools) {
    checks.push({ id: "tools", label: "Forced tool call", durationMs: 0, ...skipped("disabled", "Enable with --with-tools") });
  } else if (!selectedModel) {
    checks.push({ id: "tools", label: "Forced tool call", durationMs: 0, ...skipped("no_model", "No model was available to probe") });
  } else {
    checks.push(await timedCheck("tools", "Forced tool call", async () => {
      const toolName = "doctor_probe";
      const { response, payload, parseError } = await jsonRequest(
        "/chat/completions",
        basicCompletionPayload(selectedModel, {
          tools: [{
            type: "function",
            function: {
              name: toolName,
              description: "Return a compatibility-test status",
              parameters: {
                type: "object",
                properties: { status: { type: "string" } },
                required: ["status"],
                additionalProperties: false,
              },
            },
          }],
          tool_choice: { type: "function", function: { name: toolName } },
        }),
        options,
        fetchImpl,
      );
      if (!response.ok) return httpFailure(response, payload, options.apiKey);
      if (parseError) return failure(parseError, "Tool-call response was not valid JSON");
      const shape = completionShape(payload);
      if (!shape.valid) return failure(shape.code, "Tool-call response is not a standard chat completion");
      const call = shape.choice.message.tool_calls?.find((item) => item?.function?.name === toolName);
      if (!call) return failure("missing_tool_call", `Response did not call ${toolName}`);
      try {
        const argumentsValue = JSON.parse(call.function.arguments);
        if (!argumentsValue || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) throw new Error();
      } catch {
        return failure("invalid_tool_arguments", "Tool-call arguments were not a JSON object");
      }
      return success("Forced tool call is structurally valid", { toolName });
    }, now, options.apiKey));
  }

  const summary = {
    passed: checks.filter((check) => check.status === "pass").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
  };
  return {
    schemaVersion: 1,
    tool: { name: "llm-api-doctor", version: VERSION },
    target: {
      baseUrl: options.baseUrl,
      requestedModel: options.model,
      selectedModel,
      authentication: options.apiKey ? "present" : "absent",
    },
    startedAt: new Date(reportStartedAt).toISOString(),
    durationMs: Math.max(0, now() - reportStartedAt),
    summary,
    checks,
  };
}

function detailSummary(details) {
  return Object.entries(details || {})
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(", ");
}

function escapeMarkdown(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderReport(report, format = "text") {
  if (format === "json") return JSON.stringify(report, null, 2);
  if (format === "markdown") {
    const rows = report.checks.map((check) =>
      `| ${check.status.toUpperCase()} | ${escapeMarkdown(check.label)} | ${escapeMarkdown(check.code || "-")} | ${escapeMarkdown(check.message)} | ${check.durationMs} |`,
    );
    return [
      `# LLM API Doctor ${report.tool.version}`,
      "",
      `- Target: \`${report.target.baseUrl}\``,
      `- Model: \`${report.target.selectedModel || "none"}\``,
      `- Authentication: ${report.target.authentication} (value never reported)`,
      "",
      "| Status | Check | Code | Result | ms |",
      "| --- | --- | --- | --- | ---: |",
      ...rows,
      "",
      `**Summary:** ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped.`,
    ].join("\n");
  }
  if (format !== "text") throw new Error(`unsupported report format: ${format}`);
  const lines = [
    `LLM API Doctor ${report.tool.version}`,
    `Target: ${report.target.baseUrl}`,
    `Model: ${report.target.selectedModel || "none"}`,
    `Authentication: ${report.target.authentication} (value never shown)`,
    "",
  ];
  for (const check of report.checks) {
    const code = check.code ? ` [${check.code}]` : "";
    const details = detailSummary(check.details);
    lines.push(`${check.status.toUpperCase().padEnd(4)} ${check.label}${code}: ${check.message} (${check.durationMs} ms)`);
    if (details) lines.push(`     ${details}`);
  }
  lines.push("", `Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped`);
  return lines.join("\n");
}
