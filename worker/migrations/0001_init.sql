-- AnGe-Panel Cloudflare 版 D1 初始结构（对照原 GORM 模型，表名单数）
CREATE TABLE IF NOT EXISTS user (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT, updated_at TEXT, deleted_at TEXT,
  username VARCHAR(50) NOT NULL UNIQUE,
  password VARCHAR(128) NOT NULL,
  name VARCHAR(20) DEFAULT '',
  head_image VARCHAR(200) DEFAULT '',
  status INTEGER DEFAULT 1,
  role INTEGER DEFAULT 2,
  mail VARCHAR(50) DEFAULT '',
  referral_code VARCHAR(10) DEFAULT '',
  token VARCHAR(32) DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_user_deleted_at ON user(deleted_at);

CREATE TABLE IF NOT EXISTS system_setting (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  config_name VARCHAR(50) NOT NULL UNIQUE,
  config_value TEXT
);

CREATE TABLE IF NOT EXISTS item_icon_group (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT, updated_at TEXT, deleted_at TEXT,
  icon TEXT DEFAULT '',
  title VARCHAR(50) DEFAULT '',
  description VARCHAR(1000) DEFAULT '',
  sort INTEGER DEFAULT 0,
  group_type VARCHAR(20) DEFAULT 'website',
  is_private INTEGER DEFAULT 0,
  user_id INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_group_type ON item_icon_group(group_type);
CREATE INDEX IF NOT EXISTS idx_group_private ON item_icon_group(is_private);
CREATE INDEX IF NOT EXISTS idx_group_user ON item_icon_group(user_id);

CREATE TABLE IF NOT EXISTS item_icon (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT, updated_at TEXT, deleted_at TEXT,
  icon_json TEXT DEFAULT '',
  title VARCHAR(200) DEFAULT '',
  url VARCHAR(1000) DEFAULT '',
  url_title VARCHAR(100) DEFAULT '',
  lan_url VARCHAR(1000) DEFAULT '',
  extra_links_json TEXT DEFAULT '',
  description VARCHAR(1000) DEFAULT '',
  note TEXT DEFAULT '',
  open_method INTEGER DEFAULT 0,
  sort INTEGER DEFAULT 0,
  pinned INTEGER DEFAULT 0,
  item_icon_group_id INTEGER DEFAULT 0,
  user_id INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_icon_group ON item_icon(item_icon_group_id);
CREATE INDEX IF NOT EXISTS idx_icon_user ON item_icon(user_id);

CREATE TABLE IF NOT EXISTS user_config (
  user_id INTEGER NOT NULL UNIQUE,
  panel_json TEXT DEFAULT '',
  search_engine_json TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS file (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT, updated_at TEXT, deleted_at TEXT,
  src TEXT DEFAULT '',
  user_id INTEGER DEFAULT 0,
  file_name VARCHAR(255) DEFAULT '',
  method INTEGER DEFAULT 0,
  ext VARCHAR(255) DEFAULT '',
  file_type VARCHAR(32) DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_file_user ON file(user_id);
CREATE INDEX IF NOT EXISTS idx_file_type ON file(file_type);

CREATE TABLE IF NOT EXISTS module_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT, updated_at TEXT, deleted_at TEXT,
  user_id INTEGER DEFAULT 0,
  name VARCHAR(255) DEFAULT '',
  value_json TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_module_user ON module_config(user_id);

CREATE TABLE IF NOT EXISTS notice (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT, updated_at TEXT, deleted_at TEXT,
  title VARCHAR(255) DEFAULT '',
  content VARCHAR(2000) DEFAULT '',
  display_type INTEGER DEFAULT 1,
  one_read INTEGER DEFAULT 0,
  url VARCHAR(255) DEFAULT '',
  is_login INTEGER DEFAULT 0,
  user_id INTEGER DEFAULT 0
);
