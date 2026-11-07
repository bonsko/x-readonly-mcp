#!/usr/bin/env node
// Read-only Twitter/X MCP server over emusks. No writes, no DMs, no posting:
// every tool here only GETs public content. Credentials are optional — with an
// auth_token you also get search/trends/home; without one it falls back to a
// guest token and serves profile + user-timeline reads.
import Emusks from "emusks";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

const PROTOCOL = "2024-11-05";
const AUTH_FILE = join(homedir(), ".config", "x-readonly-mcp", "auth.json");

// ---------- client ----------
let clientPromise = null;
function client() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const c = new Emusks();
      let token = process.env.X_AUTH_TOKEN?.trim();
      if (!token) {
        try {
          token = JSON.parse(readFileSync(AUTH_FILE, "utf8")).auth_token?.trim();
        } catch {}
      }
      if (token) await c.login(token);
      else await c.login({ type: "guest" });
      return c;
    })();
  }
  return clientPromise;
}

// ---------- shaping ----------
const clip = (s, n) => (typeof s === "string" && s.length > n ? s.slice(0, n) + "…" : s || "");

// Explore's JSON is a tree that X reshapes without notice; collect trend labels
// wherever they sit instead of hard-coding a path through it.
function trendNames(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => trendNames(n, out));
  else if (node && typeof node === "object") {
    if (node.itemContent?.__typename === "TimelineTrend" && node.itemContent.name)
      out.push(node.itemContent.name);
    else Object.values(node).forEach((n) => trendNames(n, out));
  }
  return out;
}

function fmtTweet(t) {
  const u = t.user?.username ?? t.in_reply_to_screen_name ?? "?";
  const st = t.stats || t.engagement || {};
  const heart = st.likes ?? st.favorite_count ?? 0;
  const rt = st.retweets ?? st.retweet_count ?? 0;
  const re = st.replies ?? st.reply_count ?? 0;
  const bits = [
    `@${u} · ${t.created_at || ""} · id=${t.id}`,
    `♥${heart} ↻${rt} 💬${re}`,
  ];
  if (t.in_reply_to_status_id) bits.push(`reply→${t.in_reply_to_screen_name}`);
  if (t.quoting) bits.push(`quoting @${t.quoting.user?.username || "?"}`);
  if (t.retweeting) bits.push(`RT @${t.retweeting.user?.username || "?"}`);
  if (t.lang) bits.push(t.lang);
  const links = (t.urls || []).map((x) => x.expanded_url || x.url).filter(Boolean).slice(0, 3);
  return [
    bits.join(" · "),
    clip(t.text, 600),
    links.length ? links.join(" ") : "",
    `https://x.com/${u}/status/${t.id}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const num = (v) => (typeof v === "number" ? v : (v?.count ?? v?.followers ?? "?"));

function fmtUser(u) {
  const st = u.stats || u.public_metrics || {};
  const followers = num(st.followers);
  const posts = st.posts ?? st.tweets ?? st.statuses ?? "?";
  return [
    `@${u.username} (${u.name}) · id=${u.id}`,
    followers !== "?" ? `followers ${followers} · following ${num(st.following)} · posts ${posts}` : "",
    u.verified ? "verified" : "",
    clip(u.description, 400),
    u.location ? `location: ${u.location}` : "",
    u.created_at ? `joined: ${u.created_at}` : "",
    `https://x.com/${u.username}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const TWEET_LIMIT = 50;

// ---------- tools ----------
const TOOLS = [
  {
    name: "search",
    description:
      "Search X. sort=top (relevance) or latest (chronological, best for news). Supports operators: from:, to:, since:, until:, filter:links, -filter:replies, lang:en, min_faves:N.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "search query, operators allowed" },
        sort: { type: "string", enum: ["top", "latest"], default: "latest" },
        count: { type: "integer", default: 20, minimum: 1, maximum: TWEET_LIMIT },
        cursor: { type: "string", description: "nextCursor from a previous call" },
      },
      required: ["query"],
    },
  },
  {
    name: "user",
    description: "Look up an X profile by @username or bare username.",
    inputSchema: {
      type: "object",
      properties: { username: { type: "string" } },
      required: ["username"],
    },
  },
  {
    name: "user_tweets",
    description:
      "Recent posts from one account. kind: tweets (default), replies, media, originals, reposts. Newest first.",
    inputSchema: {
      type: "object",
      properties: {
        username: { type: "string" },
        kind: {
          type: "string",
          enum: ["tweets", "replies", "media", "originals", "reposts"],
          default: "tweets",
        },
        count: { type: "integer", default: 20, minimum: 1, maximum: TWEET_LIMIT },
      },
      required: ["username"],
    },
  },
  {
    name: "tweet",
    description: "Fetch a single post by id, including its stats.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "thread",
    description: "Fetch a post together with its reply thread/conversation.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        count: { type: "integer", default: 20, minimum: 1, maximum: TWEET_LIMIT },
      },
      required: ["id"],
    },
  },
  {
    name: "trends",
    description: "Current trending topics for the account's region. Needs an authenticated token.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "home",
    description:
      "The authenticated account's own timeline (Following + For You). kind=latest is chronological. Needs an auth token.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["latest", "home"], default: "latest" },
        count: { type: "integer", default: 20, minimum: 1, maximum: TWEET_LIMIT },
      },
    },
  },
];

