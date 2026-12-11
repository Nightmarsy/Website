"""Вся логика магазина. Здесь нет FastAPI, только обычный Python и SQLite:
main.py лишь принимает запросы и вызывает эти функции."""
import json
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone

from security import (check_secret, hash_password, hash_secret, new_code, new_token,
                      verify_password)

SESSION_DAYS = 7
SHORT_SESSION_HOURS = 2      # сессия при входе по небезопасному http с чужого адреса
MAX_QTY = 20
CODE_TTL_MINUTES = 10        # срок жизни кода из письма
CODE_MAX_ATTEMPTS = 5        # после этого число верный код тоже не принимается
# Письма не отправляются: в демонстрационном режиме код возвращается в ответе тому, кто его запросил.
# SHOW_CODES=0 – код не возвращается, а печатается в консоль сервера (место для настоящей отправки почты).
SHOW_CODES = os.environ.get("SHOW_CODES", "1") != "0"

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


def _fold(text):
    """Для поиска: без регистра, «ё» и «е» считаются одной буквой."""
    return str(text).lower().replace("ё", "е")


def _iso(sqlite_timestamp):
    """Время из SQLite (UTC, «2026-12-08 10:15:00») в ISO с Z, чтобы браузер показал местное время."""
    return sqlite_timestamp.replace(" ", "T") + "Z" if sqlite_timestamp else None


def _begin(db):
    """Начинает транзакцию с блокировкой записи: параллельные запросы выполняются по очереди."""
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")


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
        needle = _fold(q.strip())
        # поиск выполняется в Python: LIKE в SQLite не понимает регистр кириллицы
        products = [p for p in products if needle in _fold(p["name"])]
    if sort == "asc":
        products.sort(key=lambda p: p["price"])
    elif sort == "desc":
        products.sort(key=lambda p: -p["price"])
    elif sort == "name":
        products.sort(key=lambda p: _fold(p["name"]))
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
    if password != password.strip():
        return "Пароль не должен начинаться или заканчиваться пробелом"
    if len(password) < 8:
        return "Пароль не короче 8 символов"
    # «ё» и «Ё» – тоже буквы
    if not re.search(r"[a-zа-яё]", password) or not re.search(r"[A-ZА-ЯЁ]", password) or not re.search(r"\d", password):
        return "Нужны строчная, заглавная буква и цифра"
    return ""


def public_user(row):
    if row is None:
        return None
    return {"login": row["login"], "email": row["email"]}


def _code_info(email, code, purpose):
    """Что вернуть тому, кто запросил код. Настоящей почты нет, поэтому код возвращается ему самому."""
    if SHOW_CODES:
        return {"demo_code": code}
    print(f"[ПИСЬМО] кому: {email} | {purpose} | код: {code}", flush=True)
    return {}


def _set_code(db, user_id, kind, code):
    """Сохраняет код в виде хеша, со сроком жизни и обнулённым счётчиком попыток."""
    expires = (_now() + timedelta(minutes=CODE_TTL_MINUTES)).isoformat()
    db.execute(
        f"UPDATE users SET {kind}_code = ?, {kind}_expires = ?, {kind}_attempts = 0 WHERE id = ?",
        (hash_secret(code), expires, user_id),
    )


def _check_code(db, user, kind, code):
    """Проверка кода: срок, лимит ошибок, совпадение. Бросает ApiError, если код не принят."""
    stored = user[f"{kind}_code"]
    if not stored:
        raise ApiError(400, "Неверный код")
    attempts = user[f"{kind}_attempts"] or 0
    if attempts >= CODE_MAX_ATTEMPTS:  # даже верный код после лимита не принимается
        raise ApiError(429, "Слишком много неверных попыток. Запросите новый код.")
    expires = user[f"{kind}_expires"]
    if expires and expires < _now().isoformat():
        raise ApiError(400, "Срок действия кода истёк. Запросите новый код.")
    if not check_secret(code.strip(), stored):
        db.execute(f"UPDATE users SET {kind}_attempts = {kind}_attempts + 1 WHERE id = ?", (user["id"],))
        db.commit()
        left = CODE_MAX_ATTEMPTS - attempts - 1
        if left <= 0:
            raise ApiError(429, "Слишком много неверных попыток. Запросите новый код.")
        raise ApiError(400, f"Неверный код. Осталось попыток: {left}")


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
    pending = new_token()  # подтверждение «это тот, кто регистрировался»: нужно для повторной отправки кода
    try:
        db.execute(
            "INSERT INTO users (login, email, password_hash, verified, pending_hash) VALUES (?, ?, ?, 0, ?)",
            (login, email, hash_password(password), hash_secret(pending)),
        )
        _set_code(db, db.execute("SELECT id FROM users WHERE login = ?", (login,)).fetchone()["id"], "verify", code)
        db.commit()
    except sqlite3.IntegrityError:
        db.rollback()
        raise ApiError(409, "Пользователь с таким логином или почтой уже есть")
    return {"login": login, "email": email, "pending_token": pending, **_code_info(email, code, "подтверждение почты")}


