import test from "node:test";
import assert from "node:assert/strict";
import { onRequest, onResponse } from "./magpie-websearch-citations.middleware.js";

function dshSearchBody(query = "latest Go release") {
  return {
    model: "0t-pro-2/gpt-6.2-astra",
    max_tokens: 4096,
    messages: [{
      role: "user",
      content: [{ type: "text", text: `Perform a web search for the query: ${query}` }],
    }],
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
    thinking: { type: "disabled" },
  };
}

test("injects citations into text block when web_search_tool_result is present", () => {
  const body = {
    role: "assistant",
    content: [
      {
        type: "web_search_tool_result",
        content: [
          { type: "web_search_result", url: "https://example.com/a", title: "Site A" },
          { type: "web_search_result", url: "https://example.com/b", title: "Site B" },
        ],
      },
      {
        type: "text",
        text: "Here is the comprehensive answer summarized from Site A and Site B.",
      },
    ],
  };

  const res = onResponse(body, { protocol: "anthropic" });
  assert.ok(res);
  const textBlock = res.content.find((b) => b.type === "text");
  assert.ok(textBlock.citations);
  assert.equal(textBlock.citations.length, 2);
  assert.equal(textBlock.citations[0].url, "https://example.com/a");
  assert.equal(textBlock.citations[0].title, "Site A");
  assert.equal(textBlock.citations[0].cited_text, "Here is the comprehensive answer summarized from Site A and Site B.");
  assert.equal(textBlock.citations[1].url, "https://example.com/b");
  assert.ok(textBlock.citations[1].cited_text.length <= 125);
});

test("bypasses when protocol is not anthropic", () => {
  const body = {
    content: [
      { type: "web_search_tool_result", content: [{ url: "https://example.com" }] },
      { type: "text", text: "Answer" },
    ],
  };
  const res = onResponse(body, { protocol: "openai" });
  assert.equal(res, undefined);
});

test("bypasses when enabled = false", () => {
  const body = {
    content: [
      { type: "web_search_tool_result", content: [{ url: "https://example.com" }] },
      { type: "text", text: "Answer" },
    ],
  };
  const res = onResponse(body, { protocol: "anthropic", options: { enabled: false } });
  assert.equal(res, undefined);
});

test("respects maxDigest and maxCitations options", () => {
  const body = {
    content: [
      {
        type: "web_search_tool_result",
        content: [
          { url: "https://example.com/1", title: "1" },
          { url: "https://example.com/2", title: "2" },
          { url: "https://example.com/3", title: "3" },
        ],
      },
      {
        type: "text",
        text: "Long long answer text that should be digested into small parts.",
      },
    ],
  };
  const res = onResponse(body, {
    protocol: "anthropic",
    options: { maxCitations: 2, maxDigest: 10 },
  });
  assert.ok(res);
  const citations = res.content[1].citations;
  assert.equal(citations.length, 2);
  assert.ok(citations[1].cited_text.endsWith("…"));
});

test("safely handles malformed body without throwing", () => {
  assert.equal(onResponse(null, {}), undefined);
  assert.equal(onResponse({}, {}), undefined);
  assert.equal(onResponse({ content: [] }, {}), undefined);
});

test("onRequest forces web_search and adds a guard for DSH's helper request", () => {
  const body = dshSearchBody("latest Go release");
  const ctx = { protocol: "anthropic", options: {}, state: {} };
  const res = onRequest(body, ctx);

  assert.equal(res, body);
  assert.deepEqual(body.tool_choice, { type: "tool", name: "web_search" });
  assert.match(body.system, /MUST call the web_search tool before answering/);
  assert.equal(ctx.state.dshSearch.query, "latest Go release");
  assert.equal(ctx.state.dshSearch.forcedTool, true);
  assert.equal(ctx.state.dshSearch.injectedInstruction, true);
});

test("onRequest leaves normal chat requests untouched", () => {
  const body = {
    model: "minimax-cn/DeepSeek-Flash",
    messages: [{ role: "user", content: "hello" }],
  };
  const ctx = { protocol: "openai", options: {}, state: {} };
  assert.equal(onRequest(body, ctx), undefined);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.system, undefined);
  assert.equal(ctx.state.dshSearch, undefined);
});

