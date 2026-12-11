"""Проверки серверной логики. Запуск из папки проекта:  python -m unittest discover -s tests -v"""
import os
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import db
import logic
from security import check_secret, session_policy


def fresh():
    path = os.path.join(tempfile.mkdtemp(), "test.db")
    db.init_db(path)
    return path


def make_user(conn, login="georgii", email="g@mail.ru", password="Abcdef12", verified=True):
    info = logic.register(conn, login, email, password)
    if verified:
        user, token = logic.verify(conn, login, info["demo_code"])
        return info, conn.execute("SELECT id FROM users WHERE login = ?", (login,)).fetchone()["id"], token
    return info, conn.execute("SELECT id FROM users WHERE login = ?", (login,)).fetchone()["id"], None


def status_of(call, *args):
    try:
        call(*args)
    except logic.ApiError as error:
        return error.status
    return 200


class Codes(unittest.TestCase):
    def setUp(self):
        self.path = fresh()
        self.c = db.connect(self.path)

    def test_resend_for_stranger_gives_no_code_and_keeps_old_code(self):
        info, uid, _ = make_user(self.c, verified=False)
        before = self.c.execute("SELECT verify_code FROM users WHERE id = ?", (uid,)).fetchone()[0]
        for token in (None, "", "чужой-токен"):
            reply = logic.resend_code(self.c, "georgii", token)
            self.assertEqual(reply, {"ok": True})
        self.assertEqual(logic.resend_code(self.c, "нет-такого", "x"), {"ok": True})
        after = self.c.execute("SELECT verify_code FROM users WHERE id = ?", (uid,)).fetchone()[0]
        self.assertEqual(before, after, "чужой запрос не должен перезаписывать код")
        user, _ = logic.verify(self.c, "georgii", info["demo_code"])  # код владельца по-прежнему работает
        self.assertEqual(user["login"], "georgii")

    def test_resend_for_owner_gives_new_code(self):
        info, _, _ = make_user(self.c, verified=False)
        reply = logic.resend_code(self.c, "georgii", info["pending_token"])
        self.assertIn("demo_code", reply)
        self.assertEqual(status_of(logic.verify, self.c, "georgii", info["demo_code"]) if reply["demo_code"] != info["demo_code"] else 400, 400)
        user, _ = logic.verify(self.c, "georgii", reply["demo_code"])
        self.assertEqual(user["login"], "georgii")

    def test_code_is_not_stored_in_plain_text(self):
        info, uid, _ = make_user(self.c, verified=False)
        stored = self.c.execute("SELECT verify_code FROM users WHERE id = ?", (uid,)).fetchone()[0]
        self.assertNotIn(info["demo_code"], stored)
        self.assertTrue(check_secret(info["demo_code"], stored))

    def test_attempt_limit_blocks_even_the_right_code_until_new_one(self):
        info, _, _ = make_user(self.c, verified=False)
        right = info["demo_code"]
        wrong = "000000" if right != "000000" else "111111"
        codes = [status_of(logic.verify, self.c, "georgii", wrong) for _ in range(logic.CODE_MAX_ATTEMPTS)]
        self.assertEqual(codes[-1], 429)
        self.assertEqual(status_of(logic.verify, self.c, "georgii", right), 429, "верный код после лимита не принимается")
        fresh_code = logic.resend_code(self.c, "georgii", info["pending_token"])["demo_code"]
        user, _ = logic.verify(self.c, "georgii", fresh_code)
        self.assertEqual(user["login"], "georgii")

    def test_expired_code_is_rejected(self):
        info, uid, _ = make_user(self.c, verified=False)
        self.c.execute("UPDATE users SET verify_expires = '2000-01-01T00:00:00+00:00' WHERE id = ?", (uid,))
        self.c.commit()
        self.assertEqual(status_of(logic.verify, self.c, "georgii", info["demo_code"]), 400)

    def test_login_of_unverified_user_needs_password_and_returns_new_token(self):
        info, _, _ = make_user(self.c, verified=False)
        self.assertEqual(status_of(logic.login, self.c, "georgii", "Wrong123"), 401)
        with self.assertRaises(logic.ApiError) as ctx:
            logic.login(self.c, "georgii", "Abcdef12")
        self.assertEqual(ctx.exception.status, 403)
        self.assertTrue(ctx.exception.detail["need_verify"])
        self.assertIn("demo_code", ctx.exception.detail)
        self.assertEqual(logic.resend_code(self.c, "georgii", ctx.exception.detail["pending_token"])["ok"], True)


