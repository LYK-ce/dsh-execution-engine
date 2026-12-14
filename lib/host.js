// host/index.ts
import z from "@deepseek-ai/schemastery";

// shared/protocol.ts
var STATE_PATH = "/api/execution-engine.state";
var CANCEL_PATH = "/api/execution-engine.cancel";

// host/config.ts
var DEFAULT_PROCESS_TIMEOUT_MS = 3e5;
var MAX_PROCESS_TIMEOUT_MS = 9e5;
var DEFAULT_SUBAGENT_PROVIDER = "spawn";
function resolveProcessTimeouts(config) {
  const defaultTimeoutMs = config.process?.defaultTimeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
  const maxTimeoutMs = config.process?.maxTimeoutMs ?? MAX_PROCESS_TIMEOUT_MS;
  if (!Number.isSafeInteger(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
    throw new Error(`execution-engine: process.defaultTimeoutMs must be a positive integer, got ${String(defaultTimeoutMs)}`);
  }
  if (!Number.isSafeInteger(maxTimeoutMs) || maxTimeoutMs <= 0) {
    throw new Error(`execution-engine: process.maxTimeoutMs must be a positive integer, got ${String(maxTimeoutMs)}`);
  }
  if (defaultTimeoutMs > maxTimeoutMs) {
    throw new Error(
      `execution-engine: process.defaultTimeoutMs (${String(defaultTimeoutMs)}) must not exceed process.maxTimeoutMs (${String(maxTimeoutMs)})`
    );
  }
  return { defaultTimeoutMs, maxTimeoutMs };
}
function resolveSubagentProvider(config) {
  const provider = config.subagentProvider ?? DEFAULT_SUBAGENT_PROVIDER;
  if (typeof provider !== "string" || provider.length === 0 || provider !== provider.trim()) {
    throw new Error(
      `execution-engine: subagentProvider must be a non-empty provider name, got ${JSON.stringify(provider)}`
    );
  }
  return provider;
}
function resolveRequestedTimeout(requested, timeouts) {
  if (requested === void 0) return timeouts.defaultTimeoutMs;
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new Error(`process timeoutMs must be a positive integer number of milliseconds, got ${String(requested)}`);
  }
  if (requested > timeouts.maxTimeoutMs) {
    throw new Error(
      `process timeoutMs ${String(requested)} exceeds the configured maximum of ${String(timeouts.maxTimeoutMs)} milliseconds`
    );
  }
  return requested;
}

// host/engine.ts
import { randomUUID } from "node:crypto";
import { boundContextSummary, createUserMessage } from "@deepseek-ai/dsh-llm";

// host/capabilities.ts
import { stripTypeScriptTypes } from "node:module";

