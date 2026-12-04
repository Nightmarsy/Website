"""Вся логика магазина. Здесь нет FastAPI, только обычный Python и SQLite:
main.py лишь принимает запросы и вызывает эти функции."""
import json
import re
import sqlite3
from datetime import datetime, timedelta, timezone

from security import hash_password, new_code, new_token, verify_password

SESSION_DAYS = 7
MAX_QTY = 20

LOGIN_RE = re.compile(r"^[A-Za-z0-9_]{3,20}$")
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$")
SIZE_RE = re.compile(r"^\d{2} \([A-Z]{1,3}\)$")


class ApiError(Exception):
    """Ошибка, которую main.py превращает в HTTP-ответ."""

    def __init__(self, status, detail):
        super().__init__(str(detail))
        self.status = status
        self.detail = detail


def _now():
    return datetime.now(timezone.utc)


# ---------- Каталог ----------

def _product(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "category_name": row["category_name"],
        "price": row["price"],
        "description": row["description"],
        "specs": json.loads(row["specs"]),
        "image": row["image"],
        "featured": bool(row["featured"]),
    }


def list_products(db, category=None, q=None, sort=None):
    sql = "SELECT * FROM products WHERE 1 = 1"
    params = []
    if category:
        sql += " AND category = ?"
        params.append(category)
    products = [_product(r) for r in db.execute(sql, params).fetchall()]
    if q:
        needle = q.strip().lower()
        products = [p for p in products if needle in p["name"].lower()]  # SQLite LIKE не понимает кириллицу без учёта регистра
    if sort == "asc":
        products.sort(key=lambda p: p["price"])
    elif sort == "desc":
        products.sort(key=lambda p: -p["price"])
    elif sort == "name":
        products.sort(key=lambda p: p["name"].lower())
    else:
        products.sort(key=lambda p: p["id"])
    return products


def get_product(db, product_id):
    row = db.execute("SELECT * FROM products WHERE id = ?", (product_id,)).fetchone()
    if row is None:
        raise ApiError(404, "Товар не найден")
    return _product(row)


# ---------- Пользователи ----------

def _check_password_rules(password):
    if len(password) < 8:
        return "Пароль не короче 8 символов"
    if not re.search(r"[a-zа-я]", password) or not re.search(r"[A-ZА-Я]", password) or not re.search(r"\d", password):
        return "Нужны строчная, заглавная буква и цифра"
    return ""


def public_user(row):
    if row is None:
        return None
    return {"login": row["login"], "email": row["email"]}


def register(db, login, email, password):
    login, email = login.strip(), email.strip()
    if not LOGIN_RE.match(login):
        raise ApiError(400, "Логин: 3–20 символов, латиница, цифры и _")
    if not EMAIL_RE.match(email):
        raise ApiError(400, "Введите корректный адрес почты")
    problem = _check_password_rules(password)
    if problem:
        raise ApiError(400, problem)
    code = new_code()
    try:
        db.execute(
            "INSERT INTO users (login, email, password_hash, verified, verify_code) VALUES (?, ?, ?, 0, ?)",
            (login, email, hash_password(password), code),
        )
        db.commit()
    except sqlite3.IntegrityError:
        raise ApiError(409, "Пользователь с таким логином или почтой уже есть")
    # Письма не отправляются, поэтому код возвращается в ответе (демо-режим).
    return {"login": login, "email": email, "demo_code": code}


def _create_session(db, user_id):
    token = new_token()
    now = _now()
    db.execute("DELETE FROM sessions WHERE expires_at < ?", (now.isoformat(),))
    db.execute(
        "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)",
        (token, user_id, (now + timedelta(days=SESSION_DAYS)).isoformat()),
    )
    db.commit()
    return token


def _find_user(db, ident):
    return db.execute(
        "SELECT * FROM users WHERE login = ? OR email = ?", (ident.strip(), ident.strip())
    ).fetchone()


def verify(db, login, code):
    user = _find_user(db, login)
    if user is None or user["verify_code"] is None or user["verify_code"] != code.strip():
        raise ApiError(400, "Неверный код")
    db.execute("UPDATE users SET verified = 1, verify_code = NULL WHERE id = ?", (user["id"],))
    db.commit()
    return public_user(user), _create_session(db, user["id"])


