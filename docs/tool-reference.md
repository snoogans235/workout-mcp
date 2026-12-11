# workout-mcp

**Server Version:** 1.0.0 | **MCP Specifications:** 2026-07-28

A conversation-driven workout planner and journal.

---

## Summary

### Tools (2)

- [`server_status`](#server_status) - Requires workout:read.
- [`whoami`](#whoami) - Requires workout:read.




---

## Details

### Tools

#### Tool `server_status`

Requires workout:read. Return the local server's status, service name, and application version.

**Parameters:**


---

#### Tool `whoami`

Requires workout:read. Return the verified caller's principal (issuer and subject), resolved local user id and display name, and granted scopes. Takes no arguments; identity comes only from the access token.

**Parameters:**







---

*Generated with [mcpcontract](https://github.com/cisco-open/mcptoolkit-contract)*

## Required scopes

Declared with `scopedTool()` in each tool module. A call whose access token lacks this exact scope is refused.

| Tool | Required scope |
| --- | --- |
| `server_status` | `workout:read` |
| `whoami` | `workout:read` |

## Published tool schemas and annotations

```json
[
  {
    "name": "server_status",
    "requiredScope": "workout:read",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "additionalProperties": false,
      "properties": {},
      "type": "object"
    },
    "outputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "additionalProperties": false,
      "properties": {
        "service": {
          "const": "workout-mcp",
          "type": "string"
        },
        "status": {
          "const": "ok",
          "type": "string"
        },
        "version": {
          "type": "string"
        }
      },
      "required": [
        "status",
        "service",
        "version"
      ],
      "type": "object"
    },
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true,
      "title": "server_status"
    }
  },
  {
    "name": "whoami",
    "requiredScope": "workout:read",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "additionalProperties": false,
      "properties": {},
      "type": "object"
    },
    "outputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "additionalProperties": false,
      "properties": {
        "principal": {
          "additionalProperties": false,
          "properties": {
            "issuer": {
              "description": "Issuer of the verified access token.",
              "type": "string"
            },
            "subject": {
              "description": "Subject of the verified access token.",
              "type": "string"
            }
          },
          "required": [
            "issuer",
            "subject"
          ],
          "type": "object"
        },
        "scopes": {
          "description": "Scopes granted to the access token.",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "user": {
          "additionalProperties": false,
          "properties": {
            "displayName": {
              "description": "Display name stored on the local user record.",
              "type": "string"
            },
            "id": {
              "description": "Local application user id resolved from the principal.",
              "type": "string"
            }
          },
          "required": [
            "id",
            "displayName"
          ],
          "type": "object"
        }
      },
      "required": [
        "principal",
        "user",
        "scopes"
      ],
      "type": "object"
    },
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true,
      "title": "whoami"
    }
  }
]
```
