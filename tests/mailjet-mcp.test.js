import assert from "node:assert";
import { describe, it, mock } from "node:test";

import * as serverModule from "../src/mailjet-mcp.js";
import https from "node:https";
import EventEmitter from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

describe("CLI entry point", () => {
  const entryPoint = fileURLToPath(new URL("../src/mailjet-mcp.js", import.meta.url));
  const env = { ...process.env, NODE_ENV: "production", MAILJET_API_KEY: "" };

  function run(args) {
    const result = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    return result;
  }

  function assertMainInvoked(result) {
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /Please provide a valid MAILJET_API_KEY/);
  }

  it("runs main when executed directly", () => {
    assertMainInvoked(run([entryPoint]));
  });

  it("runs main through an npm-style .bin symlink", (t) => {
    const directory = mkdtempSync(join(tmpdir(), "mailjet-cli-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const executable = join(directory, "mailjet-mcp-server");
    symlinkSync(entryPoint, executable);
    assertMainInvoked(run([executable]));
  });

  it("does not run main when imported by another entry point", (t) => {
    const directory = mkdtempSync(join(tmpdir(), "mailjet-import-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const importer = join(directory, "importer.mjs");
    writeFileSync(importer, `import { mcpRequestHeaders } from ${JSON.stringify(new URL("../src/mailjet-mcp.js", import.meta.url).href)};\nconsole.log(mcpRequestHeaders["User-Agent"]);\n`);
    const result = run([importer]);
    assert.strictEqual(result.status, 0);
    assert.match(result.stdout, /Mailjet\/MCP-SERVER-HTTP\//);
    assert.doesNotMatch(result.stderr, /Fatal error in main/);
  });

  it("can be imported without an argv entry point", () => {
    const result = run(["--input-type=module", "--eval", `await import(${JSON.stringify(new URL("../src/mailjet-mcp.js", import.meta.url).href)})`]);
    assert.strictEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /Fatal error in main/);
  });

  it("can be imported when the argv entry point is not a file", () => {
    const source = `const { mcpRequestHeaders } = await import(${JSON.stringify(new URL("../src/mailjet-mcp.js", import.meta.url).href)});\nconsole.log(mcpRequestHeaders["User-Agent"]);\n`;
    // "-" makes node read the script from stdin, leaving a process.argv[1] that does not exist on disk
    const result = spawnSync(process.execPath, ["--input-type=module", "-"], { env, input: source, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /Mailjet\/MCP-SERVER-HTTP\//);
  });
});

// Mock OpenAPI spec for testing
const mockOpenApiSpec = {
  paths: {
    "/v3/REST/message": {
      get: {
        summary: "Get message",
        parameters: [
          { name: "message_ID", in: "query", schema: { type: "string" }, required: false },
          { name: "required_param", in: "path", schema: { type: "string" }, required: true },
        ],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  foo: { type: "string" },
                  bar: { type: "number" },
                },
                required: ["foo"],
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      TestSchema: {
        type: "object",
        properties: {
          a: { type: "string" },
        },
      },
    },
  },
};

describe("sanitizeToolId", () => {
  it("should replace non-word characters and lowercase", () => {
    assert.strictEqual(serverModule.sanitizeToolId("GET-/v3/REST/message"), "get--v3-rest-message");
    assert.strictEqual(serverModule.sanitizeToolId("Some$Weird*ID"), "some-weird-id");
  });
});

describe("appendQueryString", () => {
  it("should append query params correctly", () => {
    const path = "/foo/bar";
    const params = { a: 1, b: "test" };
    const result = serverModule.appendQueryString(path, params);
    assert(result.startsWith("/foo/bar?"));
    assert(result.includes("a=1"));
    assert(result.includes("b=test"));
  });
  it("should return path unchanged if no params", () => {
    assert.strictEqual(serverModule.appendQueryString("/foo", {}), "/foo");
  });
});

describe("processPathParameters", () => {
  const operation = {
    parameters: [
      { name: "id", in: "path", schema: { type: "string" }, required: true },
      { name: "q", in: "query", schema: { type: "string" }, required: false },
    ],
  };
  it("should substitute path params", () => {
    const params = { id: "123", q: "abc" };
    const { actualPath, remainingParams } = serverModule.processPathParameters(
      "/foo/{id}/bar",
      operation,
      params,
    );
    assert.strictEqual(actualPath, "/foo/123/bar");
    assert.deepStrictEqual(remainingParams, { q: "abc" });
  });
  it("should throw if required path param missing", () => {
    assert.throws(
      () => serverModule.processPathParameters("/foo/{id}/bar", operation, { q: "abc" }),
      /Required path parameter 'id' is missing/,
    );
  });
});

describe("separateParameters", () => {
  it("should move all params to query for GET", () => {
    const operation = {
      parameters: [{ name: "q", in: "query", schema: { type: "string" }, required: false }],
    };
    const params = { q: "abc", body: "val", extra: 1 };
    const { queryParams, bodyParams } = serverModule.separateParameters(params, operation, "GET");
    assert.deepStrictEqual(queryParams, { q: "abc", body: "val", extra: 1 });
    assert.deepStrictEqual(bodyParams, {});
  });

  it("should send everything as body for POST/PUT/DELETE when the operation has no requestBody (real Mailjet spec shape: fields are declared 'in: query' but there is no requestBody anywhere in the spec)", () => {
    const operation = {
      parameters: [{ name: "Name", in: "query", schema: { type: "string" }, required: false }],
    };
    const params = { Name: "test action MCP", extra: 1 };
    const { queryParams, bodyParams } = serverModule.separateParameters(params, operation, "POST");
    assert.deepStrictEqual(queryParams, {});
    assert.deepStrictEqual(bodyParams, { Name: "test action MCP", extra: 1 });
  });

  it("should still separate on declared query params for non-GET methods when a requestBody is present", () => {
    const operation = {
      parameters: [{ name: "q", in: "query", schema: { type: "string" }, required: false }],
      requestBody: { content: { "application/json": { schema: { type: "object", properties: {} } } } },
    };
    const params = { q: "abc", body: "val" };
    const { queryParams, bodyParams } = serverModule.separateParameters(params, operation, "POST");
    assert.deepStrictEqual(queryParams, { q: "abc" });
    assert.deepStrictEqual(bodyParams, { body: "val" });
  });
});

describe("getOperationDetails", () => {
  it("should return operation details if found", () => {
    const result = serverModule.getOperationDetails(mockOpenApiSpec, "GET", "/v3/REST/message");
    assert(result);
    assert.strictEqual(result.operation.summary, "Get message");
  });
  it("should return null if not found", () => {
    const result = serverModule.getOperationDetails(mockOpenApiSpec, "POST", "/v3/REST/message");
    assert.strictEqual(result, null);
  });
});

describe("resolveReference", () => {
  it("should resolve a reference path in OpenAPI spec", () => {
    const ref = "#/components/schemas/TestSchema";
    const resolved = serverModule.resolveReference(ref, mockOpenApiSpec);
    assert.deepStrictEqual(resolved, { type: "object", properties: { a: { type: "string" } } });
  });
});

describe("processParameters", () => {
  it("should add required and optional params to schema", () => {
    const params = [
      { name: "foo", in: "query", schema: { type: "string" }, required: true },
      { name: "bar", in: "query", schema: { type: "number" }, required: false },
    ];
    const paramsSchema = {};
    serverModule.processParameters(params, paramsSchema, mockOpenApiSpec);
    assert(paramsSchema.foo);
    assert(paramsSchema.bar);
    assert(paramsSchema.foo.isOptional() === false);
    assert(paramsSchema.bar.isOptional() === true);
  });
});

describe("processRequestBody", () => {
  it("should add body properties to paramsSchema", () => {
    const requestBody = {
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              foo: { type: "string" },
              bar: { type: "number" },
            },
            required: ["foo"],
          },
        },
      },
    };
    const paramsSchema = {};
    serverModule.processRequestBody(requestBody, paramsSchema, mockOpenApiSpec);
    assert(paramsSchema.foo);
    assert(paramsSchema.bar);
    assert(paramsSchema.foo.isOptional() === false);
    assert(paramsSchema.bar.isOptional() === true);
  });
});

describe("buildParamsSchema", () => {
  it("should build a Zod schema for operation parameters", () => {
    const operation = {
      parameters: [
        { name: "foo", in: "query", schema: { type: "string" }, required: true },
        { name: "bar", in: "path", schema: { type: "number" }, required: false },
      ],
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                baz: { type: "boolean" },
              },
              required: [],
            },
          },
        },
      },
    };
    const schema = serverModule.buildParamsSchema(operation, mockOpenApiSpec);
    assert(schema.foo);
    assert(schema.bar);
    assert(schema.baz);
  });
});

