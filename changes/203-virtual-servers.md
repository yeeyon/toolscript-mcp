- A virtual server is a named set of the servers of your config. Add it under `virtual`, then start a client entry with
  `--virtual <name>` or `TOOLSCRIPT_VIRTUAL=<name>`. Only those servers start, and the model sees no other.
  See [Virtual servers](docs/configuration.md#virtual-servers).
- Before you add `virtual` to a config, update each client entry that reads it: 1.1.6 and older do not start with that key.
