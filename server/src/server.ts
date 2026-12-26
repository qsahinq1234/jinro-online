// Standalone server for 人狼の村オンライン.
// Serves the built client from ./public and dispatches POST /actions
// { action, args } to the game actions. No runtime dependencies beyond
// Node itself (zod is bundled in at build time).
//
// Env: PORT (default 3000), DATA_FILE (optional JSON persistence path).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Actions, type Ctx } from "./actions";
import { db } from "./db";

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = join(process.cwd(), "public");

const ctx: Ctx = {
  db: () => db,
  invalidateQueries: () => {},
  viewer: null,
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }

  if (url.pathname === "/actions") {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1_000_000) {
        res.writeHead(413).end();
        return;
      }
    }
    try {
      const { action, args } = JSON.parse(body) as { action: string; args: unknown };
      const def = (Actions as Record<string, {
        request: { parse: (v: unknown) => unknown };
        handler: (ctx: Ctx, args: never) => Promise<unknown>;
      }>)[action];
      if (!def) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown action" }));
        return;
      }
      const parsed = def.request.parse(args);
      const result = await def.handler(ctx, parsed as never);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      console.error("[actions]", e);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad request" }));
    }
    return;
  }

  // Static files (SPA fallback to index.html).
  const rel = url.pathname === "/" ? "index.html" : normalize(url.pathname).replace(/^\/+/, "");
  const filePath = join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] || "application/octet-stream",
      "cache-control": rel === "index.html" ? "no-cache" : "public, max-age=3600",
    });
    res.end(data);
  } catch {
    try {
      const data = await readFile(join(PUBLIC_DIR, "index.html"));
      res.writeHead(200, { "content-type": MIME[".html"]!, "cache-control": "no-cache" });
      res.end(data);
    } catch {
      res.writeHead(404).end("not found");
    }
  }
});

server.listen(PORT, () => {
  console.log(`人狼の村オンライン standalone listening on http://localhost:${PORT}`);
});