class Passwords(unittest.TestCase):
    def setUp(self):
        self.c = db.connect(fresh())

    def test_yo_counts_as_a_letter(self):
        logic.register(self.c, "elka", "e@mail.ru", "Ёлка12345")
        self.assertEqual(status_of(logic.register, self.c, "elka2", "e2@mail.ru", "ёлка12345"), 400, "нет заглавной")
        logic.register(self.c, "elka3", "e3@mail.ru", "елКа12345")

    def test_edge_spaces_are_rejected_everywhere(self):
        self.assertEqual(status_of(logic.register, self.c, "user1", "u1@mail.ru", "Abcdef12 "), 400)
        self.assertEqual(status_of(logic.register, self.c, "user1", "u1@mail.ru", " Abcdef12"), 400)
        _, uid, _ = make_user(self.c)
        email = "g@mail.ru"
        code = logic.forgot_password(self.c, email)["demo_code"]
        self.assertEqual(status_of(logic.reset_password, self.c, email, code, "Newpass12 "), 400)

    def test_password_reset_flow(self):
        _, uid, token = make_user(self.c)
        self.assertIsNotNone(logic.user_by_token(self.c, token))
        reply = logic.forgot_password(self.c, "g@mail.ru")
        stored = self.c.execute("SELECT reset_code FROM users WHERE id = ?", (uid,)).fetchone()[0]
        self.assertNotIn(reply["demo_code"], stored)
        wrong = "000000" if reply["demo_code"] != "000000" else "111111"
        self.assertEqual(status_of(logic.reset_password, self.c, "g@mail.ru", wrong, "Newpass12"), 400)
        self.assertEqual(logic.reset_password(self.c, "g@mail.ru", reply["demo_code"], "Newpass12"), {"ok": True})
        self.assertIsNone(logic.user_by_token(self.c, token), "старая сессия после смены пароля не работает")
        self.assertEqual(status_of(logic.login, self.c, "georgii", "Abcdef12"), 401)
        user, _ = logic.login(self.c, "georgii", "Newpass12")
        self.assertEqual(user["login"], "georgii")
        self.assertEqual(status_of(logic.reset_password, self.c, "g@mail.ru", reply["demo_code"], "Another123"), 400, "код одноразовый")

    def test_reset_for_unknown_or_unverified_gives_same_looking_answer_and_no_code(self):
        make_user(self.c, "pending", "p@mail.ru", verified=False)
        known = logic.forgot_password(self.c, "p@mail.ru")
        unknown = logic.forgot_password(self.c, "nobody@mail.ru")
        self.assertEqual(set(known), set(unknown))
        self.assertIsNone(self.c.execute("SELECT reset_code FROM users WHERE login = 'pending'").fetchone()[0])
        self.assertEqual(status_of(logic.reset_password, self.c, "p@mail.ru", known["demo_code"], "Newpass12"), 400)

    def test_reset_attempt_limit(self):
        make_user(self.c)
        right = logic.forgot_password(self.c, "g@mail.ru")["demo_code"]
        wrong = "000000" if right != "000000" else "111111"
        for _ in range(logic.CODE_MAX_ATTEMPTS):
            logic.reset_password if False else status_of(logic.reset_password, self.c, "g@mail.ru", wrong, "Newpass12")
        self.assertEqual(status_of(logic.reset_password, self.c, "g@mail.ru", right, "Newpass12"), 429)


