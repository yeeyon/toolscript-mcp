- When a reply of a stdio server is over 10 MiB, the call now says that the reply was too large. The next call
  connects again. A shared server still says only `Connection closed`.