describe("openapiToZod", () => {
  it("should convert string schema", () => {
    const zod = serverModule.openapiToZod({ type: "string" }, mockOpenApiSpec);
    assert(zod);
    assert.strictEqual(zod._def.type, "string");
  });
  it("should convert enum schema", () => {
    const zod = serverModule.openapiToZod({ type: "string", enum: ["a", "b"] }, mockOpenApiSpec);
    assert(zod);
    assert.strictEqual(zod._def.type, "enum");
  });
  it("should convert number schema", () => {
    const zod = serverModule.openapiToZod({ type: "number" }, mockOpenApiSpec);
    assert(zod);
    assert.strictEqual(zod._def.type, "number");
  });
  it("should convert boolean schema", () => {
    const zod = serverModule.openapiToZod({ type: "boolean" }, mockOpenApiSpec);
    assert(zod);
    assert.strictEqual(zod._def.type, "boolean");
  });
  it("should convert array schema", () => {
    const zod = serverModule.openapiToZod(
      { type: "array", items: { type: "string" } },
      mockOpenApiSpec,
    );
    assert(zod);
    assert.strictEqual(zod._def.type, "array");
  });
  it("should convert object schema", () => {
    const zod = serverModule.openapiToZod(
      {
        type: "object",
        properties: { foo: { type: "string" } },
        required: ["foo"],
      },
      mockOpenApiSpec,
    );
    assert(zod);
    assert.strictEqual(zod._def.type, "object");
  });
  it("should resolve $ref", () => {
    const zod = serverModule.openapiToZod(
      { $ref: "#/components/schemas/TestSchema" },
      mockOpenApiSpec,
    );
    assert(zod);
    assert.strictEqual(zod._def.type, "object");
  });
});