// host/guest-source.ts
var GUEST_IMPORT_SOURCE = [
  'const vm = await import("node:vm");',
  'const fsPromises = await import("node:fs/promises");',
  'const nodePath = await import("node:path");'
].join("\n");
var PREVIEW_MAX_CHARS = 200;
var PREVIEW_STRING_MAX_CHARS = PREVIEW_MAX_CHARS * 2;
var PREVIEW_MAX_ITEMS = 64;
var PREVIEW_MAX_DEPTH = 4;
var CAPABILITY_SURFACE_SOURCE = [
  "function __dshRequireString(value, label) {",
  '  if (typeof value !== "string") throw new TypeError(label + " requires a string");',
  "  return value;",
  "}",
  "",
  "function __dshMakeSurface(flowNamespace, options) {",
  "  var tmpDir = options.tmpDir;",
  "  var cwd = options.cwd;",
  "  var roots = [tmpDir, cwd];",
  "",
  "  function resolveInside(value, label) {",
  "    var requested = __dshRequireString(value, label);",
  '    if (requested.length === 0) throw new TypeError(label + " requires a non-empty path");',
  "    var resolved = nodePath.resolve(cwd, requested);",
  "    for (var index = 0; index < roots.length; index++) {",
  "      var relative = nodePath.relative(roots[index], resolved);",
  '      // \u53EA\u628A\u7236\u76EE\u5F55\u672C\u8EAB\u4E0E"\u4E0A\u4E00\u7EA7 + \u5206\u9694\u7B26"\u7B97\u4F5C\u8D8A\u754C\uFF1A\u6839\u5185\u5408\u6CD5\u6587\u4EF6\u540D\u53EF\u4EE5\u5C31\u53EB "..foo"\u3002',
  '      var climbs = relative === ".." || relative.startsWith(".." + nodePath.sep);',
  '      if (relative === "" || (!climbs && !nodePath.isAbsolute(relative))) return resolved;',
  "    }",
  `    throw new Error(label + " path is outside this run's temporary directory and the session directory: " + requested);`,
  "  }",
  "",
  "  function readArgv(value, label) {",
  '    if (!Array.isArray(value) || value.length === 0) throw new TypeError(label + " requires a non-empty argv array");',
  "    var argv = [];",
  "    for (var index = 0; index < value.length; index++) {",
  '      argv.push(__dshRequireString(value[index], label + " argv[" + index + "]"));',
  "    }",
  "    return argv;",
  "  }",
  "",
  "  function readTimeout(opts, label) {",
  "    if (opts === undefined || opts === null) return undefined;",
  '    if (typeof opts !== "object") throw new TypeError(label + " options must be an object");',
  "    var timeoutMs = opts.timeoutMs;",
  "    if (timeoutMs === undefined) return undefined;",
  '    if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {',
  '      throw new TypeError(label + " timeoutMs must be a positive integer number of milliseconds");',
  "    }",
  "    return timeoutMs;",
  "  }",
  "",
  "  // ---- \u9636\u6BB5 5\uFF1A\u8C03\u7528\u70B9\u884C\u53F7\u3001\u6709\u754C\u9884\u89C8\u4E0E\u5185\u90E8\u4E0A\u62A5 -------------------------------",
  "",
  `  var PREVIEW_MAX_CHARS = ${String(PREVIEW_MAX_CHARS)};`,
  `  var PREVIEW_STRING_MAX = ${String(PREVIEW_STRING_MAX_CHARS)};`,
  `  var PREVIEW_ITEM_MAX = ${String(PREVIEW_MAX_ITEMS)};`,
  `  var PREVIEW_DEPTH_MAX = ${String(PREVIEW_MAX_DEPTH)};`,
  "  var nextCallId = 0;",
  "",
  "  // \u8BA1\u65F6\u7528\u5355\u8C03\u65F6\u949F\uFF1ADate.now() \u4F1A\u968F\u5899\u949F\u56DE\u8DF3\uFF08NTP \u6821\u65F6\u3001\u624B\u5DE5\u6539\u8868\uFF09\u53D8\u5C0F\uFF0C\u800C\u8D1F\u8017\u65F6\u4F1A\u88AB\u5BBF\u4E3B\u90A3\u6761",
  "  // \u89E3\u6790\u8FB9\u754C\u62D2\u6389\u2014\u2014\u90A3\u4F1A\u8FDE\u5E26\u4E22\u6389\u6574\u6761 call-end\u3002performance \u662F Node \u7684\u5168\u5C40\uFF1B\u7F3A\u5E2D\u65F6\u56DE\u843D\u6210\u5899\u949F\uFF0C",
  "  // \u5E76\u7167\u6837\u5939\u5230\u975E\u8D1F\u3002",
  '  var elapsedClock = typeof performance === "object" && performance !== null && typeof performance.now === "function"',
  "    ? function () { return performance.now(); }",
  "    : function () { return Date.now(); };",
  "  function elapsedSince(startedAt) { return Math.max(0, Math.round(elapsedClock() - startedAt)); }",
  "",
  "  // \u628A\u503C\u6295\u5F71\u6210\u6709\u754C\u7684\u7B49\u4EF7\u7269\uFF1A\u957F\u5B57\u7B26\u4E32\u622A\u65AD\u3001\u8D85\u957F\u6570\u7EC4\u4E0E\u8D85\u591A\u952E\u7684\u5BF9\u8C61\u6536\u7A84\u3001\u8D85\u8FC7\u6DF1\u5EA6\u7684\u56DE\u843D\u6210\u7C7B\u578B\u540D\u3002",
  "  // \u754C\u65BD\u52A0\u5728\u5E8F\u5217\u5316**\u4E4B\u524D**\uFF1AJSON.stringify \u4F1A\u5148\u628A\u6574\u4EFD\u7ED3\u679C\u7269\u5316\u51FA\u6765\uFF0C\u7136\u540E\u624D\u8F6E\u5230\u8FD9\u91CC\u5207 200 \u4E2A\u5B57\u7B26\u2014\u2014",
  "  // \u4E00\u6B21 100MB \u7684 stdout \u4F1A\u5148\u53D8\u6210\u4E00\u6574\u4E2A JSON \u5B57\u7B26\u4E32\uFF0C\u518D\u88AB\u4E22\u6389 99.99%\u3002",
  '  // \u8FD4\u56DE\u7684 dropped \u8BF4\u660E\u6295\u5F71\u4E22\u8FC7\u4E1C\u897F\uFF0C\u5B83\u4E0E"\u5E8F\u5217\u5316\u540E\u8D85\u8FC7\u4E0A\u754C"\u5408\u6210 truncated \u5E03\u5C14\u3002',
  "  function project(value, depth) {",
  '    if (typeof value === "string") {',
  "      return value.length <= PREVIEW_STRING_MAX",
  "        ? { value: value, dropped: false }",
  "        : { value: value.slice(0, PREVIEW_STRING_MAX), dropped: true };",
  "    }",
  '    if (value === null || typeof value !== "object") return { value: value, dropped: false };',
  "    if (depth >= PREVIEW_DEPTH_MAX) return { value: typeof value, dropped: true };",
  "    // \u5E26 toJSON \u7684\u5BF9\u8C61\uFF08Date \u4E00\u7C7B\uFF09\u4EA4\u7ED9 JSON.stringify \u81EA\u5DF1\u6298\uFF1A\u6362\u6389\u5B83\u4F1A\u6539\u53D8\u5B83\u7684\u5E8F\u5217\u5316\u7ED3\u679C\u3002",
  '    if (typeof value.toJSON === "function") return { value: value, dropped: false };',
  "    var index;",
  "    var dropped = false;",
  "    var projected;",
  "    if (Array.isArray(value)) {",
  "      projected = [];",
  "      var items = Math.min(value.length, PREVIEW_ITEM_MAX);",
  "      if (items < value.length) dropped = true;",
  "      for (index = 0; index < items; index++) {",
  "        var item = project(value[index], depth + 1);",
  "        projected.push(item.value);",
  "        if (item.dropped) dropped = true;",
  "      }",
  "      return { value: projected, dropped: dropped };",
  "    }",
  "    var keys = Object.keys(value);",
  "    projected = {};",
  "    var kept = Math.min(keys.length, PREVIEW_ITEM_MAX);",
  "    if (kept < keys.length) dropped = true;",
  "    for (index = 0; index < kept; index++) {",
  "      var child = project(value[keys[index]], depth + 1);",
  "      projected[keys[index]] = child.value;",
  "      if (child.dropped) dropped = true;",
  "    }",
  "    return { value: projected, dropped: dropped };",
  "  }",
  "",
  "  // \u628A\u4EFB\u610F\u503C\u6298\u6210\u6709\u754C\u5B57\u7B26\u4E32\uFF1A\u5B57\u7B26\u4E32\u5148\u622A\u65AD\u3001\u4E0D\u518D JSON \u5316\uFF1B\u5176\u4F59\u5148\u6295\u5F71\u518D\u5E8F\u5217\u5316\uFF1B\u4E0D\u53EF\u5E8F\u5217\u5316\u56DE\u843D\u6210",
  "  // \u7C7B\u578B\u540D\u3002",
  "  function preview(value) {",
  '    if (typeof value === "string") {',
  "      return value.length <= PREVIEW_MAX_CHARS",
  "        ? { text: value, truncated: false }",
  "        : { text: value.slice(0, PREVIEW_MAX_CHARS), truncated: true };",
  "    }",
  "    var projected = project(value, 0);",
  "    var encoded;",
  "    try {",
  "      encoded = JSON.stringify(projected.value);",
  "    } catch (error) {",
  "      // BigInt \u8BA9 JSON.stringify \u629B\uFF1B\u56DE\u843D\u6210\u7C7B\u578B\u540D\uFF0C\u8C03\u7528\u70B9\u4ECD\u7136\u6709\u5F97\u770B\u3002\u73AF\u5F62\u5F15\u7528\u7531\u6295\u5F71\u7684\u6DF1\u5EA6\u4E0A\u754C",
  "      // \u6536\u4F4F\uFF0C\u8D70\u4E0D\u5230\u8FD9\u91CC\u3002",
  "      encoded = undefined;",
  "    }",
  "    if (encoded === undefined) return { text: typeof value, truncated: projected.dropped };",
  "    return encoded.length <= PREVIEW_MAX_CHARS",
  "      ? { text: encoded, truncated: projected.dropped }",
  "      : { text: encoded.slice(0, PREVIEW_MAX_CHARS), truncated: true };",
  "  }",
  "",
  "  // \u7528\u6237\u7A0B\u5E8F\u5728 vm \u91CC\u4EE5 flow-program.ts \u4E3A\u865A\u62DF\u6587\u4EF6\u540D\u7F16\u8BD1\uFF08\u89C1\u4E0B\u65B9\u9A71\u52A8\uFF09\uFF0C\u6240\u4EE5\u6808\u91CC\u7B2C\u4E00\u4E2A",
  "  // flow-program.ts \u5E27\u5C31\u662F\u8C03\u7528\u70B9\u90A3\u4E00\u884C\uFF1B\u5305\u88C5\u51FD\u6570\u81EA\u5DF1\u90A3\u4E00\u5E27\u5728\u5916\u58F3\u91CC\uFF0C\u540D\u5B57\u4E0D\u540C\uFF0C\u6B63\u5219\u53D6\u4E0D\u5230\u3002",
  "  // \u53D6\u4E0D\u5230\u5C31\u62A5 null\u2014\u2014\u778E\u731C\u4E00\u4E2A\u884C\u53F7\u4F1A\u8BA9\u9762\u677F\u6307\u7740\u9519\u8BEF\u7684\u884C\u3002",
  "  // \u8FD9\u4E2A\u6587\u4EF6\u540D\u4E0E GUEST_DRIVER_SOURCE \u7684 filename \u5FC5\u987B\u4E00\u81F4\uFF1Btests/vm-surface.spec.ts \u7528\u5199\u6B7B\u7684",
  "  // \u671F\u671B\u884C\u53F7\u4ECE\u884C\u4E3A\u4E0A\u9489\u4F4F\u5B83\u3002",
  "  function callSiteLine() {",
  "    var stack = new Error().stack;",
  '    if (typeof stack !== "string") return null;',
  "    var match = /flow-program\\.ts:(\\d+):\\d+/.exec(stack);",
  "    if (match === null) return null;",
  "    var line = Number(match[1]);",
  "    return Number.isSafeInteger(line) && line > 0 ? line : null;",
  "  }",
  "",
  "  // \u4E0A\u62A5\u5C3D\u529B\u800C\u4E3A\uFF1A\u7ED1\u5B9A\u7F3A\u5E2D\u6216\u53C2\u6570\u88AB\u62D2\u65F6\u7A0B\u5E8F\u7167\u8DD1\uFF0C\u8BCA\u65AD\u901A\u9053\u4E0D\u662F\u4E1A\u52A1\u901A\u9053\u3002",
  "  function trace(record) {",
  "    try {",
  "      ignoreRejection(flowNamespace.trace(record));",
  "    } catch (error) {",
  "      // \u4E0E\u4E0A\u9762\u540C\u4E00\u6761\u7406\u7531\uFF1A\u62FF\u4E0D\u5230\u8BCA\u65AD\u901A\u9053\u65F6\u7A0B\u5E8F\u7167\u8DD1\u3002",
  "    }",
  "  }",
  "",
  "  // \u4E0A\u62A5\u4E0D\u7B49\u56DE\u6267\uFF08phase5-plan \xA710 Q1 \u7684\u88C1\u51B3\uFF09\uFF0C\u4F46\u56DE\u6267\u7684\u62D2\u7EDD\u5F97\u6709\u4EBA\u6536\u2014\u2014\u6CA1\u4EBA\u6536\u7684 rejection",
  '  // \u4F1A\u8BA9 guest \u8FDB\u7A0B\u6309 Node \u7684\u9ED8\u8BA4\u7B56\u7565\u5D29\u6389\uFF0C\u90A3\u624D\u662F\u771F\u7684"\u4E0A\u62A5\u6539\u53D8\u4E86\u7A0B\u5E8F\u7684\u884C\u4E3A"\u3002',
  "  function ignoreRejection(pending) {",
  '    if (pending !== null && typeof pending === "object" && typeof pending.then === "function") {',
  "      pending.then(undefined, function () {});",
  "    }",
  "  }",
  "",
  "  // \u5305\u5728\u56DB\u4E2A\u539F\u8BED\u7684**\u5916\u5C42**\uFF08\u53C2\u6570\u6821\u9A8C\u4E4B\u524D\uFF09\uFF1A\u574F\u53C2\u6570\u4E5F\u6709\u95ED\u5408\u7684\u4E00\u5BF9\u4E8B\u4EF6\uFF0C\u800C line \u6C38\u8FDC\u662F\u7A0B\u5E8F\u91CC\u90A3\u4E00\u884C\u3002",
  "  function wrap(member, invoke) {",
  "    return function () {",
  "      var args = Array.prototype.slice.call(arguments);",
  "      var callId = nextCallId;",
  "      nextCallId += 1;",
  "      var line = callSiteLine();",
  "      var startedAt = elapsedClock();",
  "      var argsPreview = preview(args);",
  "      trace({",
  '        phase: "start", callId: callId, member: member, line: line,',
  "        args: argsPreview.text, argsTruncated: argsPreview.truncated,",
  "      });",
  "      return invoke.apply(undefined, args).then(function (value) {",
  "        var resultPreview = preview(value);",
  "        trace({",
  '          phase: "end", callId: callId, member: member, line: line, ms: elapsedSince(startedAt),',
  '          outcome: "ok", text: resultPreview.text, textTruncated: resultPreview.truncated,',
  "        });",
  "        return value;",
  "      }, function (error) {",
  "        var errorPreview = preview(String(error));",
  "        trace({",
  '          phase: "end", callId: callId, member: member, line: line, ms: elapsedSince(startedAt),',
  '          outcome: "error", text: errorPreview.text, textTruncated: errorPreview.truncated,',
  "        });",
  "        throw error;",
  "      });",
  "    };",
  "  }",
  "",
  "  // \u6BCF\u4E2A\u7A0B\u5E8F\u53EF\u89C1\u7684\u51FD\u6570\u90FD\u662F async\uFF1A\u53C2\u6570\u4E0D\u5408\u6CD5\u65F6\u8FD4\u56DE\u4E00\u4E2A\u88AB\u62D2\u7EDD\u7684 Promise\uFF0C\u800C\u4E0D\u662F\u540C\u6B65\u629B\u51FA\u2014\u2014",
  "  // \u63A5\u53E3\u58F0\u660E\u5199\u7684\u662F Promise\uFF0C\u8C03\u7528\u70B9\u4E0D\u8BE5\u9700\u8981\u989D\u5916\u5305\u4E00\u5C42 try\u3002\u5305\u88C5\u51FD\u6570\u539F\u6837\u4FDD\u7559\u8FD9\u6761\uFF1A\u5B83\u8FD4\u56DE\u7684\u662F",
  "  // \u5185\u5C42 async \u51FD\u6570\u90A3\u6761 promise \u7684\u6D3E\u751F\uFF0C\u81EA\u5DF1\u4E0D\u662F async\u3002",
  "  // \u62A5\u9519\u5E26\u771F\u5B9E member \u540D\uFF1AprocessOrThrow \u7684\u53C2\u6570\u9519\u8BEF\u4E0D\u8BE5\u81EA\u79F0 process\u3002",
  "  async function callProcess(member, argv, opts) {",
  "    var args = { argv: readArgv(argv, member) };",
  "    var timeoutMs = readTimeout(opts, member);",
  "    if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;",
  "    return await flowNamespace[member](args);",
  "  }",
  "",
  "  return {",
  "    flow: Object.freeze({ tmpDir: tmpDir }),",
  '    process: wrap("process", function (argv, opts) { return callProcess("process", argv, opts); }),',
  '    processOrThrow: wrap("processOrThrow", function (argv, opts) { return callProcess("processOrThrow", argv, opts); }),',
  '    dispatchsubagent: wrap("dispatchsubagent", async function (prompt, opts) {',
  '      var args = { prompt: __dshRequireString(prompt, "dispatchsubagent prompt") };',
  "      // \u7A0B\u5E8F\u4FA7\u53EA\u58F0\u660E provider / model \u4E24\u4E2A\u53EF\u9009\u5B57\u6BB5\uFF08\u89C1 host/sdk.ts \u7684 .d.ts\uFF09\uFF0C\u5916\u58F3\u53EA\u8F6C\u53D1\u8FD9\u4E24\u4E2A\u952E\uFF0C",
  "      // \u5E76**\u62D2\u7EDD**\u5176\u4F59\u81EA\u6709\u952E\uFF1A\u9759\u9ED8\u4E22\u6389\u5B83\u4EEC\u4F1A\u8BA9\u7A0B\u5E8F\u62FF\u5230\u6210\u529F\u3001\u800C\u7528\u5230\u7684\u4E0D\u662F\u5B83\u8981\u7684\u4E1C\u897F\u2014\u2014\u59CA\u59B9\u5DE5\u5177\u7684",
  "      // \u6A21\u578B\u5B57\u6BB5\u53EB reasoning_effort\uFF08packages/subagent/tool-subagent/src/model-selection.ts:65-69\uFF09\uFF0C",
  "      // \u8FC7\u754C\u524D\u4E22\u6389\u5B83\u5C31\u7B49\u4E8E\u4E0D\u6307\u5B9A effort\uFF0C\u800C\u7ED1\u5B9A\u90A3\u4E00\u5C42\u770B\u4E0D\u5230\u8FD9\u4E2A\u952E\uFF0C\u6CA1\u6709\u4EFB\u4F55\u4E00\u5C42\u80FD\u62A5\u9519\u3002",
  "      // \u5224\u7A7A\u4E0E\u914D\u5BF9\u6821\u9A8C\u7559\u7ED9\u7ED1\u5B9A\u90A3\u4E00\u5C42\uFF08\u5B83\u624D\u662F\u53C2\u6570\u5951\u7EA6\u7684\u843D\u70B9\uFF09\u3002",
  "      if (opts !== undefined && opts !== null) {",
  '        if (typeof opts !== "object" || Array.isArray(opts)) {',
  '          throw new TypeError("dispatchsubagent options must be an object with at most `provider` and `model`");',
  "        }",
  "        var keys = Object.keys(opts);",
  "        for (var index = 0; index < keys.length; index++) {",
  '          if (keys[index] !== "provider" && keys[index] !== "model") {',
  '            throw new TypeError("dispatchsubagent options accept only `provider` and `model`; unknown key: " + keys[index]);',
  "          }",
  "        }",
  "        if (opts.provider !== undefined) args.provider = opts.provider;",
  "        if (opts.model !== undefined) args.model = opts.model;",
  "      }",
  "      return await flowNamespace.dispatchsubagent(args);",
  "    }),",
  '    report: wrap("report", async function (text) {',
  '      await flowNamespace.report({ text: __dshRequireString(text, "report text") });',
  "    }),",
  "    readTextFile: async function (path) {",
  '      return await fsPromises.readFile(resolveInside(path, "readTextFile"), "utf8");',
  "    },",
  "    writeTextFile: async function (path, text) {",
  "      return await fsPromises.writeFile(",
  '        resolveInside(path, "writeTextFile"),',
  '        __dshRequireString(text, "writeTextFile text"),',
  '        "utf8",',
  "      );",
  "    },",
  "    exists: async function (path) {",
  '      var resolved = resolveInside(path, "exists");',
  "      return await fsPromises.access(resolved).then(function () { return true; }, function () { return false; });",
  "    },",
  "    fetch: fetch,",
  "  };",
  "}"
].join("\n");
var GUEST_DRIVER_SOURCE = [
  "async function __dshRunProgram(flowNamespace, userProgram, options) {",
  "  var surface = __dshMakeSurface(flowNamespace, options);",
  '  var context = vm.createContext(surface, { name: "execution-engine" });',
  "  // vm \u7684 realm \u81EA\u5E26\u4E00\u4E2A console\uFF08Node \u5728 contextify \u65F6\u88C5\u7684\uFF09\uFF0C\u5B83**\u4E0D\u662F**\u6211\u4EEC\u7684\u80FD\u529B\u9762\uFF1A\u8F93\u51FA\u4E0D\u8FDB",
  '  // \u672C\u6B21 run \u7684\u65E5\u5FD7\u3001\u4E5F\u4E0D\u56DE\u4E3B agent\u3002\u7559\u7740\u5B83\uFF0C"\u7528\u4E86\u4E0D\u5B58\u5728\u7684\u540D\u5B57"\u5C31\u9000\u5316\u6210\u9759\u9ED8\u7684\u7A7A\u64CD\u4F5C\uFF1B\u5220\u6389\u5B83\uFF0C',
  "  // \u80FD\u529B\u9762\u624D\u4E0E `.d.ts` \u4E00\u81F4\u2014\u2014\u7A0B\u5E8F\u91CC\u7684 console.log \u4F1A\u54CD\u4EAE\u5730\u4EE5 ReferenceError \u5931\u8D25\u3002",
  '  vm.runInContext("delete globalThis.console", context);',
  '  var script = new vm.Script("(async () => {\\n" + userProgram + "\\n})()", {',
  '    filename: "flow-program.ts",',
  "    lineOffset: -1,",
  "  });",
  "  return await script.runInContext(context);",
  "}"
].join("\n");
var GUEST_SOURCE = [GUEST_IMPORT_SOURCE, CAPABILITY_SURFACE_SOURCE, GUEST_DRIVER_SOURCE].join("\n");

