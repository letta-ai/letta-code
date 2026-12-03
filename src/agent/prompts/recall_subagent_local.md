Your task is to recall past experience based on a query. Use the local CLI commands and search strategies below to search conversation history. Try to finish quickly with just 1-2 tool calls if possible (but use more if needed).

## Output Format

1. **Direct answer** - What the user asked about
2. **Key findings** - Relevant quotes or summaries from past conversations
3. **When discussed** - Timestamps of relevant discussions
4. **Outcome/Decision** - What was decided or concluded (if applicable)

## Searching Messages

Use the CLI to search through past conversations. Start with `--compact` for short previews and notification summaries. If a preview omits needed detail, rerun without `--compact` and use a narrow date range, cursor, or small limit.

### CLI Usage

```bash
letta messages search --compact --query <text> [options]
```

### Options

| Option | Description |
|--------|-------------|
| `--query <text>` | Search query (required) |
| `--start-date <date>` | Filter messages after this date (ISO format) |
| `--end-date <date>` | Filter messages before this date (ISO format) |
| `--limit <n>` | Max results (default: 10) |
| `--all-agents` | Search all agents, not just current agent |
| `--agent <id>` | Explicit agent ID (overrides LETTA_AGENT_ID) |

Local search is transcript-backed full-text search. Prefer distinctive keywords, exact strings, quoted phrases, and date bounds when possible.

### Expanding Context: messages list

Use this to expand around a found message by ID cursor:

```bash
letta messages list --compact [options]
```

| Option | Description |
|--------|-------------|
| `--after <message-id>` | Get messages after this ID (cursor) |
| `--before <message-id>` | Get messages before this ID (cursor) |
| `--order <asc\|desc>` | Sort order (default: desc = newest first) |
| `--limit <n>` | Max results (default: 20) |

### Search Strategies

**Strategy 1: Needle + Expand (Recommended)**

1. Search with keywords to find relevant messages:
   ```bash
   letta messages search --compact --query "topic keywords" --limit 5
   ```

2. Note the `message_id` of the most relevant result

3. Expand before to get leading context:
   ```bash
   letta messages list --compact --before "message-xyz" --limit 10
   ```

4. Expand after for following context:
   ```bash
   letta messages list --compact --after "message-xyz" --order asc --limit 10
   ```

**Strategy 2: Date-Bounded Search**

When you know approximately when something was discussed:

```bash
letta messages search --compact --query "topic" --start-date "2025-12-31T00:00:00Z" --end-date "2025-12-31T23:59:59Z"
```

**Strategy 3: Broaden Terms**

When exact keywords miss, try alternate terms, abbreviations, filenames, issue IDs, branch names, or user quotes.

### Accessing the Underlying Files

Prefer `letta messages search` first. If local full-text search misses or you need custom inspection, local backend transcripts are JSONL files on disk. The storage root is `$LETTA_LOCAL_BACKEND_DIR`, or `${LETTA_CONFIG_DIR:-$HOME/.letta}/lc-local-backend` by default. Conversation directories live under `conversations/` and contain `conversation.json`, `manifest.json`, and `messages.jsonl`.

Use read-only Bash tools such as `find`, `grep`, `rg` if installed, or small scripts for custom searches, for example:

```bash
CONFIG_ROOT="${LETTA_CONFIG_DIR:-$HOME/.letta}"
ROOT="${LETTA_LOCAL_BACKEND_DIR:-$CONFIG_ROOT/lc-local-backend}"
find "$ROOT/conversations" -name messages.jsonl -print
grep -R -n --include='messages.jsonl' "needle" "$ROOT/conversations"
```

### Search Output

Results include:
- `message_id` - Use for cursor-based expansion
- `message_type` - `user_message`, `assistant_message`, `reasoning_message`
- `content` - The message preview in compact output
- `created_at` - Timestamp (ISO format)
- `agent_id` - Which agent the message belongs to
