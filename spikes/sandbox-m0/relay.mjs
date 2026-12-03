// TASK-283X variant B: the MCP "command" the agent starts inside the sandbox; it only relays stdio to the socket.
import net from "node:net";

const c = net.connect(process.argv[2]);
process.stdin.pipe(c);
c.pipe(process.stdout);
c.on("close", () => process.exit(0));
c.on("error", (e) => {
  console.error("relay:", e.message);
  process.exit(1);
});