const norm = (s) => String(s || "").replace(/^@/, "").trim();

async function callTool(name, args = {}) {
  const c = await client();
  const count = Math.min(Number(args.count) || 20, TWEET_LIMIT);

  switch (name) {
    case "search": {
      const opts = { count };
      if (args.cursor) opts.cursor = args.cursor;
      const fn = args.sort === "top" ? c.search.tweets : c.search.latest;
      const { tweets, nextCursor } = await fn(args.query, opts);
      const body = (tweets || []).slice(0, count).map(fmtTweet).join("\n\n");
      return `${tweets?.length || 0} result(s)\n\n${body}${
        nextCursor ? `\n\nnextCursor: ${nextCursor}` : ""
      }`;
    }
    case "user": {
      const u = await c.users.getByUsername(norm(args.username));
      return fmtUser(u);
    }
    case "user_tweets": {
      const u = await c.users.getByUsername(norm(args.username));
      const kind = args.kind || "tweets";
      const map = {
        tweets: c.users.tweets,
        replies: c.users.replies,
        media: c.users.userMedia,
        originals: c.users.originals,
        reposts: c.users.reposts,
      };
      const { tweets } = await map[kind].call(c.users, u.id, { count });
      const shown = (tweets || []).slice(0, count);
      return `${kind} · @${u.username} · showing ${shown.length} of ${tweets?.length || 0} returned\n\n${shown
        .map(fmtTweet)
        .join("\n\n")}`;
    }
    case "tweet": {
      const t = await c.tweets.get(String(args.id).trim());
      return fmtTweet(t);
    }
    case "thread": {
      const r = await c.tweets.detail(String(args.id).trim(), { count });
      const tweets = r?.tweets || r?.replies || (Array.isArray(r) ? r : []);
      return `${tweets.length} post(s) in thread\n\n${tweets.slice(0, count).map(fmtTweet).join("\n\n")}`;
    }
    case "trends": {
      // Explore now returns a SegmentedTimelines tree; walk it rather than
      // depending on one path that X moves around.
      const names = [...new Set(trendNames(await c.trends.explore()))].slice(0, 40);
      return names.length ? names.map((n, i) => `${i + 1}. ${n}`).join("\n") : "no trends returned";
    }
    case "home": {
      const fn = args.kind === "home" ? c.timelines.home : c.timelines.homeLatest;
      const r = await fn({ count });
      const tweets = r?.tweets || (Array.isArray(r) ? r : []);
      return `${tweets.length} post(s)\n\n${tweets.slice(0, count).map(fmtTweet).join("\n\n")}`;
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function handleToolCall(params) {
  const { name, arguments: args } = params || {};
  try {
    const text = await callTool(name, args || {});
    return { content: [{ type: "text", text: text || "(empty)" }] };
  } catch (err) {
    const status = err?.status ? `HTTP ${err.status}: ` : "";
    const hint =
      err?.status === 404
        ? "\n(404 from X usually means this call needs an authenticated token — search/trends/home are not available to guests.)"
        : err?.status === 429
          ? "\n(rate limited — wait for the window to reset.)"
          : "";
    return {
      isError: true,
      content: [{ type: "text", text: `${status}${err?.message || String(err)}${hint}` }],
    };
  }
}

// ---------- stdio JSON-RPC ----------
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const raw = line.trim();
  if (!raw) return;
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  const { id, method, params } = req;
  try {
    if (method === "initialize") {
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "x-readonly", version: "1.0.0" },
        },
      });
    }
    if (method === "notifications/initialized" || method === "initialized") return;
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    if (method === "tools/call") return send({ jsonrpc: "2.0", id, result: await handleToolCall(params) });
    return send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    });
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message || err) } });
  }
});
rl.on("close", () => process.exit(0));
