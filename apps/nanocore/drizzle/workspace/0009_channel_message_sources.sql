CREATE TABLE channel_message_sources (
  source_id TEXT PRIMARY KEY NOT NULL CHECK (
    source_id GLOB 'sha256:*'
    AND length(source_id) = 71
    AND substr(source_id, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  workspace_id TEXT NOT NULL CHECK (length(workspace_id) > 0),
  channel_id TEXT NOT NULL CHECK (length(channel_id) > 0),
  binding_id TEXT NOT NULL CHECK (length(binding_id) > 0),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  content_digest TEXT NOT NULL CHECK (
    content_digest GLOB 'sha256:*'
    AND length(content_digest) = 71
    AND substr(content_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  body_text TEXT NOT NULL CHECK (typeof(body_text) = 'text'),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
);
--> statement-breakpoint
CREATE INDEX idx_channel_message_sources_channel_binding
  ON channel_message_sources (channel_id, binding_id);