def resend_code(db, login):
    user = _find_user(db, login)
    if user is None or user["verified"]:
        raise ApiError(400, "Подтверждение не требуется")
    code = new_code()
    db.execute("UPDATE users SET verify_code = ? WHERE id = ?", (code, user["id"]))
    db.commit()
    return {"login": user["login"], "email": user["email"], "demo_code": code}


def login(db, ident, password):
    user = _find_user(db, ident)
    if user is None or not verify_password(password, user["password_hash"]):
        raise ApiError(401, "Неверный логин или пароль")
    if not user["verified"]:
        info = resend_code(db, user["login"])
        info.update({"message": "Почта не подтверждена", "need_verify": True})
        raise ApiError(403, info)
    return public_user(user), _create_session(db, user["id"])


def user_by_token(db, token):
    if not token:
        return None
    return db.execute(
        "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id "
        "WHERE sessions.token = ? AND sessions.expires_at > ?",
        (token, _now().isoformat()),
    ).fetchone()


def logout(db, token):
    if token:
        db.execute("DELETE FROM sessions WHERE token = ?", (token,))
        db.commit()


# ---------- Корзина и заказы ----------

def get_cart(db, user_id):
    rows = db.execute(
        "SELECT ci.id, ci.product_id, p.name, p.price, ci.size, ci.qty "
        "FROM cart_items ci JOIN products p ON p.id = ci.product_id "
        "WHERE ci.user_id = ? ORDER BY ci.id",
        (user_id,),
    ).fetchall()
    items = [dict(r) for r in rows]
    return {"items": items, "total": sum(i["price"] * i["qty"] for i in items)}


def add_to_cart(db, user_id, product_id, size, qty):
    if not isinstance(qty, int) or not 1 <= qty <= MAX_QTY:
        raise ApiError(400, f"Количество от 1 до {MAX_QTY}")
    if not SIZE_RE.match(size):
        raise ApiError(400, "Некорректный размер")
    get_product(db, product_id)  # 404, если такого товара нет
    db.execute(
        "INSERT INTO cart_items (user_id, product_id, size, qty) VALUES (?, ?, ?, ?) "
        "ON CONFLICT (user_id, product_id, size) DO UPDATE SET qty = MIN(qty + excluded.qty, ?)",
        (user_id, product_id, size, qty, MAX_QTY),
    )
    db.commit()
    return get_cart(db, user_id)


def remove_from_cart(db, user_id, item_id):
    db.execute("DELETE FROM cart_items WHERE id = ? AND user_id = ?", (item_id, user_id))
    db.commit()
    return get_cart(db, user_id)


def clear_cart(db, user_id):
    db.execute("DELETE FROM cart_items WHERE user_id = ?", (user_id,))
    db.commit()
    return get_cart(db, user_id)


def create_order(db, user_id):
    cart = get_cart(db, user_id)
    if not cart["items"]:
        raise ApiError(400, "Корзина пуста")
    cur = db.execute("INSERT INTO orders (user_id, total) VALUES (?, ?)", (user_id, cart["total"]))
    order_id = cur.lastrowid
    for i in cart["items"]:
        db.execute(
            "INSERT INTO order_items (order_id, product_id, name, price, size, qty) VALUES (?, ?, ?, ?, ?, ?)",
            (order_id, i["product_id"], i["name"], i["price"], i["size"], i["qty"]),
        )
    db.execute("DELETE FROM cart_items WHERE user_id = ?", (user_id,))
    db.commit()
    return {"order_id": order_id, "total": cart["total"]}


# ---------- Обратная связь ----------

def add_feedback(db, name, email, message):
    name, email, message = name.strip(), email.strip(), message.strip()
    if len(name) < 2:
        raise ApiError(400, "Введите имя")
    if not EMAIL_RE.match(email):
        raise ApiError(400, "Введите корректный адрес почты")
    if len(message) < 10:
        raise ApiError(400, "Сообщение не короче 10 символов")
    db.execute("INSERT INTO feedback (name, email, message) VALUES (?, ?, ?)", (name, email, message))
    db.commit()
    return {"ok": True}
