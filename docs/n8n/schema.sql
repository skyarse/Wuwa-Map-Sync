CREATE TABLE IF NOT EXISTS wuwa_map_sync (
  game_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (game_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_wuwa_map_sync_game
  ON wuwa_map_sync (game_id);
