"""Пароли и токены: только стандартная библиотека Python."""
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
    """Шестизначный код подтверждения почты."""
    return str(secrets.randbelow(900000) + 100000)
