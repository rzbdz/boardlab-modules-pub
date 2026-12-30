# nyaterm mainline adapter

This process reads the existing nyaterm `/v1/ports`, `/v1/ports/<port>/console`, `/input`, and optional `/logs` APIs. Only ports the bridge shares appear as remote boards with a read-only console view; input requires the BoardLab lease token. Reset, download mode and flashing are not advertised or supported.

A port closed in nyaterm (`shared: false`) is not listed as a board. A shared port that is unplugged stays listed offline until it comes back. `POST /boards/remove` closes the port through `PUT /v1/ports/<port>/share`; an older bridge without that route keeps a local ignore record in `nyaterm-state.json` under the module data directory until the port is shared again.

The URL and optional bearer token are module settings. They stay in the process environment and are not included in board inventory or console events.
