import http from "node:http";
import crypto from "node:crypto";

const PORT = 8420;
const HOST = process.argv[2] || "0.0.0.0";
const DURATION_MS = Number(process.argv[3] || 30000);

const hits = [];

const server = http.createServer((req, res) => {
  const rec = { kind: "http", method: req.method, url: req.url, remote: req.socket.remoteAddress, ts: new Date().toISOString() };
  hits.push(rec);
  console.log(JSON.stringify(rec));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, server: "mcs-probe", ts: rec.ts }));
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const rec = { kind: "ws_connect", url: req.url, remote: req.socket.remoteAddress, ts: new Date().toISOString() };
  hits.push(rec);
  console.log(JSON.stringify(rec));

  socket.on("data", (buf) => {
    const recMsg = { kind: "ws_message", bytes: buf.length, remote: req.socket.remoteAddress, ts: new Date().toISOString() };
    hits.push(recMsg);
    console.log(JSON.stringify(recMsg));
    const reply = Buffer.from(JSON.stringify({ type: "PROBE_PONG", ts: recMsg.ts }));
    const frame = Buffer.alloc(2 + reply.length);
    frame[0] = 0x81;
    frame[1] = reply.length;
    reply.copy(frame, 2);
    socket.write(frame);
  });
});

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ kind: "listening", host: HOST, port: PORT }));
});

setTimeout(() => {
  console.log(JSON.stringify({ kind: "summary", totalHits: hits.length }));
  server.close(() => process.exit(0));
}, DURATION_MS);