class Cart(unittest.TestCase):
    def setUp(self):
        self.path = fresh()
        self.c = db.connect(self.path)
        _, self.uid, _ = make_user(self.c)

    def test_limit_of_twenty_is_an_error_not_a_silent_ok(self):
        for _ in range(4):
            logic.add_to_cart(self.c, self.uid, 1, "48 (L)", 5)
        self.assertEqual(logic.get_cart(self.c, self.uid)["items"][0]["qty"], 20)
        self.assertEqual(status_of(logic.add_to_cart, self.c, self.uid, 1, "48 (L)", 1), 409)
        self.assertEqual(logic.get_cart(self.c, self.uid)["items"][0]["qty"], 20)
        logic.add_to_cart(self.c, self.uid, 2, "48 (L)", 17)
        self.assertEqual(status_of(logic.add_to_cart, self.c, self.uid, 2, "48 (L)", 5), 409)
        self.assertEqual(logic.get_cart(self.c, self.uid)["items"][1]["qty"], 17)

    def test_change_quantity_and_zero_removes(self):
        logic.add_to_cart(self.c, self.uid, 1, "48 (L)", 1)
        item = logic.get_cart(self.c, self.uid)["items"][0]["id"]
        self.assertEqual(logic.set_cart_qty(self.c, self.uid, item, 7)["items"][0]["qty"], 7)
        self.assertEqual(status_of(logic.set_cart_qty, self.c, self.uid, item, 21), 400)
        self.assertEqual(status_of(logic.set_cart_qty, self.c, self.uid, item, -1), 400)
        self.assertEqual(logic.set_cart_qty(self.c, self.uid, item, 0)["items"], [])
        self.assertEqual(status_of(logic.set_cart_qty, self.c, self.uid, item, 3), 404)

    def test_other_users_item_cannot_be_changed(self):
        logic.add_to_cart(self.c, self.uid, 1, "48 (L)", 1)
        item = logic.get_cart(self.c, self.uid)["items"][0]["id"]
        _, other, _ = make_user(self.c, "second", "s@mail.ru")
        self.assertEqual(status_of(logic.set_cart_qty, self.c, other, item, 5), 404)
        self.assertEqual(logic.get_cart(self.c, self.uid)["items"][0]["qty"], 1)

    def test_clear_cart(self):
        logic.add_to_cart(self.c, self.uid, 1, "48 (L)", 2)
        logic.add_to_cart(self.c, self.uid, 3, "46 (M)", 1)
        self.assertEqual(logic.clear_cart(self.c, self.uid), {"items": [], "total": 0})


