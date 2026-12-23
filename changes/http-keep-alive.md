- A socket to an https server now stays open for 30 s of idle time (it was 4 s), so a call after a short pause opens no
  new TCP and TLS connection. A `Keep-Alive` header of the server still sets its own time, and `NODE_USE_ENV_PROXY`
  keeps the behaviour of before, as does an http server.
