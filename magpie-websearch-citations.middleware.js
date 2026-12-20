/**
 * magpie-dsh-websearch / magpie-websearch-citations.middleware.js
 *
 * Magpie Gateway Middleware
 * -------------------------
 * Bridges Magpie's hosted web_search response with DeepSeek Harness (DSH).
 *
 * Problem 1:
 * DeepSeek Harness (dsh-web-search-deepseek) requires citations on Anthropic text
 * blocks (`citations[].cited_text`) matching the search result URL to display snippets.
 * Magpie returns `{ type: "web_search_tool_result", content: [...] }` followed by
 * a `{ type: "text", text: "..." }` block without citations[], causing DSH to render
 * bare link titles with empty snippets.
 *
 * Problem 2:
 * For a relay model that does not run hosted search itself, Magpie exposes its own
 * `web_search` as an ordinary function tool. The model may ignore it and answer from
 * memory. DSH then receives no `web_search_tool_result` block and fails the whole
 * search call with "DeepSeek returned no web_search_tool_result blocks".
 *
 * Solution:
 * 1. onRequest recognizes DSH's single-query search helper call, asks the model not
 *    to skip the tool, and forces `tool_choice` to `web_search`. Magpie still runs
 *    its own search round, and a provider that rejects forced tool choice can fall
 *    back to the instruction alone.
 * 2. onResponse synthesizes valid Anthropic `url_citation` blocks from the model's
 *    answer, restoring `- [title](url) — <answer snippet>`.
 * 3. If a relay still answers without searching but included real http(s) links in
 *    its prose, onResponse wraps those links in a `web_search_tool_result` block so
 *    DSH can read the answer instead of throwing. The snippet is explicitly marked
 *    as recovered (not search-verified); nothing is fabricated when there are no links.
 *
 * Runs inside Magpie's gateway moejs runtime (no fetch, no Node APIs, never throws).
 */

const DEFAULT_MAX_CITED_TEXT = 4000;
const DEFAULT_MAX_DIGEST = 120;
const DEFAULT_MAX_CITATIONS = 12;
const DEFAULT_MAX_SALVAGED_LINKS = 10;
const DSH_SEARCH_PREFIX = "Perform a web search for the query: ";
const DEFAULT_SEARCH_INSTRUCTION =
  "You are executing a web search for another agent. You MUST call the web_search tool before answering. " +
  "Do not answer from memory, do not claim that you cannot search, and do not skip the tool call. " +
  "After the tool returns, answer only from its results and cite the URLs you used.";
const SALVAGE_SNIPPET_PREFIX = "[search not confirmed; link recovered from the model's unsearched answer] ";

