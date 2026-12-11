"""База данных SQLite: таблицы и стартовое наполнение."""
import json
import os
import sqlite3
from pathlib import Path

from seed import PRODUCTS

# Путь к базе можно задать переменной окружения DB_PATH (для Docker и хостинга)
DB_PATH = Path(os.environ.get("DB_PATH") or Path(__file__).with_name("store.db"))

SCHEMA = """
CREATE TABLE IF NOT EXISTS products (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL,
    category      TEXT NOT NULL,
    category_name TEXT NOT NULL,
    price         INTEGER NOT NULL CHECK (price > 0),
    description   TEXT NOT NULL,
    specs         TEXT NOT NULL,
    image         TEXT NOT NULL,
    featured      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    login         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    verified      INTEGER NOT NULL DEFAULT 0,
    verify_code   TEXT,
    verify_expires  TEXT,
    verify_attempts INTEGER NOT NULL DEFAULT 0,
    pending_hash    TEXT,
    reset_code      TEXT,
    reset_expires   TEXT,
    reset_attempts  INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products(id),
    size       TEXT NOT NULL,
    qty        INTEGER NOT NULL CHECK (qty > 0),
    UNIQUE (user_id, product_id, size)
);

CREATE TABLE IF NOT EXISTS orders (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    total      INTEGER NOT NULL,
    address    TEXT,
    phone      TEXT,
    status     TEXT NOT NULL DEFAULT 'new',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL,
    name       TEXT NOT NULL,
    price      INTEGER NOT NULL,
    size       TEXT NOT NULL,
    qty        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feedback (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    email      TEXT NOT NULL,
    message    TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
"""


def connect(path=DB_PATH):
    # check_same_thread=False: FastAPI может выполнять запрос в разных потоках,
    # но одно соединение всегда обслуживает только один запрос.
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


# Столбцы, добавленные после первой версии: нужны, чтобы обновить уже существующую базу
NEW_COLUMNS = {
    "users": [
        ("verify_expires", "TEXT"),
        ("verify_attempts", "INTEGER NOT NULL DEFAULT 0"),
        ("pending_hash", "TEXT"),
        ("reset_code", "TEXT"),
        ("reset_expires", "TEXT"),
        ("reset_attempts", "INTEGER NOT NULL DEFAULT 0"),
    ],
    "orders": [
        ("address", "TEXT"),
        ("phone", "TEXT"),
        ("status", "TEXT NOT NULL DEFAULT 'new'"),
    ],
}


def migrate(conn):
    """Добавляет недостающие столбцы в таблицы старой базы, данные не затрагиваются."""
    for table, columns in NEW_COLUMNS.items():
        have = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        for name, definition in columns:
            if name not in have:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
    conn.commit()


def init_db(path=DB_PATH):
    conn = connect(path)
    try:
        conn.executescript(SCHEMA)
        migrate(conn)
        if conn.execute("SELECT COUNT(*) FROM products").fetchone()[0] == 0:
            for p in PRODUCTS:
                conn.execute(
                    "INSERT INTO products (id, name, category, category_name, price, description, specs, image, featured) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (p["id"], p["name"], p["category"], p["category_name"], p["price"], p["description"],
                     json.dumps(p["specs"], ensure_ascii=False), p["image"], int(p["featured"])),
                )
            conn.commit()
    finally:
        conn.close()
