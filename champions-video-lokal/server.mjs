import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.dirname(fileURLToPath(import.meta.url));
const types = { ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".mjs":"text/javascript; charset=utf-8", ".json":"application/json; charset=utf-8", ".jsonl":"application/x-ndjson; charset=utf-8", ".md":"text/markdown; charset=utf-8" };
http.createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  const file = path.resolve(root, "." + pathname);
  const index = path.join(root, "index.html");
  if (pathname !== "/" && !file.startsWith(root + path.sep)) { response.writeHead(403); response.end("Forbidden"); return; }
  fs.readFile(pathname === "/" ? index : file, (error, data) => {
    if (error) { response.writeHead(404); response.end("Not found"); return; }
    response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff" });
    response.end(data);
  });
}).listen(8765, "127.0.0.1", () => console.log("Champions Video Lokal körs på http://127.0.0.1:8765"));