test("onRequest ignores other Anthropic web_search requests", () => {
  const body = {
    model: "claude-sonnet-5",
    system: "existing instructions",
    messages: [{ role: "user", content: [{ type: "text", text: "search the latest news" }] }],
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
  };
  const ctx = { protocol: "anthropic", options: {}, state: {} };
  assert.equal(onRequest(body, ctx), undefined);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.system, "existing instructions");
});

test("onRequest respects an explicit tool_choice and option switches", () => {
  const noneBody = dshSearchBody();
  noneBody.tool_choice = { type: "none" };
  const noneCtx = { protocol: "anthropic", options: { injectSearchInstruction: false }, state: {} };
  assert.equal(onRequest(noneBody, noneCtx), undefined);
  assert.deepEqual(noneBody.tool_choice, { type: "none" });
  assert.equal(noneBody.system, undefined);

  const disabledBody = dshSearchBody();
  assert.equal(onRequest(disabledBody, { protocol: "anthropic", options: { enabled: false }, state: {} }), undefined);
  assert.equal(disabledBody.tool_choice, undefined);
});

test("onResponse recovers real links from an unsearched DSH answer", () => {
  const body = {
    role: "assistant",
    content: [{
      type: "text",
      text: "The upstream model answered without searching. See [Go docs](https://go.dev/doc/) and https://go.dev/blog/go1.25. Also see https://go.dev/doc/ again.",
    }],
  };
  const ctx = {
    protocol: "anthropic",
    options: {},
    state: { dshSearch: { query: "latest Go release" } },
  };
  const res = onResponse(body, ctx);

  assert.equal(res, body);
  const block = res.content[0];
  assert.equal(block.type, "web_search_tool_result");
  assert.equal(block.content.length, 2);
  assert.deepEqual(block.content.map((item) => item.url), ["https://go.dev/doc/", "https://go.dev/blog/go1.25"]);
  assert.equal(block.content[0].title, "Go docs");
  assert.match(block.content[0].snippet, /^\[search not confirmed;/);
  assert.equal(ctx.state.dshSearch.recoveredLinks, 2);
  const text = res.content[1];
  assert.equal(text.citations.length, 2);
  assert.equal(text.citations[0].cited_text, text.text);
});

test("onResponse does not invent results when an unsearched answer has no links", () => {
  const body = { role: "assistant", content: [{ type: "text", text: "I answered from memory." }] };
  const ctx = {
    protocol: "anthropic",
    options: {},
    state: { dshSearch: { query: "latest Go release" } },
  };
  assert.equal(onResponse(body, ctx), undefined);
  assert.equal(body.content.length, 1);
  assert.equal(body.content[0].type, "text");
  assert.equal(ctx.state.dshSearch.recoveredLinks, undefined);
});

test("onResponse link recovery is limited to DSH helper replies and respects switches", () => {
  const makeBody = () => ({
    content: [{ type: "text", text: "Answer with https://example.com/source." }],
  });

  const plainBody = makeBody();
  assert.equal(onResponse(plainBody, { protocol: "anthropic", options: {}, state: {} }), undefined);
  assert.equal(plainBody.content.length, 1);

  const disabledBody = makeBody();
  assert.equal(onResponse(disabledBody, {
    protocol: "anthropic",
    options: { salvageLinkedAnswer: false },
    state: { dshSearch: { query: "q" } },
  }), undefined);
  assert.equal(disabledBody.content.length, 1);
});

test("onRequest then onResponse runs the guard -> recovery flow in one ctx", () => {
  const requestBody = dshSearchBody("a query likely to be answered from memory");
  const ctx = { protocol: "anthropic", options: {}, state: {} };
  onRequest(requestBody, ctx);
  assert.deepEqual(requestBody.tool_choice, { type: "tool", name: "web_search" });

  // Simulate a relay still ignoring the forced call and returning only text with links.
  const reply = {
    role: "assistant",
    content: [{ type: "text", text: "See [Example](https://example.com/reference)." }],
  };
  onResponse(reply, ctx);
  assert.equal(reply.content[0].type, "web_search_tool_result");
  assert.equal(reply.content[0].content[0].url, "https://example.com/reference");
  assert.equal(ctx.state.dshSearch.forcedTool, true);
  assert.equal(ctx.state.dshSearch.recoveredLinks, 1);
});
