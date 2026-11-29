const http = require("node:http");

const PORT = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ status: "ok", service: "nina-bot" }));
  }

  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end("Nina Bot deployment test is online.\n");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Nina Bot test server listening on port ${PORT}`);
});
