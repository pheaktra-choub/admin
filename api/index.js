"use strict";

const { createAdminServer } = require("../backend/server");

let cachedHandler = null;

module.exports = function vercelAdminHandler(req, res) {
  if (!cachedHandler) {
    cachedHandler = createAdminServer().requestHandler;
  }
  return cachedHandler(req, res);
};
