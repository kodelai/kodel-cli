// TASK-283X: a CONNECT proxy with a host allow-list read from a control file on every connection
// (so the list can change between steps of one agent session). Logs one line per decision.
//   node proxy.mjs <P> <port> <control-file> <log-file>
import fs from "node:fs";
import http from "node:http";
import net from "node:net";

const [, , P, port, control, logFile] = process.argv;
if (!/^\/private\/tmp\/sandbox-m0\.[A-Za-z0-9]{8}/.test(fs.realpathSync(P ?? "")))
  throw new Error("not a spike folder");
const log = (l) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${l}\n`);
const allowed = (host) =>
  fs
    .readFileSync(control, "utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(host);
const server = http.createServer((req, res) => {
  log(`DENY plain-http ${req.headers.host}`);
  res.writeHead(403).end("plain http not proxied");
});
server.on("connect", (req, socket, head) => {
  const [host, p] = req.url.split(":");
  if (!allowed(host)) {
    log(`DENY CONNECT ${host}:${p}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  log(`ALLOW CONNECT ${host}:${p}`);
  const up = net.connect(Number(p), host, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
});
server.listen(Number(port), "127.0.0.1", () => log(`listening ${port}`));
