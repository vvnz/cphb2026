// Local test server: serves the repo folder and routes /api/bring to the
// real handler in api/bring.mjs (using the in-memory store, since no store
// env vars are set locally). Nothing here is deployed.
//
//   node test/bring-dev-server.mjs          -> http://localhost:4173/test/bring-demo.html
//
// Test-only switches (used by the browser test):
//   POST /__test/down {"down":true|false}   make /api/bring unreachable
//   POST /__test/reset                      empty the list

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.md': 'text/plain; charset=utf-8' };

export async function startServer(port = 4173) {
  const { default: api } = await import(pathToFileURL(join(ROOT, 'api/bring.mjs')).href);
  let down = false;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (url.pathname === '/__test/down') { down = JSON.parse(body.toString() || '{}').down !== false; res.end('ok'); return; }
      if (url.pathname === '/__test/reset') { delete globalThis.__bringLocalStore; res.end('ok'); return; }

      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

      if (url.pathname === '/api/bring') {
        if (down) { req.socket.destroy(); return; }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
        headers.set('x-real-ip', req.socket.remoteAddress || 'local');
        const hasBody = !['GET', 'HEAD'].includes(req.method);
        const out = await api.fetch(new Request(url, { method: req.method, headers, body: hasBody ? body : undefined }));
        res.writeHead(out.status, Object.fromEntries(out.headers));
        res.end(Buffer.from(await out.arrayBuffer()));
        return;
      }

      const rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      if (rel.includes('..')) { res.writeHead(400); res.end(); return; }
      const data = await readFile(join(ROOT, rel));
      res.writeHead(200, { 'Content-Type': TYPES[extname(rel)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    } catch (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500);
      res.end(err.code === 'ENOENT' ? 'not found' : String(err));
    }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { server, port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { port } = await startServer(Number(process.env.PORT) || 4173);
  console.log(`bring list test page: http://localhost:${port}/test/bring-demo.html  (ctrl-c to stop)`);
}
