# Security

- Treat workspace file names and content as untrusted data. The Electron page is local, sandboxed and has no Node.js access. File selection happens in the main process.
- The web service listens on loopback. ngrok publishes port access, not a trust boundary; HTTPS MCP operations require OAuth and a local pairing secret.
- A workspace should be restricted to one reviewable repository or folder. Never share a home folder, a password store, the application's user-data directory, or a directory that contains those files. Separate the desktop app and project environments where possible.
- File operations do not start a shell. Workspace access intentionally excludes hidden paths, common credential names, links and binary files.
- Stop the connection and revoke authorization before investigating a suspected incident. Rotate the ngrok Authtoken in the Dashboard if exposed. Report issues privately to the repository maintainer; do not post credentials, pairing codes or private paths.