def _create_session(db, user_id, short=False):
    token = new_token()
    now = _now()
    lifetime = timedelta(hours=SHORT_SESSION_HOURS) if short else timedelta(days=SESSION_DAYS)
    db.execute("DELETE FROM sessions WHERE expires_at < ?", (now.isoformat(),))
    db.execute(
        "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)",
        (token, user_id, (now + lifetime).isoformat()),
    )
    db.commit()
    return token


def _find_user(db, ident):
    return db.execute(
        "SELECT * FROM users WHERE login = ? OR email = ?", (ident.strip(), ident.strip())
    ).fetchone()


def verify(db, login, code, short=False):
    user = _find_user(db, login)
    if user is None:
        raise ApiError(400, "Неверный код")
    _check_code(db, user, "verify", code)
    db.execute("UPDATE users SET verified = 1, verify_code = NULL, verify_expires = NULL, verify_attempts = 0, pending_hash = NULL WHERE id = ?", (user["id"],))
    db.commit()
    return public_user(user), _create_session(db, user["id"], short)


def resend_code(db, login, token):
    """Новый код получает только тот, кто регистрировался или вошёл с верным паролем (у него есть token).
    Чужому коды не отдаются и существующий код не перезаписывается."""
    user = _find_user(db, login or "")
    if user is None or user["verified"] or not check_secret(token or "", user["pending_hash"]):
        return {"ok": True}  # одинаковый ответ, чтобы по нему нельзя было узнать, есть ли такой логин
    code = new_code()
    _set_code(db, user["id"], "verify", code)
    db.commit()
    return {"ok": True, "login": user["login"], "email": user["email"], **_code_info(user["email"], code, "подтверждение почты")}


def login(db, ident, password, short=False):
    user = _find_user(db, ident)
    if user is None or not verify_password(password, user["password_hash"]):
        raise ApiError(401, "Неверный логин или пароль")
    if not user["verified"]:
        # пароль верный, значит это хозяин аккаунта: выдаём новый код и новый токен для повторной отправки
        code, pending = new_code(), new_token()
        _set_code(db, user["id"], "verify", code)
        db.execute("UPDATE users SET pending_hash = ? WHERE id = ?", (hash_secret(pending), user["id"]))
        db.commit()
        info = {"message": "Почта не подтверждена", "need_verify": True, "login": user["login"], "email": user["email"],
                "pending_token": pending, **_code_info(user["email"], code, "подтверждение почты")}
        raise ApiError(403, info)
    return public_user(user), _create_session(db, user["id"], short)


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


# ---------- Восстановление пароля ----------

def forgot_password(db, email):
    """Код для смены пароля создаётся только для подтверждённой почты и возвращается в ответе на этот же запрос.
    Для неизвестной почты ответ выглядит так же, чтобы нельзя было проверять, зарегистрирован ли адрес."""
    email = (email or "").strip()
    if not EMAIL_RE.match(email):
        raise ApiError(400, "Введите корректный адрес почты")
    user = db.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    code = new_code()
    if user is not None and user["verified"]:
        _set_code(db, user["id"], "reset", code)
        db.commit()
    return {"ok": True, **_code_info(email, code, "смена пароля")}


def reset_password(db, email, code, new_password):
    problem = _check_password_rules(new_password)
    if problem:
        raise ApiError(400, problem)
    user = db.execute("SELECT * FROM users WHERE email = ?", ((email or "").strip(),)).fetchone()
    if user is None or not user["verified"]:
        raise ApiError(400, "Неверный код")
    _check_code(db, user, "reset", code)
    db.execute("UPDATE users SET password_hash = ?, reset_code = NULL, reset_expires = NULL, reset_attempts = 0 WHERE id = ?",
               (hash_password(new_password), user["id"]))
    db.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))  # старые сессии больше не работают
    db.commit()
    return {"ok": True}