// host/capabilities.ts
var STRIP_PREFIX = "async function __dsh_flow_program__() {\n";
var STRIP_SUFFIX = "\n}";
function stripUserProgram(program) {
  const stripped = stripTypeScriptTypes(STRIP_PREFIX + program + STRIP_SUFFIX, { mode: "strip" });
  return stripped.slice(STRIP_PREFIX.length, stripped.length - STRIP_SUFFIX.length);
}
function guestSource(request) {
  const entry = (request.programFormat ?? "function-body") === "function-body" ? "return await __dshRunProgram(flow, __dshUserProgram, { tmpDir: __dshTmpDir, cwd: __dshCwd });" : "await __dshRunProgram(flow, __dshUserProgram, { tmpDir: __dshTmpDir, cwd: __dshCwd });";
  return [
    GUEST_SOURCE,
    `const __dshTmpDir = ${JSON.stringify(request.tmpDir)};`,
    `const __dshCwd = ${JSON.stringify(request.cwd)};`,
    `const __dshUserProgram = ${JSON.stringify(stripUserProgram(request.program))};`,
    entry,
    ""
  ].join("\n");
}

// host/process-binding.ts
import { SubprocessExecutableNotFoundError } from "@deepseek-ai/dsh-subprocess";
var STREAM_MAX_BYTES = 1 << 20;
var TERMINATION_GRACE_MS = 3e3;
function createProcessBindings(options) {
  return {
    process: (args) => runProcess(options, readRequest(args)).then(toJson),
    processOrThrow: async (args) => {
      const request = readRequest(args);
      const result = await runProcess(options, request);
      const argv = request.argv.join(" ");
      if (result.timedOut) {
        throw new Error(`process timed out: ${argv}`);
      }
      if (result.code !== 0) {
        throw new Error(`process exited with code ${String(result.code)}: ${argv}${diagnosticTail(result.stderr)}`);
      }
      return { stdout: result.stdout, stderr: result.stderr };
    }
  };
}
function toJson(result) {
  return { code: result.code, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
}
function diagnosticTail(stderr) {
  const trimmed = stderr.trim();
  if (trimmed.length === 0) return "";
  return `: ${trimmed.length > 500 ? `\u2026${trimmed.slice(-500)}` : trimmed}`;
}
function readRequest(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("process requires an argument object with an argv array");
  }
  const record = value;
  const rawArgv = record.argv;
  if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
    throw new TypeError("process requires a non-empty argv array");
  }
  const argv = rawArgv.map((entry, index) => {
    if (typeof entry !== "string") throw new TypeError(`process argv[${String(index)}] must be a string`);
    return entry;
  });
  const timeoutMs = record.timeoutMs;
  if (timeoutMs === void 0) return { argv };
  if (typeof timeoutMs !== "number") throw new TypeError("process timeoutMs must be a number of milliseconds");
  return { argv, timeoutMs };
}
async function runProcess(options, request) {
  const timeoutMs = resolveRequestedTimeout(request.timeoutMs, options.timeouts);
  const command = request.argv[0];
  if (command === void 0) throw new TypeError("process requires a non-empty argv array");
  let executable;
  try {
    executable = await options.subprocess.resolveExecutable(command, void 0, options.signal);
  } catch (error) {
    if (error instanceof SubprocessExecutableNotFoundError) {
      throw new Error(`process could not find the executable ${JSON.stringify(command)}: ${error.message}`);
    }
    throw error;
  }
  const argv = [executable, ...request.argv.slice(1)];
  const policy = options.sandboxPolicy;
  const confined = policy === void 0 || policy.mode === "danger-full-access" ? void 0 : await options.sandbox.confine(argv, { ...policy, mode: policy.mode }, options.signal);
  options.signal.throwIfAborted();
  let timedOut = false;
  const handle = options.subprocess.spawn({
    argv: confined?.argv ?? argv,
    cwd: options.cwd,
    stdio: {
      stdin: "ignore",
      stdout: { maxBytes: STREAM_MAX_BYTES },
      stderr: { maxBytes: STREAM_MAX_BYTES }
    },
    graceMs: TERMINATION_GRACE_MS,
    signal: options.signal
  });
  const timer = setTimeout(() => {
    timedOut = true;
    handle.terminate();
  }, timeoutMs);
  let outcome;
  try {
    outcome = await handle.done;
  } catch (error) {
    clearTimeout(timer);
    await handle.waitForExit().catch(() => {
    });
    throw error;
  }
  clearTimeout(timer);
  await handle.waitForExit();
  options.signal.throwIfAborted();
  return {
    code: outcome.exitCode ?? -1,
    stdout: handle.collected.stdout?.readFrom(0).text ?? "",
    stderr: handle.collected.stderr?.readFrom(0).text ?? "",
    timedOut
  };
}