function positiveInt(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function readOptions(ctx) {
  const raw = (ctx && ctx.options && typeof ctx.options === "object") ? ctx.options : {};
  return {
    enabled: raw.enabled !== false,
    maxCitedText: positiveInt(raw.maxCitedText, DEFAULT_MAX_CITED_TEXT),
    maxDigest: positiveInt(raw.maxDigest, DEFAULT_MAX_DIGEST),
    maxCitations: positiveInt(raw.maxCitations, DEFAULT_MAX_CITATIONS),
    maxSalvagedLinks: positiveInt(raw.maxSalvagedLinks, DEFAULT_MAX_SALVAGED_LINKS),
    forceSearchTool: raw.forceSearchTool !== false,
    injectSearchInstruction: raw.injectSearchInstruction !== false,
    salvageLinkedAnswer: raw.salvageLinkedAnswer !== false,
    searchInstruction: typeof raw.searchInstruction === "string" && raw.searchInstruction.trim().length > 0
      ? raw.searchInstruction.trim()
      : DEFAULT_SEARCH_INSTRUCTION,
  };
}

function isAnthropic(ctx) {
  return !(ctx && typeof ctx.protocol === "string" && ctx.protocol.length > 0 && ctx.protocol !== "anthropic");
}

function dshSearchQueryOf(body, ctx) {
  if (!isAnthropic(ctx) || !body || typeof body !== "object") return null;
  if (!Array.isArray(body.messages) || body.messages.length !== 1) return null;
  const message = body.messages[0];
  if (!message || message.role !== "user") return null;
  let text = "";
  if (typeof message.content === "string") {
    text = message.content;
  } else if (Array.isArray(message.content) && message.content.length === 1) {
    const only = message.content[0];
    if (!only || only.type !== "text" || typeof only.text !== "string") return null;
    text = only.text;
  } else {
    return null;
  }
  if (!text.startsWith(DSH_SEARCH_PREFIX)) return null;
  if (!Array.isArray(body.tools)) return null;
  const hasSearchTool = body.tools.some((tool) =>
    tool && tool.type === "web_search_20250305" && tool.name === "web_search");
  if (!hasSearchTool) return null;
  return text.slice(DSH_SEARCH_PREFIX.length).trim();
}

function stateOf(ctx) {
  if (!ctx || typeof ctx !== "object") return null;
  if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
  return ctx.state;
}

function withSearchInstruction(system, instruction) {
  if (system === undefined || system === null || system === "") return instruction;
  if (typeof system === "string") {
    return system.includes(instruction) ? system : system + "\n\n" + instruction;
  }
  if (Array.isArray(system)) {
    const already = system.some((block) =>
      block && block.type === "text" && typeof block.text === "string" && block.text.includes(instruction));
    return already ? system : system.concat([{ type: "text", text: instruction }]);
  }
  return system;
}

/**
 * onRequest hook: stop DSH's auxiliary search turn from being answered without
 * calling Magpie's web_search tool. Only DSH's exact one-message helper shape is
 * touched, so normal chat turns and other Anthropic clients keep their settings.
 */
export function onRequest(body, ctx) {
  try {
    if (!body || typeof body !== "object") return;
    const options = readOptions(ctx);
    if (!options.enabled) return;
    const query = dshSearchQueryOf(body, ctx);
    if (query === null) return;

    const state = stateOf(ctx);
    if (state) {
      state.dshSearch = {
        query,
        forcedTool: false,
        injectedInstruction: false,
      };
    }

    let touched = false;
    const choice = body.tool_choice;
    const choiceIsOpen = choice === undefined || choice === null
      || (typeof choice === "object" && choice.type === "auto");
    if (options.forceSearchTool && choiceIsOpen) {
      body.tool_choice = { type: "tool", name: "web_search" };
      if (state && state.dshSearch) state.dshSearch.forcedTool = true;
      touched = true;
    }
    if (options.injectSearchInstruction) {
      const nextSystem = withSearchInstruction(body.system, options.searchInstruction);
      if (nextSystem !== body.system) {
        body.system = nextSystem;
        if (state && state.dshSearch) state.dshSearch.injectedInstruction = true;
        touched = true;
      }
    }
    return touched ? body : undefined;
  } catch {
    return;
  }
}

/**
 * Extract concatenated text from text blocks in Anthropic response content.
 */
function answerTextOf(content) {
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join("\n\n").trim();
}

/**
 * Extract all search result items from web_search_tool_result blocks.
 */
function searchResultsOf(content) {
  const items = [];
  for (const block of content) {
    if (!block || block.type !== "web_search_tool_result") continue;
    const list = Array.isArray(block.content) ? block.content : [];
    for (const item of list) {
      if (item && typeof item.url === "string" && item.url.length > 0) {
        items.push(item);
      }
    }
  }
  return items;
}

function hasResultBlock(content) {
  return content.some((block) => block && block.type === "web_search_tool_result");
}

function cleanUrl(raw) {
  let url = String(raw || "").trim();
  // Sentence punctuation and markdown wrappers are not part of the URL.
  while (url.length > 0 && /[.,;:!?，。；：！？、'"”’\]}>]/.test(url.charAt(url.length - 1))) {
    url = url.slice(0, -1);
  }
  // Keep balanced parentheses, which are legal in URLs such as Wikipedia's.
  while (url.endsWith(")")) {
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (closes <= opens) break;
    url = url.slice(0, -1);
  }
  if (!/^https?:\/\/[^\s/]+/i.test(url) || url.length > 2048) return "";
  return url;
}

function readableTitle(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().replace(/^[*_`]+|[*_`]+$/g, "").slice(0, 160);
}

function excerptAround(text, url) {
  const at = text.indexOf(url);
  if (at < 0) return "";
  const start = Math.max(0, at - 120);
  const end = Math.min(text.length, at + url.length + 120);
  const excerpt = text.slice(start, end).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + excerpt + (end < text.length ? "…" : "");
}

/**
 * Best-effort recovery for an upstream answer that skipped search but contains
 * http(s) URLs. Only real links present in the answer are used; no URL is invented.
 */
function recoverLinkedSources(content, limit) {
  const found = [];
  const seen = {};
  const add = (rawUrl, title, text) => {
    if (found.length >= limit) return;
    const url = cleanUrl(rawUrl);
    if (!url || seen[url]) return;
    seen[url] = true;
    const item = {
      type: "web_search_result",
      url,
      snippet: SALVAGE_SNIPPET_PREFIX + (excerptAround(text, url) || "link came from the upstream answer"),
    };
    const cleanTitle = readableTitle(title);
    if (cleanTitle) item.title = cleanTitle;
    found.push(item);
  };

  for (const block of content) {
    if (!block || block.type !== "text" || typeof block.text !== "string" || block.text.length === 0) continue;
    const text = block.text;
    // Prefer Markdown link text as the title.
    const markdown = /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]+)\)/g;
    let mark;
    while ((mark = markdown.exec(text)) !== null && found.length < limit) {
      add(mark[2], mark[1], text);
    }
    // Catch bare URLs (and Markdown forms the simple pattern above did not match).
    const bare = /https?:\/\/[^\s<>"'`]+/gi;
    let plain;
    while ((plain = bare.exec(text)) !== null && found.length < limit) {
      add(plain[0], "", text);
    }
  }
  return found;
}