# ---------- Корзина ----------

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
    if not isinstance(qty, int) or isinstance(qty, bool) or not 1 <= qty <= MAX_QTY:
        raise ApiError(400, f"Количество от 1 до {MAX_QTY}")
    if not SIZE_RE.match(size):
        raise ApiError(400, "Некорректный размер")
    get_product(db, product_id)  # 404, если такого товара нет
    _begin(db)
    try:
        row = db.execute("SELECT qty FROM cart_items WHERE user_id = ? AND product_id = ? AND size = ?",
                         (user_id, product_id, size)).fetchone()
        have = row["qty"] if row else 0
        if have + qty > MAX_QTY:
            raise ApiError(409, f"В корзине уже максимум: {MAX_QTY} шт. этого размера" if have >= MAX_QTY
                           else f"Можно добавить ещё не больше {MAX_QTY - have} шт. (максимум {MAX_QTY})")
        db.execute(
            "INSERT INTO cart_items (user_id, product_id, size, qty) VALUES (?, ?, ?, ?) "
            "ON CONFLICT (user_id, product_id, size) DO UPDATE SET qty = qty + excluded.qty",
            (user_id, product_id, size, qty),
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return get_cart(db, user_id)


def set_cart_qty(db, user_id, item_id, qty):
    """Меняет количество в строке корзины: от 1 до 20, ноль удаляет строку."""
    if not isinstance(qty, int) or isinstance(qty, bool) or not 0 <= qty <= MAX_QTY:
        raise ApiError(400, f"Количество от 1 до {MAX_QTY}, 0 – убрать из корзины")
    row = db.execute("SELECT id FROM cart_items WHERE id = ? AND user_id = ?", (item_id, user_id)).fetchone()
    if row is None:
        raise ApiError(404, "Позиции нет в корзине")
    if qty == 0:
        db.execute("DELETE FROM cart_items WHERE id = ? AND user_id = ?", (item_id, user_id))
    else:
        db.execute("UPDATE cart_items SET qty = ? WHERE id = ? AND user_id = ?", (qty, item_id, user_id))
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


# ---------- Заказы ----------

def _check_delivery(address, phone):
    address = (address or "").strip()
    phone = (phone or "").strip()
    if len(address) < 10:
        raise ApiError(400, "Укажите адрес доставки (не короче 10 символов)")
    if len(address) > 200:
        raise ApiError(400, "Адрес слишком длинный (не больше 200 символов)")
    digits = re.sub(r"\D", "", phone)
    if not re.fullmatch(r"\+?[\d\s()\-]+", phone) or not 10 <= len(digits) <= 15:
        raise ApiError(400, "Телефон: от 10 до 15 цифр")
    return address, phone


def _order(db, row):
    items = db.execute("SELECT name, size, qty, price FROM order_items WHERE order_id = ? ORDER BY id", (row["id"],)).fetchall()
    return {"id": row["id"], "status": row["status"], "total": row["total"], "address": row["address"],
            "phone": row["phone"], "created_at": _iso(row["created_at"]), "items": [dict(i) for i in items]}


def create_order(db, user_id, address, phone):
    address, phone = _check_delivery(address, phone)  # без адреса и телефона заказ не создаётся, корзина не трогается
    _begin(db)  # два параллельных запроса выстраиваются в очередь: второй увидит уже пустую корзину
    try:
        cart = get_cart(db, user_id)
        if not cart["items"]:
            raise ApiError(400, "Корзина пуста")
        cur = db.execute("INSERT INTO orders (user_id, total, address, phone, status) VALUES (?, ?, ?, ?, 'new')",
                         (user_id, cart["total"], address, phone))
        order_id = cur.lastrowid
        for i in cart["items"]:
            db.execute(
                "INSERT INTO order_items (order_id, product_id, name, price, size, qty) VALUES (?, ?, ?, ?, ?, ?)",
                (order_id, i["product_id"], i["name"], i["price"], i["size"], i["qty"]),
            )
        db.execute("DELETE FROM cart_items WHERE user_id = ?", (user_id,))
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {"order_id": order_id, "total": cart["total"]}


def list_orders(db, user_id):
    """Только заказы этого пользователя, новые сверху."""
    rows = db.execute("SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC", (user_id,)).fetchall()
    return [_order(db, r) for r in rows]


def cancel_order(db, user_id, order_id):
    """Отмена своего заказа, пока он новый. Сумма и состав остаются как были, корзина не восстанавливается."""
    cur = db.execute("UPDATE orders SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'new'",
                     (order_id, user_id))
    db.commit()
    row = db.execute("SELECT * FROM orders WHERE id = ? AND user_id = ?", (order_id, user_id)).fetchone()
    if row is None:
        raise ApiError(404, "Заказ не найден")
    if cur.rowcount == 0:
        raise ApiError(409, "Заказ уже отменён")
    return _order(db, row)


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