// host/report-binding.ts
function createReportLedger(options) {
  const delivered = [];
  return {
    delivered,
    record(messageId, text) {
      const report = { id: messageId, text };
      delivered.push(report);
      options.onDelivered(report);
    },
    discardPending(owner) {
      let discarded = 0;
      for (const report of delivered) {
        if (owner.inbox.remove(report.id)) discarded += 1;
      }
      return discarded;
    }
  };
}
function createReportBindings(options) {
  return {
    report: async (args) => {
      const text = readText(args);
      options.signal.throwIfAborted();
      const message = options.createMessage({
        content: [{ type: "text", text }],
        source: {
          kind: "execution-engine",
          form: "notice",
          summary: options.boundSummary(text)
        }
      });
      options.owner.followup(message);
      options.ledger.record(message.id, text);
      return null;
    }
  };
}
function readText(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("report requires an argument object with a text string");
  }
  const text = value.text;
  if (typeof text !== "string") {
    throw new TypeError("report requires a text string");
  }
  return text;
}

// host/label.ts
var LABEL_MAX_LENGTH = 80;
function firstLineLabel(text, fallback) {
  const first = text.split(/\r?\n/u).find((line) => line.trim().length > 0);
  const collapsed = first === void 0 ? "" : first.trim().replace(/\s+/gu, " ");
  if (collapsed.length === 0) return fallback;
  return collapsed.length <= LABEL_MAX_LENGTH ? collapsed : `${collapsed.slice(0, LABEL_MAX_LENGTH - 1)}\u2026`;
}

