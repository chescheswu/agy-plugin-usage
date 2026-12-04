# Antigravity Usage Plugin (`agy-plugin-usage`)

A local-first **Token Consumption & Estimated Usage Limit** dashboard plugin for **Google Antigravity (AGY)**, built as a self-contained MCP App.

[简体中文](#简体中文说明)

## Features

- **Estimated Usage Limit (4 Rolling Rings)**: Tracks **Gemini · 5h**, **Gemini · Weekly**, **Claude & GPT · 5h**, and **Claude & GPT · Weekly** using a compute-equivalent USD rolling window. Automatically seeds initial limits from historical usage peaks, and lets you edit limits directly or enter a native remaining `%` to solve the budget limit in one click.
- **5 KPI Summary Cards**: Total Tokens (with Gemini vs. Claude/GPT split), **Est. API Value ($)** + cache savings, Input Tokens (Uncached / Cached / Cache Hit %), Output Tokens (Thinking / Response), and LLM Calls & Avg Latency.
- **Interactive Trend & Model Breakdown**: Hourly (`5h`, `Today`) and Daily (`7d`, `30d`, `All`) stacked bar chart with hover tooltips and series toggles, alongside models grouped by quota pool.
- **By Project & By Conversation Drill-Down**: Reads Antigravity project metadata to aggregate usage **By Project** (click any row to filter conversations), rolls up subagent conversations into their parent, and lazily loads per-turn model calls on expand.
- **Full Light & Dark Theme Adaptation**: Syncs with Antigravity host theme variables (`applyDocumentTheme`, `applyHostStyleVariables`, `applyHostFonts`) and adapts `assets/logo.svg` via `prefers-color-scheme`.

## Requirements

- **Google Antigravity** (2.0 / Desktop App with MCP Apps & `global` sidebar entrypoint support)
- **Node.js >= 22.5.0** (uses built-in `node:sqlite`; no native addons or runtime `npm install` needed)

## Quick Install

Clone directly into your Antigravity plugins directory — `dist/server.mjs` and `dist/app.html` are pre-bundled so no `npm install` is required:

```bash
git clone https://github.com/chescheswu/agy-plugin-usage.git ~/.gemini/config/plugins/token-usage
```

Antigravity automatically discovers the plugin and adds **Usage** under **Plugins** in the left sidebar.

## Privacy & Data Scope

- **100% local, read-only**: Only reads local Antigravity SQLite databases (`~/.gemini/antigravity/conversations/*.db`, `conversation_summaries.db`) and project manifests (`~/.gemini/config/projects/*.json`).
- **Zero telemetry**: Makes no external network requests; `dist/app.html` runs inside Antigravity's strict `default-src 'none'` CSP iframe.

## Development & Verification

```bash
npm install
npm run build   # builds dist/app.html and dist/server.mjs
npm run verify  # runs data, quota/pricing, and MCP stdio smoke tests
```

---

## 简体中文说明

Google Antigravity（AGY）本地 **Token 消耗与配额估算**插件，基于 MCP App 构建，开箱即用（无需运行 `npm install`）。

### 核心功能
- **Estimated Usage Limit 四圆环**：覆盖 **Gemini · 5h / Weekly** 与 **Claude & GPT · 5h / Weekly** 四个滚动窗口，按等效算力价值（`$`）自动估算剩余比例，支持点击圆环修改上限或输入原生剩余 `%` 一键反推。
- **等效 API 价值（`$`）与缓存节省**：按公开 API 参考价估算总消耗与缓存节省金额。
- **多维分析**：支持 `5h / Today / 7d / 30d / All` 堆叠趋势图、分额度池模型分布、**By Project** 项目汇总联动筛选，以及 **By Conversation**（自动汇总 Subagent，点击展开逐轮调用明细）。
- **深浅色自适应**：完整适配 Antigravity 浅色与深色主题及图标。

### 安装方式
```bash
git clone https://github.com/chescheswu/agy-plugin-usage.git ~/.gemini/config/plugins/token-usage
```
克隆后 Antigravity 会自动在左侧栏 **Plugins** 下发现 **Usage** 入口。
