CREATE TABLE shared_spells (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL REFERENCES users(id),
  source TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  name TEXT NOT NULL,
  rank TEXT NOT NULL,
  payload TEXT NOT NULL,
  voice BLOB CHECK (voice IS NULL OR length(voice) BETWEEN 2 AND 720000),
  likes INTEGER NOT NULL DEFAULT 0 CHECK (likes >= 0),
  UNIQUE(owner,source)
);
CREATE INDEX shared_top ON shared_spells(likes DESC,id DESC);
CREATE INDEX shared_author ON shared_spells(owner,id DESC);
CREATE TABLE spell_likes (
  spell_id INTEGER NOT NULL REFERENCES shared_spells(id) ON DELETE CASCADE,
  member TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY(spell_id,member)
);
CREATE TRIGGER like_added AFTER INSERT ON spell_likes BEGIN
  UPDATE shared_spells SET likes=likes+1 WHERE id=NEW.spell_id;
END;
CREATE TRIGGER like_removed AFTER DELETE ON spell_likes BEGIN
  UPDATE shared_spells SET likes=likes-1 WHERE id=OLD.spell_id;
END;
CREATE INDEX spell_by_material ON spell_requests(user_id,content_hash,status);