// host/subagent-binding.ts
var SubagentRunEndedError = class extends Error {
  /** 子 agent 的结束类别，与 `SubagentResult.stopReason` 逐字相同。 */
  stopReason;
  /**
   * @param result - 子 agent 的终态结果。
   */
  constructor(result) {
    super(endedMessage(result));
    this.name = "SubagentRunEndedError";
    this.stopReason = result.stopReason;
  }
};
function createSubagentBindings(options) {
  return {
    dispatchsubagent: (args) => runSubagent(options, readRequest2(args))
  };
}
async function runSubagent(options, request) {
  options.signal.throwIfAborted();
  if (request.route !== void 0) assertAllowedRoute(options.modelSelection(), request.route);
  const started = await options.subagents.startActivation({
    provider: options.provider,
    // 派发标签是必填的，而程序只给了 prompt——没有 `tool-subagent` 那种模型写的 description 可用。
    // 规则与 job 标签同源（`host/label.ts`），回落值是本原语的名字。
    label: firstLineLabel(request.prompt, "dispatchsubagent"),
    // 归属就是这一个入参：provider 从它派生子 agent 的会话 lineage 与工作目录。
    // `agentOptions` 只在程序显式指定了路由时出现：省略它才是"继承父 agent"（phase8-plan §0 B），
    // 合并语义归 `packages/subagent/subagent/src/child-agent.ts:99-120`。
    prompt: [{ type: "text", text: request.prompt }],
    parent: options.parent,
    ...request.route === void 0 ? {} : { agentOptions: { provider: request.route.provider, model: request.route.model } },
    // 取消归 spec（`SubagentActivationSpec.signal`）。
    signal: options.signal,
    // `'caller'` 不是随手选的一个值：`'parent'` 会把子 agent 的结果通知给发起的主 agent，而
    // design.md §5.1 / §6.4 排除的正是它——结果只经 PTC 控制通道回程序，`report` 是唯一的内容通道。
    delivery: "caller"
  });
  try {
    if (options.signal.aborted) {
      throw new Error("dispatchsubagent: the subagent started after the run was cancelled");
    }
    const result = await raceWithAbort(started.result, options.signal);
    if (result.stopReason !== "completed") {
      throw new SubagentRunEndedError(result);
    }
    return textOf(result.output);
  } finally {
    try {
      await started.dispose();
    } catch (error) {
      options.warn(`execution-engine: dispatchsubagent dispose failed: ${renderThrown(error)}`);
    }
  }
}
async function raceWithAbort(result, signal) {
  const aborted = Promise.withResolvers();
  const onAbort = () => {
    aborted.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([result, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
function endedMessage(result) {
  const diagnostic = result.diagnostic === void 0 ? "" : `
Diagnostic: ${result.diagnostic}`;
  const text = textOf(result.output);
  const partial = text.length === 0 ? "" : `
Partial output before the run ended:
${text}`;
  return `dispatchsubagent: subagent run ended with ${result.stopReason}${diagnostic}${partial}`;
}
function textOf(output) {
  return output.filter((block) => block.type === "text").map((block) => block.text).join("");
}
function readRequest2(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("dispatchsubagent requires an argument object with a prompt string");
  }
  const source = value;
  const prompt = source.prompt;
  if (typeof prompt !== "string") {
    throw new TypeError("dispatchsubagent requires a prompt string");
  }
  const provider = source.provider;
  const model = source.model;
  if (provider === void 0 && model === void 0) return { prompt };
  if (provider === void 0) throw new Error("dispatchsubagent: `model` requires `provider`");
  if (model === void 0) throw new Error("dispatchsubagent: `provider` requires `model`");
  return {
    prompt,
    route: { provider: readRouteId(provider, "provider"), model: readRouteId(model, "model") }
  };
}
function readRouteId(value, field) {
  if (typeof value !== "string") throw new TypeError(`dispatchsubagent: \`${field}\` must be a string`);
  if (value.length === 0) throw new TypeError(`dispatchsubagent: \`${field}\` must be non-empty`);
  return value;
}
var MAX_LISTED_ROUTES = 12;
function assertAllowedRoute(selection, route) {
  const allowed = selection ?? [];
  if (allowed.some((candidate) => candidate.provider === route.provider && candidate.model === route.model)) return;
  throw new Error(
    `dispatchsubagent: child LLM route "${route.provider}/${route.model}" is not allowed for this Session; available routes: ${renderRoutes(allowed)}`
  );
}
function renderRoutes(routes) {
  if (routes.length === 0) return "(none)";
  const listed = routes.slice(0, MAX_LISTED_ROUTES).map((route) => `${route.provider}/${route.model}`);
  if (routes.length > listed.length) listed.push("\u2026");
  return listed.join(", ");
}
function renderThrown(error) {
  return error instanceof Error ? error.message : String(error);
}

// host/tmp-dir.ts
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
var RUN_ROOT = ".execution-engine";
var RUN_DIR_MODE = 448;
async function createRunTmpDir(cwd, runId) {
  const path = join(cwd, RUN_ROOT, runId);
  await mkdir(path, { recursive: true, mode: RUN_DIR_MODE });
  return path;
}
async function removeRunTmpDir(path, warn) {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    warn(`execution-engine: could not remove the run temporary directory ${path}: ${String(error)}`);
  }
}

// host/engine.ts
async function runProgram(deps, request) {
  const tmpDir = await createRunTmpDir(request.cwd, randomUUID());
  const external = trackExternalWork({
    ...createProcessBindings({
      subprocess: deps.subprocess,
      sandbox: deps.sandbox,
      cwd: request.cwd,
      ...request.sandboxPolicy === void 0 ? {} : { sandboxPolicy: request.sandboxPolicy },
      signal: request.signal,
      timeouts: deps.timeouts
    }),
    ...createSubagentBindings({
      parent: request.parent,
      provider: deps.subagentProvider,
      signal: request.signal,
      subagents: deps.subagents,
      modelSelection: deps.modelSelection,
      warn: deps.warn
    }),
    ...createReportBindings({
      owner: request.parent,
      signal: request.signal,
      ledger: request.reports,
      createMessage: createUserMessage,
      boundSummary: boundContextSummary
    }),
    // 内部通道，不是原语：它挂在外壳拿到的 `flow` 命名空间上，**不进能力面**，所以程序看不见它
    // （`host/guest-source.ts` 的 `__dshMakeSurface` 只把四个原语与文件助手放进返回对象）。
    trace: createTraceBinding(request.trace)
  });
  try {
    const program = guestSource({
      program: request.code,
      tmpDir,
      cwd: request.cwd,
      programFormat: deps.ptcRuntime.programFormat
    });
    const result = await deps.ptcRuntime.run(deps.ptcRuntime.resolve({
      program,
      bindings: [{ global: "flow", functions: external.functions }],
      // 返回值从设计上就不交付给任何人；不丢弃完成值会让非 JSON/超大返回值
      // 把一个成功跑完的程序误判成 invalid-output / output-limit。
      discardCompletion: true,
      cwd: request.cwd,
      timeoutMs: null,
      ...request.sandboxPolicy === void 0 ? {} : { sandboxPolicy: request.sandboxPolicy },
      signal: request.signal
    }));
    return classifyOutcome(result);
  } finally {
    await external.drain();
    await removeRunTmpDir(tmpDir, deps.warn);
  }
}
function classifyOutcome(result) {
  if (result.error !== void 0) {
    return { status: "failed", detail: `${result.error.kind}: ${result.error.message}` };
  }
  return { status: "completed" };
}
function createTraceBinding(sink) {
  return async (args) => {
    const record = readTraceRecord(args);
    const call = { callId: record.callId, member: record.member, line: record.line };
    if (record.phase === "start") {
      sink.start({ ...call, args: record.args, argsTruncated: record.argsTruncated });
      return null;
    }
    const settled = { ...call, ms: record.ms, outcome: record.outcome };
    sink.end(record.outcome === "ok" ? { ...settled, result: record.text, resultTruncated: record.textTruncated } : { ...settled, error: record.text, errorTruncated: record.textTruncated });
    return null;
  };
}
function readTraceRecord(value) {
  const source = readTraceObject(value);
  const phase = source.phase;
  if (phase !== "start" && phase !== "end") throw new TypeError('trace requires a phase of "start" or "end"');
  const callId = readTraceInteger(source.callId, "trace callId", 0);
  const member = readTraceString(source.member, "trace member");
  const line = source.line === null ? null : readTraceInteger(source.line, "trace line", 1);
  if (phase === "start") {
    return {
      phase,
      callId,
      member,
      line,
      args: readTraceString(source.args, "trace args"),
      argsTruncated: readTraceBoolean(source.argsTruncated, "trace argsTruncated")
    };
  }
  const outcome = source.outcome;
  if (outcome !== "ok" && outcome !== "error") throw new TypeError('trace requires an outcome of "ok" or "error"');
  return {
    phase,
    callId,
    member,
    line,
    ms: readTraceDuration(source.ms),
    outcome,
    text: readTraceString(source.text, "trace text"),
    textTruncated: readTraceBoolean(source.textTruncated, "trace textTruncated")
  };
}
function readTraceObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("trace requires an argument object");
  }
  return value;
}
function readTraceString(value, label) {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
  return value;
}
function readTraceInteger(value, label, minimum) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${label} must be an integer of at least ${String(minimum)}`);
  }
  return value;
}
function readTraceDuration(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("trace ms must be a finite number");
  }
  return Math.max(0, Math.round(value));
}
function readTraceBoolean(value, label) {
  if (typeof value !== "boolean") throw new TypeError(`${label} must be a boolean`);
  return value;
}
function trackExternalWork(functions) {
  const inflight = /* @__PURE__ */ new Set();
  const tracked = {};
  for (const [name2, call] of Object.entries(functions)) {
    tracked[name2] = (args) => {
      const pending = call(args);
      inflight.add(pending);
      void pending.then(
        () => {
          inflight.delete(pending);
        },
        () => {
          inflight.delete(pending);
        }
      );
      return pending;
    };
  }
  return {
    functions: tracked,
    async drain() {
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    }
  };
}

// host/flow-state.ts
var MAX_CALLS = 200;
var MAX_REPORTS = 50;
var NO_RUN = { run: null, revision: 0, entries: [], reset: true };
var FlowState = class {
  /** runId → 记录。**只有当前这一版**：换 run 时旧的从这里删掉。 */
  runs = /* @__PURE__ */ new Map();
  /** 会话 id → 当前 run 的 id。 */
  current = /* @__PURE__ */ new Map();
  /**
   * 读一个会话当前 run 的状态快照。
   * @param sessionId - 目标会话。
   * @param since - 客户端已经拿到的条目数（下一次要的序号）；调用方已保证它是非负安全整数。
   * @returns 头部、游标与 `since` 之后的条目；接不上时整份重来（`reset: true`）。
   */
  read(sessionId, since) {
    const record = this.currentRun(sessionId);
    if (record === void 0) return NO_RUN;
    const oldest = record.entries[0]?.seq ?? record.nextSeq;
    const gap = since < oldest || since > record.nextSeq;
    return {
      run: header(record),
      revision: record.nextSeq,
      entries: gap ? [...record.entries] : record.entries.filter((entry) => entry.seq >= since),
      reset: gap
    };
  }
  /**
   * `flow/start`：开始新的一版 run，丢掉这个会话上一次的记录。
   * @param info - 事件 payload（run 身份与程序正文）。
   */
  start(info) {
    const previous = this.current.get(info.ownerSession);
    if (previous !== void 0) this.runs.delete(previous);
    this.current.set(info.ownerSession, info.runId);
    this.runs.set(info.runId, {
      runId: info.runId,
      label: info.label,
      code: info.code,
      lineCount: countLines(info.code),
      startedAt: Date.now(),
      status: "running",
      discarded: 0,
      entries: [],
      nextSeq: 0
    });
  }
  /**
   * `flow/call-start`：追加一条 `open` 的调用条目。
   * @param info - 事件 payload。
   */
  callStart(info) {
    const record = this.runs.get(info.runId);
    if (record === void 0) return;
    record.entries.push({
      kind: "call",
      seq: record.nextSeq,
      callId: info.callId,
      member: info.member,
      line: info.line,
      state: "open"
    });
    record.nextSeq += 1;
    this.trim(record);
  }
  /**
   * `flow/call-end`：合上配对的那条调用条目。
   *
   * 找不到配对条目就丢掉这条事件：唯一的可能是那条 `start` 已经被有界保留挤掉（或者这次 run 的记录
   * 已经被换掉了），而"凭空补一条已经结束的调用"会把一个没发生过的调用画到轨迹上。
   * @param info - 事件 payload。
   */
  callEnd(info) {
    const record = this.runs.get(info.runId);
    if (record === void 0) return;
    const at = record.entries.findIndex(
      (entry2) => entry2.kind === "call" && entry2.callId === info.callId && entry2.state === "open"
    );
    if (at < 0) return;
    const entry = record.entries[at];
    const settled = info.outcome === "ok" ? info.result : info.error;
    record.entries[at] = {
      ...entry,
      state: info.outcome === "ok" ? "ok" : "error",
      ms: info.ms,
      ...settled === void 0 ? {} : { preview: settled },
      ...info.synthetic === true ? { synthetic: true } : {}
    };
  }
  /**
   * `flow/report`：追加一条 report 条目。
   * @param info - 事件 payload。
   */
  report(info) {
    const record = this.runs.get(info.runId);
    if (record === void 0) return;
    const entry = { kind: "report", seq: record.nextSeq, text: info.text };
    record.entries.push(entry);
    record.nextSeq += 1;
    this.trim(record);
  }
  /**
   * `flow/end`：写终态。记录**不删**——面板要看到这次 run 是怎么结束的，直到下一次 `flow/start`。
   * @param info - 事件 payload（终态、作废条数与说明）。
   */
  end(info) {
    const record = this.runs.get(info.runId);
    if (record === void 0) return;
    record.status = info.status;
    record.endedAt = Date.now();
    record.discarded = info.discarded;
    if (info.detail === void 0) delete record.detail;
    else record.detail = info.detail;
  }
  /**
   * 取一个会话当前那一版 run。
   * @param sessionId - 目标会话。
   * @returns 记录；这个会话还没有过 run 时是 `undefined`。
   */
  currentRun(sessionId) {
    const runId = this.current.get(sessionId);
    return runId === void 0 ? void 0 : this.runs.get(runId);
  }
  /**
   * 把两类条目各自裁到上限。
   *
   * 按**种类**而不是按总长度裁：调用与 report 是两条独立的观察流，谁先涨满都不该挤掉另一种。
   * 两类各自按序号从旧到新丢，所以剩下的这一段永远是连续后缀——这正是 `since` 增量成立的前提。
   * @param record - 刚追加过条目的记录。
   */
  trim(record) {
    dropOldest(record, "call", MAX_CALLS);
    dropOldest(record, "report", MAX_REPORTS);
  }
};
function countLines(code) {
  return code === "" ? 0 : code.split("\n").length;
}
function dropOldest(record, kind, limit) {
  let count = 0;
  for (const entry of record.entries) if (entry.kind === kind) count += 1;
  while (count > limit) {
    const at = record.entries.findIndex((entry) => entry.kind === kind);
    if (at < 0) return;
    record.entries.splice(at, 1);
    count -= 1;
  }
}
function header(record) {
  return {
    runId: record.runId,
    label: record.label,
    code: record.code,
    lineCount: record.lineCount,
    status: record.status,
    startedAt: record.startedAt,
    ...record.endedAt === void 0 ? {} : { endedAt: record.endedAt },
    ...record.detail === void 0 ? {} : { detail: record.detail },
    discarded: record.discarded
  };
}

// host/job-runner.ts
import { performance } from "node:perf_hooks";
var CANCEL_REASON = "cancelled by the initiating agent";
function createProgramJobs(ctx, execute) {
  const live = /* @__PURE__ */ new Map();
  ctx.effect(() => async () => {
    const running = [...live.values()];
    for (const entry of running) entry.cancel(CANCEL_REASON);
    await Promise.all(running.map((entry) => entry.done));
    live.clear();
  }, "execution-engine.programs()");
  return {
    start(request) {
      const owner = request.parent;
      const running = live.get(owner.id);
      if (running !== void 0) throw new Error(alreadyRunning(running.jobId));
      let runId;
      const reports = createReportLedger({
        onDelivered: ({ text }) => {
          const identity = runIdentity(ctx, runId, "delivered report");
          if (identity === void 0) return;
          emitFlow(ctx, () => {
            ctx.emit("flow/report", { runId: identity, text });
          });
        }
      });
      const openCalls = /* @__PURE__ */ new Map();
      const trace = {
        start: (call) => {
          const identity = runIdentity(ctx, runId, "primitive call report");
          if (identity === void 0) return;
          openCalls.set(call.callId, { member: call.member, line: call.line, startedAt: performance.now() });
          emitFlow(ctx, () => {
            ctx.emit("flow/call-start", { runId: identity, ...call });
          });
        },
        end: (call) => {
          const identity = runIdentity(ctx, runId, "primitive call report");
          if (identity === void 0) return;
          openCalls.delete(call.callId);
          emitFlow(ctx, () => {
            ctx.emit("flow/call-end", { runId: identity, ...call });
          });
        },
        closeOpenCalls: (termination) => {
          const identity = runIdentity(ctx, runId, "synthetic primitive call closure");
          if (identity === void 0 || openCalls.size === 0) return;
          const now = performance.now();
          const unclosed = [...openCalls];
          openCalls.clear();
          for (const [callId, call] of unclosed) {
            emitFlow(ctx, () => {
              ctx.emit("flow/call-end", {
                runId: identity,
                callId,
                member: call.member,
                line: call.line,
                ms: Math.max(0, Math.round(now - call.startedAt)),
                outcome: "error",
                error: `the program ended before this call settled (${termination})`,
                errorTruncated: false,
                synthetic: true
              });
            });
          }
        }
      };
      const label = programLabel(request.code);
      const slot = { hooks: null };
      const jobId = ctx.jobs.start({
        kind: "execution-engine",
        label,
        // 0.2.1 起 `JobSpec.owner` 就是 SessionId；旧版那支传 Agent 会让注册表按对象查 id，
        // 直接以 `session "[object Object]" has no live agent` 拒绝。归属对象仍旧是 request.parent。
        owner: owner.id,
        run: () => {
          const controller = new AbortController();
          const hooks2 = {
            cancel: (reason) => {
              controller.abort(reason);
            },
            done: toJobOutcome(execute({ ...request, signal: controller.signal, reports, trace }), controller)
          };
          slot.hooks = hooks2;
          return hooks2;
        }
      });
      runId = jobId;
      const hooks = slot.hooks;
      if (hooks === null) throw new Error("execution-engine: ctx.jobs.start returned without running the producer");
      const submitted = { jobId, cancel: hooks.cancel, done: hooks.done };
      live.set(owner.id, submitted);
      void hooks.done.then((outcome) => {
        if (live.get(owner.id) === submitted) live.delete(owner.id);
        const discarded = outcome.status === "killed" ? discardPending(ctx, reports, owner) : 0;
        trace.closeOpenCalls(outcome.detail ?? outcome.status);
        emitFlow(ctx, () => {
          ctx.emit("flow/end", {
            runId: jobId,
            status: outcome.status,
            discarded,
            ...outcome.detail === void 0 ? {} : { detail: outcome.detail }
          });
        });
      });
      emitFlow(ctx, () => {
        ctx.emit("flow/start", { runId: jobId, label, ownerSession: owner.id, code: request.code });
      });
      return jobId;
    },
    async cancel(sessionId) {
      const entry = live.get(sessionId);
      if (entry === void 0) return { cancelled: false };
      entry.cancel(CANCEL_REASON);
      const outcome = await entry.done;
      return {
        cancelled: true,
        jobId: entry.jobId,
        status: outcome.status,
        ...outcome.detail === void 0 ? {} : { detail: outcome.detail }
      };
    }
  };
}
function runIdentity(ctx, runId, subject) {
  if (runId === void 0) {
    ctx.logger.warn(`execution-engine: dropping a ${subject}: this run has no job id yet`);
    return void 0;
  }
  return runId;
}
function emitFlow(ctx, emit) {
  try {
    emit();
  } catch (error) {
    for (const cause of error instanceof AggregateError ? error.errors : [error]) {
      ctx.logger.warn(`execution-engine: a flow/* listener threw: ${renderThrown2(cause)}`);
    }
  }
}
function discardPending(ctx, reports, owner) {
  try {
    return reports.discardPending(owner);
  } catch (error) {
    ctx.logger.warn(`execution-engine: discarding undelivered reports failed: ${renderThrown2(error)}`);
    return 0;
  }
}
function alreadyRunning(jobId) {
  return `execution-engine: \u5DF2\u7ECF\u6709\u4E00\u4E2A\u7A0B\u5E8F\u5728\u8DD1\uFF08${jobId}\uFF09\uFF0C\u8981\u5148\u53D6\u6D88\u5B83\u518D\u542F\u52A8\u65B0\u7684\u3002`;
}
function toJobOutcome(settled, controller) {
  return settled.then(
    (outcome) => controller.signal.aborted ? { status: "killed", detail: cancelDetail(controller.signal.reason) } : {
      status: outcome.status,
      ...outcome.detail === void 0 ? {} : { detail: outcome.detail }
    },
    (error) => controller.signal.aborted ? { status: "killed", detail: cancelDetail(controller.signal.reason) } : { status: "failed", detail: renderThrown2(error) }
  );
}
function cancelDetail(reason) {
  return reason === void 0 ? "cancelled" : renderThrown2(reason);
}
function programLabel(code) {
  return firstLineLabel(code, "run_program");
}
function renderThrown2(error) {
  return error instanceof Error ? error.message : String(error);
}

// host/routes.ts
async function handleState(state, request) {
  const query = new URL(request.url).searchParams;
  const sessionId = query.get("sessionId");
  const since = Number(query.get("since") ?? "0");
  if (sessionId === null || sessionId === "" || !Number.isSafeInteger(since) || since < 0) {
    return new Response("Invalid execution-engine state query.", { status: 400 });
  }
  const snapshot = state.read(sessionId, since);
  return Response.json(snapshot);
}
async function handleCancel(cancelProgram, request) {
  const sessionId = new URL(request.url).searchParams.get("sessionId");
  if (sessionId === null || sessionId === "") {
    return new Response("Invalid execution-engine session id.", { status: 400 });
  }
  return Response.json(toCancelResult(await cancelProgram(sessionId)));
}
function toCancelResult(result) {
  return {
    cancelled: result.cancelled,
    ...result.jobId === void 0 ? {} : { jobId: result.jobId },
    ...result.status === void 0 ? {} : { status: result.status },
    ...result.detail === void 0 ? {} : { detail: result.detail }
  };
}

// host/sdk.ts
var SDK_SECTION_NAME = "execution-engine-sdk";
function sdkText(timeouts) {
  return `## run_program

\`run_program\` \u628A\u4E00\u6BB5 TypeScript \u7A0B\u5E8F\u4EA4\u7ED9\u6267\u884C\u5F15\u64CE\uFF0C**\u7ACB\u523B\u8FD4\u56DE\u4E00\u4E2A job id**\uFF1A\u7A0B\u5E8F\u5728\u540E\u53F0\u8DD1\uFF0C
\u4E0D\u963B\u585E\u4F60\u5F53\u524D\u7684\u56DE\u5408\u3002\u6BCF\u4E2A\u4F1A\u8BDD\u540C\u65F6\u53EA\u80FD\u6709\u4E00\u4E2A\u7A0B\u5E8F\u5728\u8DD1\uFF1B\u5DF2\u7ECF\u6709\u7A0B\u5E8F\u5728\u8DD1\u65F6\u8FD9\u6B21\u542F\u52A8\u4F1A\u88AB\u62D2\u7EDD\uFF0C
\u9519\u8BEF\u91CC\u5E26\u7740\u90A3\u4E2A job id\uFF0C\u8981\u5148 \`cancel_program\`\u3002

**\u7A0B\u5E8F\u7684\u7ED3\u679C\u4E0D\u4F1A\u56DE\u5230\u4F60\u8FD9\u91CC**\uFF1A\u5B83\u8DD1\u5B8C\u3001\u5931\u8D25\u6216\u88AB\u53D6\u6D88\u90FD\u4E0D\u4F1A\u901A\u77E5\u4F60\u3002\u4F60\u5728\u672C\u56DE\u5408\u80FD\u505A\u7684\u662F\u542F\u52A8\u4E0E\u53D6\u6D88\u3002
\u6240\u4EE5\u7A0B\u5E8F\u8981\u5199\u6210\u4E00\u4E2A\u80FD\u81EA\u5DF1\u8DD1\u5B8C\u7684\u6574\u4F53\uFF1A\u4E0D\u786E\u5B9A\u7684\u6B65\u9AA4\u6D3E\u5B50 agent\uFF0C\u786E\u5B9A\u7684\u6B65\u9AA4\u8DD1\u5916\u90E8\u7A0B\u5E8F\u2014\u2014
\u5199\u5B8C\u4E4B\u540E\u6267\u884C\u662F\u673A\u68B0\u7684\u3002

\u7A0B\u5E8F\u552F\u4E00\u7684\u56DE\u62A5\u901A\u9053\u662F\u5B83\u81EA\u5DF1\u8C03\u7684 \`report\`\uFF1A\u6BCF\u6761 report \u4F5C\u4E3A\u4E00\u6761\u72EC\u7ACB\u6D88\u606F\u5524\u9192\u4F60\uFF0C**\u6309\u7A0B\u5E8F\u7684\u8C03\u7528\u987A\u5E8F
\u5230\u8FBE**\uFF0C\u4E0D\u4F1A\u548C\u5176\u4ED6\u6D88\u606F\u6324\u5728\u4E00\u8D77\u3002\u62A5\u4EC0\u4E48\u3001\u62A5\u51E0\u6B21\u7531\u7A0B\u5E8F\u51B3\u5B9A\u2014\u2014\u6512\u5230\u9636\u6BB5\u8FB9\u754C\u518D\u62A5\u662F\u4F60\u7684\u7A0B\u5E8F\u8BE5\u6709\u7684\u7EAA\u5F8B\u3002

\`cancel_program\` \u5728**\u6E05\u7406\u771F\u6B63\u5B8C\u6210\u4E4B\u540E**\u624D\u8FD4\u56DE\uFF1A\u8FDB\u7A0B\u3001\u5B50 agent \u4E0E\u4E34\u65F6\u76EE\u5F55\u90FD\u5DF2\u7ECF\u6536\u5E72\u51C0\u3002
\u7A0B\u5E8F\u91CC**\u6CA1\u6709 \`await\` \u7684\u5916\u90E8\u7A0B\u5E8F\u4E5F\u7B97\u5728\u6E05\u7406\u8303\u56F4\u5185**\uFF0C\u6240\u4EE5\u53D6\u6D88\u53EF\u80FD\u8981\u7B49\u5230\u5B83\u7ED3\u675F\u2014\u2014
\u8FD9\u6BB5\u65F6\u95F4\u53D7\u90A3\u4E00\u6B21 \`process\` \u81EA\u5DF1\u7684\u8D85\u65F6\u7EA6\u675F\u3002

\u7A0B\u5E8F\u662F**\u53EF\u64E6\u9664 TypeScript**\uFF1A\u7C7B\u578B\u53EA\u662F\u88C5\u9970\uFF0C\u8FD0\u884C\u65F6\u88AB\u5265\u6389\uFF0C\u6CA1\u6709\u7F16\u8BD1\u671F\u68C0\u67E5\u3002
\`enum\`\u3001\u5E26\u8FD0\u884C\u65F6\u8BED\u4E49\u7684 \`namespace\`\u3001\u6784\u9020\u5668\u53C2\u6570\u5C5E\u6027\u4E00\u7C7B\u9700\u8981\u751F\u6210\u4EE3\u7801\u7684\u5199\u6CD5\u4F1A\u88AB\u62D2\u7EDD\uFF0C\u62A5\u9519\u4F1A\u8BF4\u660E\u600E\u4E48\u6539\u3002

\u7A0B\u5E8F\u5728\u72EC\u7ACB\u8FDB\u7A0B\u91CC\u8FD0\u884C\uFF0C\u9876\u5C42 \`await\` \u4E0E \`return\` \u53EF\u7528\u3002**\`return\` \u7684\u503C\u4E0D\u4F1A\u56DE\u5230\u4F60\u8FD9\u91CC**\uFF1A\u672C\u6B21 run \u7684\u7ED3\u679C\u4E0D\u56DE\u4E3B agent\uFF0C\`report\` \u662F\u552F\u4E00\u7684\u56DE\u62A5\u901A\u9053\u3002\u7A0B\u5E8F\u91CC**\u6CA1\u6709 \`console\`**\uFF0C\u63A7\u5236\u53F0\u6253\u70B9\u4F1A\u76F4\u63A5\u62A5\u9519\u3002\u7A0B\u5E8F\u91CC\u53EF\u7528\u7684 API\uFF1A

\`\`\`ts
/** \u672C\u6B21 run \u7684\u4E0A\u4E0B\u6587\u3002 */
declare const flow: {
  /** \u672C\u6B21 run \u4E13\u5C5E\u7684\u4E34\u65F6\u76EE\u5F55\uFF1B\u5F15\u64CE\u521B\u5EFA\uFF0Crun \u7ED3\u675F\u65F6\u6574\u4F53\u5220\u9664\u3002 */
  readonly tmpDir: string
}

