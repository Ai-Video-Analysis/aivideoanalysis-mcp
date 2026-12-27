# aivideoanalysis-mcp

MCP server for the [AI Video Analysis](https://aivideoanalysis.com/?ref=mcp) pose estimation API. It gives MCP clients such as Cursor, Claude Desktop, and Claude Code three tools that return 2D COCO-17 human keypoints and bounding boxes from an image or a short video clip.

- `pose_from_image`: `POST https://api.aivideoanalysis.com/v1/pose/image`
- `pose_from_video`: `POST https://api.aivideoanalysis.com/v1/pose/video`
- `account_balance`: `GET https://api.aivideoanalysis.com/v1/account/balance`

Runs locally over stdio. MIT licensed.

## Get an API key

Buy a prepaid credit pack ($10, $25, or $100) at [aivideoanalysis.com/?ref=mcp](https://aivideoanalysis.com/?ref=mcp). After checkout, your `aiva_live_...` API key is shown once on the confirmation page. Put it in the MCP server environment as `AIVA_API_KEY`.

## Pricing

| Endpoint | Price |
| --- | --- |
| `POST /v1/pose/image` | $0.01 per image |
| `POST /v1/pose/video` | $0.03 per second, rounded up to whole seconds (minimum 1 s = $0.03, maximum 30 s = $0.90) |
| `GET /v1/account/balance` | Free |

Credits are prepaid. If inference fails, the charge is refunded.

## Limits

| | Image | Video |
| --- | --- | --- |
| Formats | JPEG, PNG, WebP | MP4, MOV, WebM |
| Max size | 5 MB | 25 MB |
| Max dimensions | 4096x4096 px | 4096x4096 px |
| Max duration | n/a | 30 seconds |
| Sampling | n/a | `fps` 0.5 to 10 (default 2), at most 60 sampled frames per clip |

The API accepts raw uploaded bytes only and never fetches external URLs. When you pass `image_url` or `video_url`, this MCP server downloads the public `https://` URL itself (rejecting private, loopback, and non-HTTPS hosts, and enforcing the size limits while downloading) and forwards the bytes to the API.

## Tools

### `pose_from_image`

| Input | Type | Description |
| --- | --- | --- |
| `image_path` | string | Path to a local JPEG, PNG, or WebP image. |
| `image_url` | string | Public `https://` URL of a JPEG, PNG, or WebP image. |

Provide exactly one of `image_path` or `image_url`.

Returns JSON with `model` (`rtmpose-coco17`), `width`, `height`, `people[]` (`id`, `bbox` as `[x1, y1, x2, y2]`, `score`, `keypoints[]` with `name`, `x`, `y`, `confidence`), `processing_ms`, `cost_usd`, and `request_id`.

### `pose_from_video`

| Input | Type | Description |
| --- | --- | --- |
| `video_path` | string | Path to a local MP4, MOV, or WebM video. |
| `video_url` | string | Public `https://` URL of an MP4, MOV, or WebM video. |
| `fps` | number | Optional sampling rate, 0.5 to 10 (API default 2). Sent as the `fps` query parameter. |
| `max_frames` | integer | Optional, 1 to 60. Trims the `frames` list in the tool result on this server only. The API has no `max_frames` parameter; it always samples at most 60 frames. Trimming does not change `frames_processed` or `cost_usd`. |

Provide exactly one of `video_path` or `video_url`.

Returns JSON with `model`, `duration_sec`, `billed_sec`, `fps_sampled`, `frames_processed`, `width`, `height`, `frames[]` (`frame_index`, `timestamp_sec`, `people[]`), `processing_ms`, `cost_usd`, and `request_id`.

### `account_balance`

No inputs. Returns `account_id`, `key_prefix`, `balance_micro_usd`, `balance_usd`, and `status`.

API errors are returned as tool errors (`isError: true`) containing the HTTP status and the API's JSON error body, for example `401 unauthorized`, `402 insufficient_credits`, `413 payload_too_large`, `415 unsupported_media_type`, or `429 rate_limited`.

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `AIVA_API_KEY` | Yes | Your AI Video Analysis API key, sent as `Authorization: Bearer <key>`. |
| `AIVA_API_BASE_URL` | No | Override the API base URL. Defaults to `https://api.aivideoanalysis.com`. |

## Install and run

Once published to npm:

```bash
npx -y aivideoanalysis-mcp
```

From a local checkout:

```bash
npm install
npm run build
AIVA_API_KEY=aiva_live_... node dist/index.js
```

## Client setup

### Cursor

Add to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "aivideoanalysis": {
      "command": "npx",
      "args": ["-y", "aivideoanalysis-mcp"],
      "env": {
        "AIVA_API_KEY": "aiva_live_..."
      }
    }
  }
}
```

### Claude Desktop

Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows: `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "aivideoanalysis": {
      "command": "npx",
      "args": ["-y", "aivideoanalysis-mcp"],
      "env": {
        "AIVA_API_KEY": "aiva_live_..."
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add aivideoanalysis --env AIVA_API_KEY=aiva_live_... -- npx -y aivideoanalysis-mcp
```

Or add the same `mcpServers` JSON block above to your project's `.mcp.json`.

Until the package is published to npm, point `command` at a local build instead: `"command": "node", "args": ["/absolute/path/to/aivideoanalysis-mcp/dist/index.js"]`.

## Development

```bash
npm install
npm run typecheck
npm run build
npm run smoke   # builds, then sends initialize + tools/list over stdio and checks all 3 tools
```

## Links

- Website and credits: [https://aivideoanalysis.com/?ref=mcp](https://aivideoanalysis.com/?ref=mcp)
- API and developer guide: [https://aivideoanalysis.com/agent.md](https://aivideoanalysis.com/agent.md)
- Contact: contact@aivideoanalysis.com

## License

[MIT](LICENSE)
