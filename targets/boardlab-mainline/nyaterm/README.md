# nyaterm mainline adapter

This process reads the existing nyaterm `/v1/ports`, `/v1/ports/<port>/console`, `/input`, and optional `/logs` APIs. Each shared port appears as a remote board with a read-only console view; input requires the BoardLab lease token. Reset, download mode and flashing are not advertised or supported.

The URL and optional bearer token are module settings. They stay in the process environment and are not included in board inventory or console events.