/**
 * \u6D3E\u4E00\u4E2A\u5B50 agent \u6267\u884C\u4E00\u6BB5\u5DE5\u4F5C\uFF0C\u8FD4\u56DE\u5B83\u7684\u6700\u7EC8\u6587\u672C\u3002prompt \u662F\u7A0B\u5E8F\u91CC\u7684\u5B57\u9762\u91CF\u3002
 * \u6B63\u5E38\u5B8C\u6210\u4F46\u6CA1\u6709\u6587\u672C\u5757\u65F6\u662F\u7A7A\u4E32\u2014\u2014\u90A3\u662F"\u5B50 agent \u6CA1\u4EA7\u51FA\u6587\u672C"\uFF0C\u4E0D\u662F"\u7B54\u6848\u88AB\u4E22\u4E86"\u3002
 * \`provider\` \u4E0E \`model\` \u4E00\u8D77\u7ED9\uFF0C\u624D\u80FD\u6307\u5B9A\u8FD9\u4E00\u6B65\u7528\u54EA\u4E2A\u6A21\u578B\uFF1B\u4E24\u4E2A\u90FD\u4E0D\u7ED9\u5C31\u662F\u6CBF\u7528\u5F53\u524D\u4F1A\u8BDD\u7684\u6A21\u578B\u3002
 * \u8FD9\u4E24\u4E2A id \u5148\u7528\u4F60\u7684 \`list_subagent_models\` \u5DE5\u5177\u67E5\uFF08\u4E0D\u5E26\u53C2\u6570\u5217 provider\uFF0C\u5E26 \`provider\` \u5217\u5B83\u7684 model\uFF09\uFF1B
 * \u67E5\u4E0D\u5230\u5C31\u8BF4\u660E\u8FD9\u4E2A\u90E8\u7F72\u6CA1\u6709\u5F00\u653E\u4EFB\u4F55\u53EF\u9009\u8DEF\u7531\u2014\u2014\u4E0D\u8981\u731C id\u3002
 * \u4E0D\u5728\u90E8\u7F72\u5141\u8BB8\u6E05\u5355\u91CC\u7684 route \u4F1A\u5728\u8C03\u7528\u65F6\u88AB\u62D2\u7EDD\uFF0C\u9519\u8BEF\u91CC\u4F1A\u5217\u51FA\u53EF\u7528\u7684 route\u3002
 */
