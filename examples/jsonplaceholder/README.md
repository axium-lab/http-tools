# JSONPlaceholder

A minimal MCP server written against `@axium-lab/http-tools` directly: three tools for [JSONPlaceholder](https://jsonplaceholder.typicode.com) and one that shows a credential injected from the environment.

| Tool | Call |
|---|---|
| `getPost` | `GET /posts/{id}` |
| `listPosts` | `GET /posts?userId=` |
| `createPost` | `POST /posts` with a JSON body |
| `getWithApiKey` | `GET` an echo URL with `X-Api-Key` from `DEMO_API_KEY` |

The key is not an argument. The model never sees it, and it is not stored on the tool. By default the echo URL is `https://httpbin.org/headers`, which returns the headers it received. Set `DEMO_ECHO_URL` to point it somewhere else.

## Run

From the repository root, install and build the core package once (the example resolves `@axium-lab/http-tools` to its published `dist/`):

```bash
bun install
bun run build
cd examples/jsonplaceholder
DEMO_API_KEY=local-demo bun run start
```

That process speaks MCP on stdin and stdout. Point any MCP client at it.

`JSONPLACEHOLDER_URL` overrides the API origin. Leave it unset to use `https://jsonplaceholder.typicode.com`.

## Check

`bun run verify` starts a local stub, connects a tiny MCP client over stdio, lists the four tools, calls `getPost` and `listPosts`, and checks that `getWithApiKey` sent `X-Api-Key: demo-key`. It does not use the network.

```bash
bun run verify
```
