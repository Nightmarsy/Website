"""Сервер ROMANOV STORE: API на FastAPI и раздача страниц сайта из папки static.

Запуск:  uvicorn main:app --host 0.0.0.0 --port 8000
"""
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import db
import logic

STATIC_DIR = Path(__file__).with_name("static")
COOKIE = "session"


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()  # создаёт таблицы и наполняет каталог при первом запуске
    print("База данных:", db.DB_PATH)
    yield


app = FastAPI(title="ROMANOV STORE", lifespan=lifespan)


# ---------- Вспомогательное ----------

def get_db():
    conn = db.connect()
    try:
        yield conn
    finally:
        conn.close()


def run(func, *args):
    """Вызывает функцию из logic.py и превращает ApiError в HTTP-ошибку."""
    try:
        return func(*args)
    except logic.ApiError as error:
        raise HTTPException(status_code=error.status, detail=error.detail)


def start_session(response: Response, token: str):
    response.set_cookie(
        COOKIE, token, max_age=logic.SESSION_DAYS * 24 * 3600,
        httponly=True, samesite="lax", path="/",
    )


def optional_user(request: Request, conn=Depends(get_db)):
    return logic.user_by_token(conn, request.cookies.get(COOKIE))


def require_user(user=Depends(optional_user)):
    if user is None:
        raise HTTPException(status_code=401, detail="Нужно войти в аккаунт")
    return user


# ---------- Модели запросов ----------

class RegisterIn(BaseModel):
    login: str
    email: str
    password: str


class VerifyIn(BaseModel):
    login: str
    code: str


class ResendIn(BaseModel):
    login: str


class LoginIn(BaseModel):
    login: str
    password: str


class CartIn(BaseModel):
    product_id: int
    size: str
    qty: int = 1


class FeedbackIn(BaseModel):
    name: str
    email: str
    message: str


# ---------- Каталог ----------

@app.get("/api/products")
def products(category: Optional[str] = None, q: Optional[str] = None, sort: Optional[str] = None,
             conn=Depends(get_db)):
    return logic.list_products(conn, category, q, sort)


@app.get("/api/products/{product_id}")
def product(product_id: int, conn=Depends(get_db)):
    return run(logic.get_product, conn, product_id)


# ---------- Регистрация и вход ----------

@app.post("/api/register", status_code=201)
def register(data: RegisterIn, conn=Depends(get_db)):
    return run(logic.register, conn, data.login, data.email, data.password)


@app.post("/api/verify")
def verify(data: VerifyIn, response: Response, conn=Depends(get_db)):
    user, token = run(logic.verify, conn, data.login, data.code)
    start_session(response, token)
    return user


@app.post("/api/resend")
def resend(data: ResendIn, conn=Depends(get_db)):
    return run(logic.resend_code, conn, data.login)


@app.post("/api/login")
def login(data: LoginIn, response: Response, conn=Depends(get_db)):
    user, token = run(logic.login, conn, data.login, data.password)
    start_session(response, token)
    return user


@app.post("/api/logout")
def logout(request: Request, response: Response, conn=Depends(get_db)):
    logic.logout(conn, request.cookies.get(COOKIE))
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(optional_user)):
    return {"user": logic.public_user(user)}


# ---------- Корзина и заказы (только для вошедших) ----------

@app.get("/api/cart")
def cart(user=Depends(require_user), conn=Depends(get_db)):
    return logic.get_cart(conn, user["id"])


@app.post("/api/cart")
def cart_add(data: CartIn, user=Depends(require_user), conn=Depends(get_db)):
    return run(logic.add_to_cart, conn, user["id"], data.product_id, data.size, data.qty)


@app.delete("/api/cart/{item_id}")
def cart_remove(item_id: int, user=Depends(require_user), conn=Depends(get_db)):
    return logic.remove_from_cart(conn, user["id"], item_id)


@app.delete("/api/cart")
def cart_clear(user=Depends(require_user), conn=Depends(get_db)):
    return logic.clear_cart(conn, user["id"])


@app.post("/api/orders", status_code=201)
def order(user=Depends(require_user), conn=Depends(get_db)):
    return run(logic.create_order, conn, user["id"])


# ---------- Обратная связь ----------

@app.post("/api/feedback", status_code=201)
def feedback(data: FeedbackIn, conn=Depends(get_db)):
    return run(logic.add_feedback, conn, data.name, data.email, data.message)


# Страницы сайта. Подключаем последними, чтобы маршруты /api/... имели приоритет.
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="site")