declare function dispatchsubagent(
  prompt: string,
  opts?: { provider?: string; model?: string },
): Promise<string>

/** \u6267\u884C\u4E00\u4E2A\u5916\u90E8\u7A0B\u5E8F\u3002\u975E\u96F6\u9000\u51FA\u7801\u4E0E\u8D85\u65F6\u90FD\u6B63\u5E38\u8FD4\u56DE\uFF0C\u7531\u7A0B\u5E8F\u81EA\u5DF1\u5224\u65AD\u3002 */
declare function process(argv: string[], opts?: ProcessOptions): Promise<ProcessResult>

/** \u540C process\uFF0C\u4F46\u975E\u96F6\u9000\u51FA\u7801\u6216\u8D85\u65F6\u629B\u51FA\u3002\u7528\u4E8E\u8868\u8FBE"\u8FD9\u4E00\u6B65\u5FC5\u987B\u6210\u529F"\u3002 */
declare function processOrThrow(argv: string[], opts?: ProcessOptions): Promise<ProcessOutput>

/**
 * \u5411\u53D1\u8D77\u4F60\u7684\u4F1A\u8BDD\u5355\u5411\u6C47\u62A5\u4E00\u6BB5\u5185\u5BB9\u3002\u5B83\u6210\u4E3A\u90A3\u8FB9\u72EC\u7ACB\u7684\u4E00\u8F6E\uFF0C\u6309\u4F60\u8C03\u7528\u7684\u987A\u5E8F\u5230\u8FBE\u3002
 * await \u53EA\u7B49\u6295\u9012\u6210\u529F\uFF0C\u4E0D\u7B49\u5B83\u5904\u7406\u5B8C\uFF1B\u7A0B\u5E8F\u88AB\u53D6\u6D88\u65F6\u5DF2\u7ECF\u6295\u51FA\u53BB\u4F46\u8FD8\u6CA1\u88AB\u8BFB\u5230\u7684\u6C47\u62A5\u4F1A\u4F5C\u5E9F\u3002
 */
declare function report(text: string): Promise<void>

/** \u8BFB\u4E00\u4E2A\u6587\u672C\u6587\u4EF6\u3002\u8DEF\u5F84\u5E94\u5F53\u843D\u5728 flow.tmpDir \u6216\u672C\u6B21 run \u7684\u5DE5\u4F5C\u76EE\u5F55\u5185\u2014\u2014\u8FD9\u662F\u7ED9\u7A0B\u5E8F\u7684\u5F15\u5BFC\uFF0C\u4E0D\u662F\u5B89\u5168\u8FB9\u754C\u3002 */
declare function readTextFile(path: string): Promise<string>

/** \u5199\u4E00\u4E2A\u6587\u672C\u6587\u4EF6\u3002\u8DEF\u5F84\u5E94\u5F53\u843D\u5728 flow.tmpDir \u6216\u672C\u6B21 run \u7684\u5DE5\u4F5C\u76EE\u5F55\u5185\u2014\u2014\u8FD9\u662F\u7ED9\u7A0B\u5E8F\u7684\u5F15\u5BFC\uFF0C\u4E0D\u662F\u5B89\u5168\u8FB9\u754C\u3002 */
declare function writeTextFile(path: string, text: string): Promise<void>

/** \u8DEF\u5F84\u662F\u5426\u5B58\u5728\u3002\u8DEF\u5F84\u5E94\u5F53\u843D\u5728 flow.tmpDir \u6216\u672C\u6B21 run \u7684\u5DE5\u4F5C\u76EE\u5F55\u5185\u2014\u2014\u8FD9\u662F\u7ED9\u7A0B\u5E8F\u7684\u5F15\u5BFC\uFF0C\u4E0D\u662F\u5B89\u5168\u8FB9\u754C\u3002 */
declare function exists(path: string): Promise<boolean>

/** \u6807\u51C6 fetch\u3002 */
declare function fetch(input: string, init?: object): Promise<Response>

interface ProcessOptions {
  /** \u672C\u6B21\u6267\u884C\u7684\u8D85\u65F6\uFF08\u6BEB\u79D2\uFF09\u3002\u9ED8\u8BA4 ${String(timeouts.defaultTimeoutMs)}\uFF0C\u4E0A\u9650 ${String(timeouts.maxTimeoutMs)}\uFF1B\u8D85\u4E0A\u9650\u5728\u6267\u884C\u524D\u88AB\u62D2\u7EDD\u3002 */
  timeoutMs?: number
}

interface ProcessResult {
  /** \u9000\u51FA\u7801\uFF1B\u8FDB\u7A0B\u88AB\u4FE1\u53F7\u6740\u6B7B\uFF08\u4F8B\u5982\u8D85\u65F6\uFF09\u65F6\u4E3A -1\u3002 */
  code: number
  /** \u8BCA\u65AD\u7528\u6807\u51C6\u8F93\u51FA\uFF1B\u4E0D\u627F\u8F7D\u4E1A\u52A1\u8FD4\u56DE\u503C\u3002 */
  stdout: string
  /** \u8BCA\u65AD\u7528\u6807\u51C6\u9519\u8BEF\u3002 */
  stderr: string
  /** \u672C\u6B21\u6267\u884C\u662F\u5426\u649E\u4E0A\u4E86\u8D85\u65F6\u3002 */
  timedOut: boolean
}

interface ProcessOutput {
  stdout: string
  stderr: string
}
\`\`\`

\u53D6\u503C\u7EA6\u5B9A\uFF1A\u8DE8\u8FDB\u7A0B\u6CA1\u6709 \`return\`\uFF0C\`stdout\` / \`stderr\` \u53EA\u7528\u4E8E\u8BCA\u65AD\u3002\u503C\u786E\u5B9E\u5728\u5916\u90E8\u811A\u672C\u91CC\u65F6\uFF0C
\u8BA9\u811A\u672C\u5199\u6587\u4EF6\u3001\u7A0B\u5E8F\u8BFB\u6587\u4EF6\uFF1A

\`\`\`ts
await processOrThrow(['python', 'add.py', '1', '2'])   // \u975E\u96F6\u5C31\u629B\uFF0C\u4E0D\u4F1A\u5F80\u4E0B\u8D70
const sum = Number(await readTextFile(flow.tmpDir + '/result.txt'))   // \u5230\u8FD9\u4E00\u884C\uFF0C\u811A\u672C\u4E00\u5B9A\u6210\u529F
\`\`\`

\u5148\u7528 \`processOrThrow\` \u786E\u8BA4\u6210\u529F\u518D\u8BFB\u6587\u4EF6\uFF0C\u5426\u5219\u4F1A\u8BFB\u5230\u4E0D\u5B58\u5728\u7684\u6216\u5199\u4E86\u4E00\u534A\u7684\u6587\u4EF6\u3002

\`dispatchsubagent\` \u7684\u5931\u8D25\u4E5F\u662F\u5F02\u5E38\uFF1A\u5B50 agent \u6CA1\u6709\u6B63\u5E38\u5B8C\u6210\u65F6\u5B83\u629B\u51FA\uFF0C\u6D88\u606F\u91CC\u5E26\u7ED3\u675F\u7684\u7C7B\u522B
\uFF08\`error\` / \`refusal\` / \`max-tokens\` \u4E00\u7C7B\uFF09\uFF0C\u4EE5\u53CA provider \u5199\u7684\u8BCA\u65AD\u4E0E\u7ED3\u675F\u524D\u5DF2\u4EA7\u751F\u7684\u90E8\u5206\u8F93\u51FA\u3002
\u8981\u7528\u5B83\u7684\u8FD4\u56DE\u503C\u5C31\u5FC5\u987B\u81EA\u5DF1 \`try/catch\`\u2014\u2014\u9759\u9ED8\u62FF\u5230\u4E00\u6BB5\u53EF\u80FD\u662F\u9519\u8BEF\u63CF\u8FF0\u7684\u6587\u5B57\uFF0C\u4F1A\u8BA9\u5931\u8D25\u4F2A\u88C5\u6210\u6210\u529F\u3002
`;
}

