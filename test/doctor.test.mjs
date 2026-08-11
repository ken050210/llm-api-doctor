import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import {
  renderReport,
  resolveOptions,
  runDoctor,
} from "../src/doctor.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address()));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function requestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function withServer(context, handler) {
  const server = http.createServer(handler);
  const address = await listen(server);
  context.after(() => close(server));
  return `http://127.0.0.1:${address.port}/v1`;
}

function runCli(argumentsValue, env = {}) {
  const cliPath = fileURLToPath(new URL("../bin/llm-api-doctor.mjs", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...argumentsValue], {
      env: { ...process.env, OPENAI_API_KEY: "", ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("passes standard models, chat, SSE, and forced tool-call responses without leaking the key", async (context) => {
  const apiKey = "doctor-test-secret";
  const authorizations = [];
  const baseUrl = await withServer(context, async (request, response) => {
    authorizations.push(request.headers.authorization);
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "test-model", object: "model" }] }));
      return;
    }
    const body = await requestJson(request);
    if (body.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK" } }] })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    if (body.tools) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_1",
              type: "function",
              function: { name: "doctor_probe", arguments: JSON.stringify({ status: "ok" }) },
            }],
          },
          finish_reason: "tool_calls",
        }],
      }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    }));
  });

  const report = await runDoctor({ baseUrl, model: "test-model", apiKey, withTools: true }, { env: {} });
  assert.deepEqual(report.summary, { passed: 4, failed: 0, skipped: 0 });
  assert.ok(authorizations.every((value) => value === `Bearer ${apiKey}`));
  assert.doesNotMatch(renderReport(report, "text"), new RegExp(apiKey));
  assert.doesNotMatch(renderReport(report, "json"), new RegExp(apiKey));
  assert.doesNotMatch(renderReport(report, "markdown"), new RegExp(apiKey));
});

test("flags a non-standard success/data wrapper", async (context) => {
  const baseUrl = await withServer(context, async (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    await requestJson(request);
    response.end(JSON.stringify({
      success: true,
      data: { choices: [{ message: { role: "assistant", content: "OK" } }] },
    }));
  });
  const report = await runDoctor({ baseUrl, model: "test-model", skipStream: true }, { env: {} });
  const chat = report.checks.find((check) => check.id === "chat");
  assert.equal(chat.status, "fail");
  assert.equal(chat.code, "wrapped_response");
  assert.equal(report.summary.failed, 1);
});

test("runs the packaged CLI and emits a machine-readable report", async (context) => {
  const baseUrl = await withServer(context, async (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    await requestJson(request);
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  });
  const result = await runCli([
    "--base-url", baseUrl,
    "--model", "test-model",
    "--skip-stream",
    "--format", "json",
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.summary, { passed: 2, failed: 0, skipped: 2 });
});

test("flags an HTTP 200 error object and redacts a reflected key", async (context) => {
  const apiKey = "reflected-doctor-secret";
  const baseUrl = await withServer(context, async (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    await requestJson(request);
    response.end(JSON.stringify({ error: { code: "bad_request", message: `Rejected ${apiKey}` } }));
  });
  const report = await runDoctor({ baseUrl, model: "test-model", apiKey, skipStream: true }, { env: {} });
  const chat = report.checks.find((check) => check.id === "chat");
  assert.equal(chat.code, "error_object");
  assert.equal(chat.details.providerMessage, "Rejected [REDACTED]");
  assert.doesNotMatch(JSON.stringify(report), new RegExp(apiKey));
});

test("flags malformed SSE data", async (context) => {
  const baseUrl = await withServer(context, async (request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    const body = await requestJson(request);
    if (body.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: not-json\n\ndata: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  });
  const report = await runDoctor({ baseUrl, model: "test-model" }, { env: {} });
  const stream = report.checks.find((check) => check.id === "stream");
  assert.equal(stream.status, "fail");
  assert.equal(stream.code, "invalid_sse_json");
});

test("refuses plaintext HTTP for non-loopback hosts unless explicitly allowed", () => {
  assert.throws(
    () => resolveOptions({ baseUrl: "http://example.com/v1" }, {}),
    /plaintext HTTP is allowed only for loopback hosts/,
  );
  assert.equal(
    resolveOptions({ baseUrl: "http://example.com/v1", allowInsecureHttp: true }, {}).baseUrl,
    "http://example.com/v1",
  );
});
