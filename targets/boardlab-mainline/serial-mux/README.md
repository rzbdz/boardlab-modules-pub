# serial-mux mainline adapter

This process exposes already-running local serial-mux daemons through BoardLab's generic console-backend IPC contract. It does not start or stop hardware daemons; those remain managed by the existing serial-mux module and host tools. The `home` setting selects the directory containing `run/*.json` records and `sock/*.sock` sockets, and defaults to `~/.serial-mux`.

Console input and gates use the serial-mux wire protocol. The boardd bridge supplies an opaque lease gate token for each interactive session; the adapter forwards it only to the selected serial-mux daemon.
