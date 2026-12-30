# Boardctrl mainline adapter

This process exposes a boardctrld host through BoardLab's generic external-board and console-backend IPC contracts. It translates board inventory, leases, reset and fastboot mode requests, console log history, and lease-gated console input. The adapter keeps boardctrl tokens inside the module process and passes only the current opaque gate token required by the IPC contract.

Configure `url` as `http://127.0.0.1:8765` when a local tunnel already exists, or as `boardctrld+ssh://root@host:8765` to let the module create an SSH local forward to the host's loopback listener. `sshKey` is an optional private-key path; otherwise SSH uses the module process account's configured keys. Set `token` only when boardctrld requires bearer authentication.

The remote host must have a DUT record with a serial-mux console alias. Queueing is reported as a conflict because boardctrld currently offers exclusive leases but no queue. Fastboot status and entering download mode are supported. Arbitrary fastboot subcommands and image staging are not exposed by boardctrld's current HTTP command set.
