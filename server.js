"use strict";

const { createAdminServer } = require("./backend/server");

const { server, config, ready } = createAdminServer();

server.listen(config.port, config.host, () => {
  const hostDisplay = config.host === "0.0.0.0" ? "localhost" : config.host;
  console.log(`Laormen BW Admin Backend listening at http://${hostDisplay}:${config.port}`);
});

ready
  .then(() => {
    console.log("- Database: External PostgreSQL connected");
  })
  .catch((err) => {
    console.error(`[${new Date().toISOString()}] Failed to initialize external PostgreSQL database:`, err.message || err);
  });
