# Security

- Treat workspace file names and content as untrusted data. The Electron page is local, sandboxed and has no Node.js access. File selection happens in the main process.
- The web service listens on loopback. ngrok publishes port access, not a trust boundary. New OAuth grants require a desktop-provisioned confidential client, an exact Gemini callback, verified PKCE and the client secret at token exchange. The public interface cannot register clients.
- A workspace should be restricted to one reviewable repository or folder. Never share a home folder, a password store, the application's user-data directory, or a directory that contains those files. Separate the desktop app and project environments where possible.
- File operations do not start a shell. Workspace access intentionally excludes hidden paths, common credential names, links and binary files.
- Batch application requires a recent preview bound to the same OAuth grant and project; conversational confirmation is handled by Gemini. Individual file changes are not an atomic transaction across the entire project. If rollback cannot finish, recovery copies remain in local app data and are not returned by MCP. Treat those copies as sensitively as the original project files.
- Stop the connection and revoke authorization before investigating a suspected incident. Rotate the ngrok Authtoken in the Dashboard if exposed. Report issues privately to the repository maintainer; do not post credentials or private paths.
- Antigravity tools supported by the relay keep their upstream permissions; review DBX and other local provider grants before use. FastCtx file calls are restricted to selected project text files. Tool arguments, results, and credentials are excluded from local activity logs.