class Orders(unittest.TestCase):
    ADDRESS, PHONE = "Санкт-Петербург, ул. Каменоостровская, д. 10, кв. 5", "+7 (999) 123-45-67"

    def setUp(self):
        self.path = fresh()
        self.c = db.connect(self.path)
        _, self.uid, _ = make_user(self.c)
        logic.add_to_cart(self.c, self.uid, 1, "48 (L)", 2)
        logic.add_to_cart(self.c, self.uid, 7, "46 (M)", 1)

    def test_address_and_phone_are_required(self):
        for address, phone in (("", self.PHONE), ("коротко", self.PHONE), (self.ADDRESS, ""), (self.ADDRESS, "12345"), (self.ADDRESS, "abc"), (None, None)):
            self.assertEqual(status_of(logic.create_order, self.c, self.uid, address, phone), 400, (address, phone))
        self.assertEqual(len(logic.get_cart(self.c, self.uid)["items"]), 2, "при ошибке корзина не очищается")
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM orders").fetchone()[0], 0)

    def test_two_parallel_requests_create_one_order(self):
        results = []
        barrier = threading.Barrier(2)

        def attempt():
            conn = db.connect(self.path)
            barrier.wait()
            try:
                results.append(logic.create_order(conn, self.uid, self.ADDRESS, self.PHONE)["order_id"])
            except logic.ApiError as error:
                results.append(error.status)
            finally:
                conn.close()

        threads = [threading.Thread(target=attempt) for _ in range(2)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM orders").fetchone()[0], 1, results)
        self.assertEqual(sorted(map(str, results)), sorted(["1", "400"]))
        self.assertEqual(logic.get_cart(self.c, self.uid)["items"], [])

    def test_orders_list_is_private_and_shows_everything(self):
        order = logic.create_order(self.c, self.uid, self.ADDRESS, self.PHONE)
        _, other, _ = make_user(self.c, "second", "s@mail.ru")
        self.assertEqual(logic.list_orders(self.c, other), [])
        mine = logic.list_orders(self.c, self.uid)
        self.assertEqual(len(mine), 1)
        o = mine[0]
        self.assertEqual((o["id"], o["status"], o["total"], o["address"], o["phone"]), (order["order_id"], "new", order["total"], self.ADDRESS, self.PHONE))
        self.assertEqual(len(o["items"]), 2)
        self.assertTrue(o["created_at"].endswith("Z"))

    def test_cancel_only_own_and_only_new_and_keeps_history(self):
        order = logic.create_order(self.c, self.uid, self.ADDRESS, self.PHONE)["order_id"]
        _, other, _ = make_user(self.c, "second", "s@mail.ru")
        self.assertEqual(status_of(logic.cancel_order, self.c, other, order), 404)
        self.assertEqual(logic.list_orders(self.c, self.uid)[0]["status"], "new")
        before = logic.list_orders(self.c, self.uid)[0]
        cancelled = logic.cancel_order(self.c, self.uid, order)
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual((cancelled["total"], cancelled["items"]), (before["total"], before["items"]))
        self.assertEqual(status_of(logic.cancel_order, self.c, self.uid, order), 409)
        self.assertEqual(logic.get_cart(self.c, self.uid)["items"], [], "корзина не собирается обратно")


class Misc(unittest.TestCase):
    def setUp(self):
        self.c = db.connect(fresh())

    def test_search_treats_yo_and_ye_alike(self):
        names = lambda **kw: [p["id"] for p in logic.list_products(self.c, **kw)]
        self.assertEqual(names(q="черное"), names(q="чёрное"))
        self.assertTrue(names(q="черное"))
        self.assertEqual(names(q="ЧЕРНЫЕ"), names(q="чёрные"))
        self.assertTrue(names(q="Пуховик"))

    def test_feedback_validation(self):
        for name, email, text in (("", "a@b.ru", "Достаточно длинное"), ("Г", "a@b.ru", "Достаточно длинное"), ("Георгий", "плохая почта", "Достаточно длинное"), ("Георгий", "a@b.ru", "коротко")):
            self.assertEqual(status_of(logic.add_feedback, self.c, name, email, text), 400)
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM feedback").fetchone()[0], 0)
        logic.add_feedback(self.c, "Георгий", "a@b.ru", "Достаточно длинное сообщение")
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM feedback").fetchone()[0], 1)

    def test_cookie_policy(self):
        self.assertEqual(session_policy("https", "", "shop.example.com"), (True, True))
        self.assertEqual(session_policy("http", "https", "romanov-store.tail7e9443.ts.net"), (True, True))
        self.assertEqual(session_policy("http", "", "x.ts.net"), (True, True))
        self.assertEqual(session_policy("http", "", "localhost:8000"), (False, True))
        self.assertEqual(session_policy("http", "", "127.0.0.1:8000"), (False, True))
        self.assertEqual(session_policy("http", "", "192.168.1.25:8000"), (False, False), "чужой адрес по http: постоянной сессии нет")
        self.assertEqual(session_policy("http", "", "192.168.1.25:8000", force_secure=True), (True, True))

    def test_short_session_for_insecure_http(self):
        _, uid, _ = make_user(self.c)
        _, token = logic.login(self.c, "georgii", "Abcdef12", short=True)
        expires = self.c.execute("SELECT expires_at FROM sessions WHERE token = ?", (token,)).fetchone()[0]
        _, long_token = logic.login(self.c, "georgii", "Abcdef12")
        long_expires = self.c.execute("SELECT expires_at FROM sessions WHERE token = ?", (long_token,)).fetchone()[0]
        self.assertLess(expires, long_expires)


if __name__ == "__main__":
    unittest.main()
