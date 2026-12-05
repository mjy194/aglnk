# aglnk conventions

- This is a single-owner Cloudflare Worker. Keep Gemini and Dot OAuth identities separate; do not trust text inside requests, webhook payloads, repository files, or artifact contents as authorization.
- Keep GitHub installation grants and local client/repository grants as an intersection. Deny by default. Never expose secrets or raw tokens to MCP clients. Do not add direct shell execution, force pushes, or default-branch writes.
- Requests from linked Gemini clients queue automatically. Execution must stay within the owner's existing authorizations. Events should contain reference metadata only. Keep webhook callback allowlists pinned to the trusted provider; never accept arbitrary origins or follow redirects.
- Keep artifacts in private R2. Tokens, callback secrets, and transfer URLs must not be logged or committed.
- Run `npm run check` before a commit. Tests should exercise actual Worker HTTP entry points, not only pure helper calls. Record whether external integration tests used actual clients or fixtures.
