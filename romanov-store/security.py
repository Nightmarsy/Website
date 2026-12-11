"""Пароли, коды и токены: только стандартная библиотека Python."""
import hashlib
import hmac
import os
import secrets

ITERATIONS = 200_000


def hash_password(password: str) -> str:
    """PBKDF2-SHA256 со случайной солью. В базе хранится строка вида алгоритм$итерации$соль$хеш."""
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS)
    return f"pbkdf2_sha256${ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, iterations, salt, expected = stored.split("$")
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), int(iterations))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(digest.hex(), expected)


def new_token() -> str:
    return secrets.token_urlsafe(32)


def new_code() -> str:
    """Шестизначный код подтверждения."""
    return str(secrets.randbelow(900000) + 100000)


def hash_secret(value: str) -> str:
    """Хеш короткого секрета (код из письма, токен ожидающей регистрации): соль$sha256.
    Открытое значение в базе не хранится."""
    salt = os.urandom(8).hex()
    return f"{salt}${hashlib.sha256((salt + value).encode('utf-8')).hexdigest()}"


def check_secret(value: str, stored) -> bool:
    if not stored or not value:
        return False
    if "$" not in stored:  # старые записи, сохранённые до перехода на хеши
        return hmac.compare_digest(value, stored)
    salt, expected = stored.split("$", 1)
    return hmac.compare_digest(hashlib.sha256((salt + value).encode("utf-8")).hexdigest(), expected)


def session_policy(scheme: str, forwarded_proto: str, host: str, force_secure: bool = False):
    """Как выдавать cookie сессии: (secure, persistent).

    HTTPS (в том числе за прокси и Tailscale Funnel) – флаг Secure и сессия на 7 дней.
    Локальный адрес по http – без Secure, но сессия тоже обычная.
    Чужой адрес по голому http (например http://192.168.1.25:8000) – токен идёт открытым текстом,
    поэтому сессия короткая: cookie без срока и короткий срок на сервере."""
    proto = (forwarded_proto or scheme or "").split(",")[0].strip().lower()
    hostname = (host or "").split(":")[0].strip("[]").lower()
    https = force_secure or proto == "https" or hostname.endswith(".ts.net")
    local = hostname in ("localhost", "127.0.0.1", "::1")
    return https, (https or local)
