<h1 align="center">🔍 Magpie DSH WebSearch</h1>

<p align="center">
  Fixes skipped web searches, missing search-result blocks, and blank citation snippets when DeepSeek Harness (DSH) connects through Magpie.
</p>

<p align="center">
  <a href="https://usemagpie.ai/"><img alt="Magpie Middleware" src="https://img.shields.io/badge/Magpie-Gateway_Middleware-111827?style=flat-square" /></a>
  <a href="https://github.com/deepseek-ai"><img alt="DeepSeek Harness" src="https://img.shields.io/badge/Agent-DeepSeek_Harness-0284C7?style=flat-square" /></a>
  <a href="https://nodejs.org/"><img alt="Node / Bun" src="https://img.shields.io/badge/Runtime-moejs%20%2F%20Bun-3776AB?style=flat-square" /></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-yellow?style=flat-square" /></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

> [!IMPORTANT]
> **This plugin resolves two web_search failure modes when DeepSeek Harness (DSH) connects through Magpie.**
> 
> DSH's web search parser (`dsh-web-search-deepseek`) requires text blocks to include matching Anthropic `citations[].cited_text` objects for each URL and discards the upstream provider's prose answer. Because Magpie's Anthropic layer does not attach `citations[]`, DSH renders bare links without snippets (`[title](url) — `). This middleware intercepts the response (`onResponse`), extracts the model's synthesised answer, and builds clean `url_citation` blocks so DSH displays rich, informative search snippets.
>
> A relay model may also ignore Magpie's `web_search` tool and answer from memory. The response then has no `web_search_tool_result` block and DSH fails with "DeepSeek returned no web_search_tool_result blocks". The middleware now injects a strict instruction and `tool_choice: web_search` in `onRequest` for DSH's single-query search helper call. If a relay still skips search but includes real `http(s)` links in its prose, `onResponse` wraps those links in a `web_search_tool_result` block and labels the excerpt as not search-confirmed. No source is fabricated when there are no links.

---

## Why It Is Needed

| Comparison | Stock Magpie + DSH | With magpie-dsh-websearch |
| --- | --- | --- |
| **Problem** | DSH web search shows only bare links with missing content snippets | Restores standard Anthropic citations and rich snippet text |
| **Skipped search** | Relay answers from memory; DSH fails with `no web_search_tool_result blocks` | `onRequest` forces the search tool and adds a guard instruction; real links can be recovered on the response side |
| **Method** | Manually re-prompting or clicking into links | Injects synthesised citations in the gateway `onResponse` hook (< 1 ms) |
| **Outcome** | Empty snippets: `[title](url) — ` | Full rich cards: `[title](url) — <answer & snippet>` |
| **Overhead** | None | Strict bounding guards (default 4KB), zero latency impact |
| **Configurability** | Inflexible | Customizable via Magpie GUI options or CLI |

---

## Installation

### Method 1: Magpie Desktop GUI (Recommended)

1. Open **Magpie Desktop**, go to **Plugins** in the sidebar.
2. Select **Discover → Unofficial Plugins · GitHub**.
3. Search for `magpie-dsh-websearch`, click **Add** and enable it.

### Method 2: Magpie CLI

```bash
magpie plugin add github:MDX-Tom/magpie-dsh-websearch
```

### Method 3: Local Development Folder

```bash
git clone https://github.com/MDX-Tom/magpie-dsh-websearch.git
magpie plugin add ./magpie-dsh-websearch
```

---

## Configuration Options

Configure options directly in Magpie UI under **Plugins → Installed → DSH WebSearch Citations → Options**:

```json
{
  "enabled": true,
  "maxCitedText": 4000,
  "maxDigest": 120,
  "maxCitations": 12,
  "forceSearchTool": true,
  "injectSearchInstruction": true,
  "salvageLinkedAnswer": true,
  "maxSalvagedLinks": 10
}
```

Or via CLI:

```bash
# Set primary source snippet length
magpie plugin options magpie-dsh-websearch '{"maxCitedText": 6000}'

# Set subsequent source digest length
magpie plugin options magpie-dsh-websearch '{"maxDigest": 150}'

# Disable temporarily
magpie plugin options magpie-dsh-websearch '{"enabled": false}'

# Reset to defaults
magpie plugin options magpie-dsh-websearch off
```

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | Master switch |
| `maxCitedText` | `number` | `4000` | Maximum answer text used for the primary citation |
| `maxDigest` | `number` | `120` | Digest length for subsequent citations |
| `maxCitations` | `number` | `12` | Maximum injected citations |
| `forceSearchTool` | `boolean` | `true` | Force `tool_choice: { type: "tool", name: "web_search" }` on DSH's auxiliary search request |
| `injectSearchInstruction` | `boolean` | `true` | Add a strict "must call web_search" system instruction to that request |
| `salvageLinkedAnswer` | `boolean` | `true` | If search was skipped but the answer contains real links, recover them as a clearly marked `web_search_tool_result` |
| `maxSalvagedLinks` | `number` | `10` | Maximum links recovered from an unsearched answer (also capped by `maxCitations`) |

The request-side rewrite only matches DSH's exact helper shape: one user message starting with `Perform a web search for the query: ` and the `web_search_20250305` tool. Normal chat and other Anthropic clients are not changed. If an upstream rejects forced tool choice, Magpie retries unforced; the guard instruction and response-side recovery still apply.

---

## License

[MIT](LICENSE)
