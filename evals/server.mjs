import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

createServer(async (req, res) => {
  const path = req.url === "/" ? "/1.html" : req.url;
  if (req.method !== "GET" || !/^\/(?:(?:[1-9]|10)\.html|events\.js)$/.test(path)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(new URL("./fixtures" + path, import.meta.url));
    res.writeHead(200, {
      "Content-Type": (path.endsWith(".js") ? "text/javascript" : "text/html") + "; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'",
    }).end(data);
  } catch {
    res.writeHead(404).end();
  }
}).listen(5173, "127.0.0.1");