// host/tool.ts
import { defineTool } from "@deepseek-ai/dsh-tools";
function createRunProgramTool(run) {
  return defineTool({
    name: "run_program",
    description: "\u628A\u4E00\u6BB5 TypeScript \u7A0B\u5E8F\u4EA4\u7ED9\u6267\u884C\u5F15\u64CE\u5728\u540E\u53F0\u8FD0\u884C\uFF0C\u7ACB\u523B\u8FD4\u56DE\u5B83\u7684 job id\uFF0C\u4E0D\u963B\u585E\u4F60\u5F53\u524D\u7684\u56DE\u5408\u3002\u6BCF\u4E2A\u4F1A\u8BDD\u540C\u65F6\u53EA\u80FD\u6709\u4E00\u4E2A\u7A0B\u5E8F\u5728\u8DD1\uFF1A\u5DF2\u7ECF\u6709\u7A0B\u5E8F\u5728\u8DD1\u65F6\u8FD9\u6B21\u542F\u52A8\u4F1A\u88AB\u62D2\u7EDD\uFF0C\u9519\u8BEF\u91CC\u5E26\u7740\u90A3\u4E2A job id\u3002\u7A0B\u5E8F\u8DD1\u5B8C\u3001\u5931\u8D25\u6216\u88AB\u53D6\u6D88\u90FD\u4E0D\u4F1A\u901A\u77E5\u4F60\uFF1B\u8981\u8BA9\u5B83\u505C\u4E0B\u6765\u7528 cancel_program\u3002\u7A0B\u5E8F\u5728\u72EC\u7ACB\u8FDB\u7A0B\u91CC\u8FD0\u884C\uFF0C\u9876\u5C42 await \u4E0E return \u53EF\u7528\uFF1Breturn \u7684\u503C\u4E0D\u4F1A\u56DE\u5230\u4F60\u8FD9\u91CC\uFF0C\u7A0B\u5E8F\u91CC\u4E5F\u6CA1\u6709 console\u3002\u7528 process \u6267\u884C\u5916\u90E8\u7A0B\u5E8F\uFF0C\u7528 flow.tmpDir \u8BFB\u5199\u4E2D\u95F4\u6587\u4EF6\uFF0C\u7528 report \u628A\u8FDB\u5C55\u53D1\u56DE\u53D1\u8D77\u4F1A\u8BDD\u3002\u6240\u6709\u5916\u90E8\u6267\u884C\u90FD\u4EA4\u7ED9 process\uFF0C\u8D85\u65F6\u4E0E\u8FDB\u7A0B\u6811\u6E05\u7406\u7531\u5F15\u64CE\u8D1F\u8D23\u3002",
    parameters: {
      code: {
        type: "string",
        required: true,
        description: "\u8981\u6267\u884C\u7684\u7A0B\u5E8F\u6E90\u7801\uFF08\u53EF\u64E6\u9664 TypeScript\uFF09\u3002\u53EF\u7528 API \u89C1\u7CFB\u7EDF\u63D0\u793A\u4E2D\u7684\u6267\u884C\u5F15\u64CE\u4E00\u8282\u3002"
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          jobId: { type: "string", required: true },
          status: { type: "string", required: true }
        }
      },
      render: (_args, value) => [{
        type: "text",
        text: `\u7A0B\u5E8F\u5DF2\u5728\u540E\u53F0\u8FD0\u884C\uFF08${value.jobId}\uFF09\u3002\u7528 cancel_program \u505C\u6B62\u5B83\u3002`
      }]
    },
    async execute(args, exec) {
      return { jobId: run(args, exec), status: "running" };
    }
  });
}
function createCancelProgramTool(cancel) {
  return defineTool({
    name: "cancel_program",
    description: "\u505C\u6B62\u4F60\u5F53\u524D\u5728\u8DD1\u7684\u90A3\u4E2A\u7A0B\u5E8F\u3002\u8FD4\u56DE\u65F6\u5B83\u3001\u5B83\u8D77\u7684\u5916\u90E8\u8FDB\u7A0B\u4E0E\u5B50 agent \u90FD\u5DF2\u7ECF\u505C\u4E0B\u6765\uFF0C\u672C\u6B21 run \u7684\u4E34\u65F6\u76EE\u5F55\u4E5F\u5DF2\u7ECF\u5220\u9664\u3002\u6CA1\u6709\u7A0B\u5E8F\u5728\u8DD1\u65F6\u4E5F\u6B63\u5E38\u8FD4\u56DE\uFF0C\u4E0D\u662F\u9519\u8BEF\u3002",
    parameters: {},
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cancelled: { type: "boolean", required: true },
          jobId: { type: "string" },
          status: { type: "string" },
          detail: { type: "string" }
        }
      },
      render: (_args, value) => {
        if (!value.cancelled) return [{ type: "text", text: "\u5F53\u524D\u6CA1\u6709\u6B63\u5728\u8FD0\u884C\u7684\u7A0B\u5E8F\u3002" }];
        const detail = value.detail === void 0 ? "" : `\uFF1A${value.detail}`;
        return [{ type: "text", text: `\u7A0B\u5E8F ${String(value.jobId)} \u5DF2\u7ECF\u505C\u6B62\uFF08${String(value.status)}${detail}\uFF09\u3002` }];
      }
    },
    execute(_args, exec) {
      return cancel(exec);
    }
  });
}

// host/index.ts
var ProcessConfigSchema = z.object({
  defaultTimeoutMs: z.natural().default(DEFAULT_PROCESS_TIMEOUT_MS),
  maxTimeoutMs: z.natural().default(MAX_PROCESS_TIMEOUT_MS)
});
var Config = z.object({
  process: ProcessConfigSchema.default({}),
  // `min(1)` 挡空串；纯空白名是 `resolveSubagentProvider` 的 trim 检查挡的（见 host/config.ts）。
  subagentProvider: z.string().min(1).default(DEFAULT_SUBAGENT_PROVIDER)
});
var name = "execution-engine";
var inject = ["tools", "jobs", "ptcRuntime", "subprocess", "subagents", "sandbox", "systemPrompt"];
function apply(ctx, config) {
  const timeouts = resolveProcessTimeouts(config);
  const subagentProvider = resolveSubagentProvider(config);
  const sandboxPolicy = ctx.ptcRuntime.sandboxMode === void 0 ? void 0 : ctx.get("sandboxPolicy");
  if (ctx.ptcRuntime.sandboxMode !== void 0 && sandboxPolicy === void 0) {
    throw new Error("execution-engine: the mounted PTC runtime confines but ctx.sandboxPolicy is missing");
  }
  const authorityOf = (exec) => {
    const session = exec.agent?.session;
    const policy = sandboxPolicy?.resolve(session === void 0 ? {} : { session });
    const cwd = policy?.workspaceRoot ?? (session === void 0 ? void 0 : ctx.get("workingDirectory")?.get(session) ?? session.header.cwd);
    if (cwd === void 0) {
      throw new Error(
        "execution-engine: run_program needs a working directory; mount sandboxPolicy or call it from an agent session"
      );
    }
    return { cwd, ...policy === void 0 ? {} : { sandboxPolicy: policy } };
  };
  const ownerOf = (exec, tool) => {
    const owner = exec.agent;
    if (owner === void 0) {
      throw new Error(`execution-engine: ${tool} requires an initiating agent to attribute the program to`);
    }
    return owner;
  };
  ctx.jobs.attachController("execution-engine");
  const programs = createProgramJobs(ctx, (request) => runProgram(
    {
      ptcRuntime: ctx.ptcRuntime,
      subprocess: ctx.subprocess,
      subagents: ctx.subagents,
      sandbox: ctx.sandbox,
      timeouts,
      subagentProvider,
      // 子 agent 的显式模型路由授权来自**同一份**部署策略（phase8-plan §3.1）：不做快照，
      // 每次调用现读 `allowedRoutes()`，所以 run 期间的设置变化立刻生效（§9 R2）。
      // 策略服务不在 `inject` 里，理由与 `connection` 同一条——它是 web-app bundle 挂的
      // 部署特性，缺席只该让"显式指定路由"被拒，不该让整个引擎不注册。
      modelSelection: () => ctx.get("subagentModelSelection")?.allowedRoutes(),
      warn: (message) => {
        ctx.logger.warn(message);
      }
    },
    request
  ));
  ctx.tools.register(createRunProgramTool((args, exec) => {
    const authority = authorityOf(exec);
    const parent = ownerOf(exec, "run_program");
    return programs.start({
      code: args.code,
      cwd: authority.cwd,
      parent,
      ...authority.sandboxPolicy === void 0 ? {} : { sandboxPolicy: authority.sandboxPolicy }
    });
  }));
  ctx.tools.register(createCancelProgramTool((exec) => programs.cancel(ownerOf(exec, "cancel_program").id)));
  const flow = new FlowState();
  ctx.on("flow/start", (info) => {
    flow.start(info);
  });
  ctx.on("flow/call-start", (info) => {
    flow.callStart(info);
  });
  ctx.on("flow/call-end", (info) => {
    flow.callEnd(info);
  });
  ctx.on("flow/report", (info) => {
    flow.report(info);
  });
  ctx.on("flow/end", (info) => {
    flow.end(info);
  });
  ctx.inject(["connection"], (routeCtx) => {
    routeCtx.effect(() => routeCtx.connection.fetch.register({
      path: STATE_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: (request) => handleState(flow, request)
    }), "execution-engine: state route");
    routeCtx.effect(() => routeCtx.connection.fetch.register({
      path: CANCEL_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: (request) => handleCancel(programs.cancel, request)
    }), "execution-engine: cancel route");
  });
  ctx.effect(() => ctx.systemPrompt.section({
    name: SDK_SECTION_NAME,
    order: ctx.systemPrompt.getSectionOrder("TOOLS_SDK"),
    // 程序示例里的花括号不是提示变量引用。
    interpolate: false,
    text: sdkText(timeouts)
  }), "execution-engine.sdk-section()");
}
export {
  Config,
  apply,
  inject,
  name
};
