- **Idle memory.** Set [`TOOLSCRIPT_STATELESS_SERVERS`](docs/sharing.md#idle-shutdown-for-stateless-servers) to the exact keys of safe, stateless stdio servers.
  After ten idle minutes, only eligible children stop. Search keeps their tool lists visible. The next call restarts just the server it needs.