describe("makeMailjetRequest", () => {
  const testApiKey =  "env_api_key";
  const testSecretKey =  "env_secret_key";
  const testApiKeys =  `${testApiKey}:${testSecretKey}`;
  function createMockResponse(statusCode, dataString) {
    const res = new EventEmitter();
    res.statusCode = statusCode;

    // Simulate the chunks of data coming in
    process.nextTick(() => {
      res.emit("data", Buffer.from(dataString));
      res.emit("end");
    });

    return res;
  }

  function createMockRequest(statusCode, payload) {
    // Prevent previous tests from creating board effects
    mock.restoreAll();
    mock.method(https, "request", (_options, callback) => {
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      const mockRes = createMockResponse(statusCode, body);
      callback(mockRes);

      // Return a mock request object
      return {
        on: () => {},
        write: () => {},
        end: () => {},
      };
    });
  }
  const mockResponseData = JSON.stringify({ message: "success" });

  it("should reject the request if the api keys are missing from user context and environment", async () => {
    await assert.rejects(
      serverModule.makeMailjetRequest("GET", "/v3/REST/message", {}, {}),
      /API keys(.+)missing/
    );
  });
  it("should reject with an error message on a failed API response", async () => {
    const mockErrorPayload = JSON.stringify({ message: "Invalid API key" });
    createMockRequest(401, mockErrorPayload);
    await assert.rejects(
      serverModule.makeMailjetRequest("GET", "/v3/REST/message", {}, {apiKey: testApiKey, secretKey: testSecretKey}),
      /Mailjet API error:/
    );
  });
  it("should use API keys from user context when provided", async () => {
    createMockRequest(200, mockResponseData);
    // Mock the underlying https.request to prevent a real network call
    const userContext = { apiKey: "test_api_key", secretKey: "test_secret_key" };
    await assert.doesNotReject(serverModule.makeMailjetRequest("GET", "/v3/REST/message", {}, userContext))
  });
  it("should use API key from environment variables if user context is empty", async () => {
    process.env.MAILJET_API_KEY = testApiKeys;
    createMockRequest(200, mockResponseData);
    // Assuming a mock setup for https.request
    await serverModule.makeMailjetRequest("GET", "/v3/REST/message", {}, {});
    await assert.doesNotReject(serverModule.makeMailjetRequest("GET", "/v3/REST/message", {}));
    delete process.env.MAILJET_API_KEY; // Clean up environment variable
  });
});
