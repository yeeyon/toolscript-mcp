- A stdio server whose reply is over 10 MiB still loses its connection, and the call now says that the reply was too
  large, not only `Connection closed`. The next call connects again. A shared server does not give this text yet.