/**
 * onResponse hook: modifies the Anthropic response before sending back to agent.
 */
export function onResponse(body, ctx) {
  try {
    if (!body || typeof body !== "object") return;

    const options = readOptions(ctx);
    if (!options.enabled) return;

    // Only process Anthropic protocol responses
    if (!isAnthropic(ctx)) return;

    const content = body.content;
    if (!Array.isArray(content) || content.length === 0) return;

    let recovered = false;
    const state = ctx && ctx.state && typeof ctx.state === "object" ? ctx.state : null;
    if (options.salvageLinkedAnswer && state && state.dshSearch && !hasResultBlock(content)) {
      const linked = recoverLinkedSources(content, Math.min(options.maxSalvagedLinks, options.maxCitations));
      if (linked.length > 0) {
        // DSH only needs a web_search_tool_result block with web_search_result items;
        // the tool_use_id is informational and never inspected by its mapper.
        content.unshift({
          type: "web_search_tool_result",
          tool_use_id: "srvtoolu_magpie_dsh_salvage",
          content: linked,
        });
        state.dshSearch.recoveredLinks = linked.length;
        recovered = true;
      }
    }

    const results = searchResultsOf(content);
    if (results.length === 0) return recovered ? body : undefined;

    const answer = answerTextOf(content);
    if (answer.length === 0) return recovered ? body : undefined;

    const cited = answer.length > options.maxCitedText ? answer.slice(0, options.maxCitedText) + "…" : answer;
    const digest = cited.length > options.maxDigest ? cited.slice(0, options.maxDigest).replace(/\s+/g, " ") + "…" : cited;

    const citations = results.slice(0, options.maxCitations).map((item, index) => ({
      type: "url_citation",
      url: item.url,
      ...(typeof item.title === "string" && item.title.length > 0 ? { title: item.title } : {}),
      cited_text: index === 0 ? cited : digest,
    }));

    let touched = false;
    for (const block of content) {
      if (block && block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        block.citations = citations;
        touched = true;
      }
    }

    if (!touched) return;
    return body;
  } catch (err) {
    // In moejs runtime, middleware must never throw
    return;
  }
}
